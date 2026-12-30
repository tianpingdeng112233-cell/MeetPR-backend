import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import pino from 'pino';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { request as inMemoryRequest } from './helpers/inMemoryRequest';
import { auth, makeContext } from './helpers/studentActions';
import { supertestApp } from './helpers/supertest';
import { EventSchema } from '../src/routes/events/schemas';
const envelope = (name: string, props: object) => ({
  name,
  props,
  event_id: randomUUID(),
  session_id: randomUUID(),
  seq: 1,
  schema_version: 2,
  ts_client: new Date().toISOString(),
});
const student = (props: object) => envelope('student_action', props);
const batch = (events: unknown[], platform = 'ios') => ({
  events,
  platform,
  anon_id: randomUUID(),
  app_version: '1.0',
  build: '50',
});
const migration = () => sql.raw(readFileSync('db/migrations/0104-analytics.sql', 'utf8'));
it('accounts for valid, invalid, replayed, limited and failed events without copying raw payloads', async () => {
  const logs: string[] = [];
  const ctx = await makeContext(pino({ level: 'info' }, { write: (line) => logs.push(line) }), {
    config: { EVENTS_RATE_LIMIT_MAX: 2 },
  });
  const body = batch([
    student({ action: 'timer', stage: 'start', preset_sec: 180 }),
    student({ action: 'timer', stage: 'SECRET' }),
    envelope('SECRET', {}),
    student({ action: 'message', kind: 'chat', stage: 'accepted', SECRET: true }),
  ]);
  const send = () => request(ctx.app).post('/events').set(auth(ctx.traineeToken)).send(body);
  await send().expect(204);
  await request(ctx.app)
    .post('/events')
    .send({ ...body, events: [envelope('app_open', { cold: true })] })
    .expect(204);
  await send().expect(204);
  const records = () => logs.map((s) => JSON.parse(s) as Record<string, unknown>);
  expect(records().filter((l) => l.msg === 'events_ingest')).toMatchObject([
    { received: 4, accepted: 1, skipped: 3, inserted: 1, duplicates: 0, platform: 'ios' },
    { inserted: 1, duplicates: 0 },
  ]);
  expect(records()).toContainEqual(expect.objectContaining({ msg: 'events_limited', received: 4 }));
  vi.spyOn(ctx.db, 'insertInto').mockImplementation(() => {
    throw new Error('SECRET');
  });
  await request(ctx.app)
    .post('/events')
    .set(auth(ctx.traineeToken))
    .send(batch(body.events))
    .expect(500);
  expect(records()).toContainEqual(
    expect.objectContaining({ msg: 'events_storage_error', accepted: 1 }),
  );
  expect(logs.join('')).not.toContain('SECRET');
});
it('stores optional delivery source and fps unchanged and skips only invalid events in the batch', async () => {
  const logs: string[] = [];
  const ctx = await makeContext(pino({ level: 'info' }, { write: (line) => logs.push(line) }));
  const delivery = (fields: object) =>
    student({ action: 'delivery', stage: 'confirm', send_id: randomUUID(), ...fields });
  const trim = { action: 'trim', stage: 'confirm', source: 'album' };
  const valid = [
    delivery({}),
    delivery({ source: 'camera' }),
    delivery({ fps: '30' }),
    ...['camera', 'album'].flatMap((source) =>
      ['30', '60', 'other', 'unknown'].map((fps) => delivery({ source, fps })),
    ),
    delivery({
      stage: 'linked',
      attachment_id: randomUUID(),
      set_log_id: randomUUID(),
      source: 'album',
      fps: '60',
    }),
    student(trim),
  ];
  const invalid = [
    ...[120, 60, '120', '', null].map((fps) => delivery({ source: 'camera', fps })),
    delivery({ source: 'library', fps: '30' }),
    student({ ...trim, fps: '60' }),
    student({ action: 'trim', stage: 'confirm' }),
    student({ action: 'camera', stage: 'ready', fps: '30' }),
  ];
  const response = await inMemoryRequest(ctx.app)
    .post('/events')
    .set(auth(ctx.traineeToken))
    .send(batch([...invalid, ...valid]));
  expect(response.status).toBe(204);
  const rows = await ctx.db.selectFrom('events').select(['event_id', 'props']).execute();
  expect(rows).toHaveLength(valid.length);
  for (const { event_id, props } of valid) expect(rows).toContainEqual({ event_id, props });
  expect(logs.map((line) => JSON.parse(line) as unknown)).toContainEqual(
    expect.objectContaining({
      msg: 'events_ingest',
      received: valid.length + invalid.length,
      accepted: valid.length,
      skipped: invalid.length,
      inserted: valid.length,
    }),
  );
});
it.each(['ios', 'android'])(
  'stores only strict login and register actions alongside other valid %s events',
  async (platform) => {
    const ctx = await makeContext();
    const valid = [
      student({ action: 'login', method: 'phone' }),
      student({ action: 'login', method: 'email' }),
      student({ action: 'register', method: 'phone' }),
      student({ action: 'register', method: 'email' }),
      student({ action: 'album', stage: 'saved' }),
    ];
    const invalid = [
      student({ action: 'login', method: 'phone', phone: '+8613800138000' }),
      student({ action: 'register', method: 'phone', code: '000000' }),
      student({ action: 'login', method: 'email', plan_day_id: randomUUID() }),
      student({ action: 'register', method: 'email', extra: true }),
      student({ action: 'login', method: 'unknown' }),
      student({ action: 'register' }),
    ];
    await supertestApp(ctx.app)
      .post('/events')
      .set(auth(ctx.traineeToken))
      .send(batch([...valid.slice(0, 2), ...invalid, ...valid.slice(2)], platform))
      .expect(204);
    const rows = await ctx.db.selectFrom('events').select(['event_id', 'props']).execute();
    expect(rows.map((row) => row.event_id).sort()).toEqual(valid.map((e) => e.event_id).sort());
    expect(rows).toEqual(
      expect.arrayContaining(valid.map(({ event_id, props }) => ({ event_id, props }))),
    );
  },
);

it('uses closed versioned operation schemas and refuses private or unrelated fields', () => {
  const ok = (props: object) => EventSchema.safeParse(student(props)).success;
  for (const props of [
    { action: 'delivery', stage: 'confirm', send_id: randomUUID() },
    { action: 'album', stage: 'saved' },
    { action: 'field_edit', field: 'reps', direction: 'filled', source: 'inherited', count: 1 },
    { action: 'trim', stage: 'confirm', source: 'album', edge: 'both', is_reverted: true },
    { action: 'camera', stage: 'ready', duration_ms: 118 },
    { action: 'timer', stage: 'add', delta_sec: 15 },
    { action: 'completion', method: 'partial_all', affected: 4 },
    { action: 'set_result', method: 'single', is_corrected: true },
    { action: 'fill', direction: 'down', affected: 2 },
    { action: 'feedback', kind: 'text', stage: 'opened', entry: 'coach', open_id: randomUUID() },
    { action: 'message', stage: 'coverage', kind: 'share', coverage: 'no_records' },
  ]) {
    expect(ok(props)).toBe(true);
    expect(ok({ ...props, body: 'text' })).toBe(false);
  }
  expect(ok({ action: 'album', stage: 'saved', send_id: randomUUID() })).toBe(false);
  expect(ok({ action: 'delivery', stage: 'confirm' })).toBe(false);
  expect(
    EventSchema.safeParse({ ...student({ action: 'album', stage: 'saved' }), schema_version: 1 })
      .success,
  ).toBe(false);
});
it.each([
  ['shown', 'reward'],
  ['shown', 'dock'],
  ['open', 'reward'],
  ['open', 'dock'],
])('accepts review %s from %s with optional student context', (stage, entry) => {
  const props = { action: 'review', stage, entry };
  expect(EventSchema.safeParse(student(props)).success).toBe(true);
  const withContext = { ...props, plan_day_id: randomUUID(), offset_min: -60 };
  expect(EventSchema.parse(student(withContext)).props).toEqual(withContext);
});
it('rejects extra fields and invalid or missing review attributes', () => {
  for (const fields of [
    { stage: 'open', entry: 'dock', body: 'text' },
    { stage: 'open', entry: 'coach' },
    { stage: 'opened', entry: 'reward' },
    { stage: 'shown' },
    { entry: 'dock' },
  ]) {
    expect(EventSchema.safeParse(student({ action: 'review', ...fields })).success).toBe(false);
  }
});
it('separates web public identity from authenticated coach events', async () => {
  const ctx = await makeContext();
  const coach = envelope('coach_action', {
    action: 'publish',
    stage: 'success',
    source: 'excel',
    active_ms: 22,
  });
  const invite = envelope('invite_landing_open', { device: 'iphone', in_wechat: false });
  await request(ctx.app)
    .post('/events')
    .set(auth(ctx.coachToken))
    .send(batch([coach, invite, student({ action: 'album', stage: 'saved' })], 'web'))
    .expect(204);
  await request(ctx.app)
    .post('/events')
    .send(batch([{ ...coach, event_id: randomUUID() }], 'web'))
    .expect(204);
  const rows = await ctx.db.selectFrom('events').select(['name', 'user_id', 'role']).execute();
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual({ name: 'invite_landing_open', user_id: null, role: null });
  expect(rows).toContainEqual(expect.objectContaining({ name: 'coach_action', role: 'coach' }));
});
it('stores public counts alone and never accepts identifiers, links or text', async () => {
  const ctx = await makeContext();
  await sql`alter table attachments drop column ready_at`.execute(ctx.db);
  await migration().execute(ctx.db);
  const hit = (body: object) =>
    request(ctx.app)
      .post('/events/site')
      .set('Origin', 'https://meetpr.cn')
      .set(auth(ctx.coachToken))
      .send(body);
  const visit = { name: 'visit', build: 'cn-003' };
  await hit(visit).expect(204);
  await hit(visit).expect(204);
  await hit({ ...visit, user_id: randomUUID() }).expect(400);
  await hit({ ...visit, build: 'https://secret' }).expect(400);
  const rows = await sql`select * from site_daily_counts`.execute(ctx.db);
  expect(rows.rows).toHaveLength(1);
  expect(rows.rows[0]).toEqual({
    day: expect.anything(),
    name: 'visit',
    build: 'cn-003',
    total: 2,
  });
});

it('keeps private feedback out of diagnostics on success and storage errors', async () => {
  const logs: string[] = [];
  const ctx = await makeContext(pino({ level: 'info' }, { write: (line) => logs.push(line) }));
  const body = {
    event_id: randomUUID(),
    anon_id: randomUUID(),
    session_id: randomUUID(),
    flow: 'record_set',
    from_screen: 'today_workout',
    trigger: 're_edit',
    text: 'SECRET',
    ts_client: new Date().toISOString(),
  };
  await request(ctx.app)
    .post('/events/feedback')
    .set('X-MeetPR-Event-Auth', 'required')
    .set('Authorization', 'Bearer expired')
    .send(body)
    .expect(401);
  const submit = () => request(ctx.app).post('/events/feedback').send(body);
  await submit().expect(204);
  expect(logs.map((l) => JSON.parse(l) as Record<string, unknown>)).toContainEqual(
    expect.objectContaining({ channel: 'feedback', msg: 'events_ingest', inserted: 1 }),
  );
  vi.spyOn(ctx.db, 'insertInto').mockImplementation(() => {
    throw Error('SECRET');
  });
  await submit().expect(500);
  expect(logs.join('')).not.toContain('SECRET');
});

it('quarantines invalid dates and unsafe versions without poisoning valid rows', async () => {
  const ctx = await makeContext();
  const e = student({ action: 'album', stage: 'saved' });
  await request(ctx.app)
    .post('/events')
    .set(auth(ctx.traineeToken))
    .send({
      ...batch([e, { ...e, event_id: randomUUID(), ts_client: '2026-11-01T01:00:00+99:00' }]),
      build: 'secret.example.test/private/path',
    })
    .expect(204);
  expect(await ctx.db.selectFrom('events').select(['event_id', 'build']).execute()).toEqual([
    { event_id: e.event_id, build: null },
  ]);
});

it('preserves signed v2 batches across expired auth instead of acknowledging skipped actions', async () => {
  const ctx = await makeContext();
  const e = student({ action: 'album', stage: 'saved' });
  const body = batch([e, envelope('app_open', { cold: false })]);
  await request(ctx.app)
    .post('/events')
    .set('Authorization', 'Bearer expired')
    .send(body)
    .expect(401);
  expect(await ctx.db.selectFrom('events').select('event_id').execute()).toHaveLength(0);
  await request(ctx.app).post('/events').set(auth(ctx.traineeToken)).send(body).expect(204);
  expect(await ctx.db.selectFrom('events').select('event_id').execute()).toHaveLength(2);
});

it('retains declared signed legacy events when credentials expire', async () => {
  const ctx = await makeContext();
  const body = batch([{ ...envelope('app_open', { cold: false }), schema_version: 1 }]);
  await request(ctx.app)
    .post('/events')
    .set('X-MeetPR-Event-Auth', 'required')
    .set('Authorization', 'Bearer expired')
    .send(body)
    .expect(401);
  expect(await ctx.db.selectFrom('events').select('event_id').execute()).toHaveLength(0);
  await request(ctx.app).post('/events').set(auth(ctx.traineeToken)).send(body).expect(204);
});
it('reconciles storage failures against the same public build', async () => {
  const logs: string[] = [];
  const ctx = await makeContext(pino({ level: 'info' }, { write: (line) => logs.push(line) }));
  await sql`drop table if exists site_daily_counts`.execute(ctx.db);
  await request(ctx.app)
    .post('/events/site')
    .set('Origin', 'https://meetpr.cn')
    .send({ name: 'visit', build: 'cn-003' })
    .expect(500);
  expect(logs.map((line) => JSON.parse(line) as unknown)).toContainEqual(
    expect.objectContaining({
      channel: 'site',
      build: 'cn-003',
      name: 'visit',
      msg: 'events_storage_error',
    }),
  );
});
