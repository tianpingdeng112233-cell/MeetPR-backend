import { createImportRuns } from './helpers/importRuns';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import pino from 'pino';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/app';
import { auth, config, ids, makeContext } from './helpers/studentActions';
import { supertestApp } from './helpers/supertest';

const root = '/coach/plan-imports';
const batch = {
  mode: 'batch',
  source: 'file',
  sheets: [{ name: 'sheet', cells: [[1, 1, 'PRIVATE_CELL']] }],
};
async function setup(weeks = 1, billing = false, restDays = false) {
  const logs: string[] = [];
  const ctx = await makeContext();
  await createImportRuns(ctx.db);
  if (billing) await sql`CREATE TABLE coach_entitlements(coach_user_id uuid)`.execute(ctx.db);
  onTestFinished(async () => {
    vi.useRealTimers();
    await ctx.db.destroy();
  });
  const api = supertestApp(
    createApp({
      db: ctx.db,
      config: {
        ...config,
        PLAN_REST_DAYS_ENABLED: restDays,
        COACH_BILLING_ENFORCED: billing,
        DEEPSEEK_API_KEY: 'test-placeholder',
      },
      logger: pino({ level: 'info' }, { write: (line) => logs.push(line) }),
      planImportModel: {
        outline: ({ sheets }) =>
          Promise.resolve({
            sheet: sheets[0]?.name ?? '',
            header_region: null,
            weeks: Array.from({ length: weeks }, (_, index) => ({
              index,
              label: 'W' + String(index),
              start_date: null,
              training_days: 1,
              region: { r1: 1, c1: 1, r2: 1, c2: 1 },
            })),
          }),
        parseWeek: ({ index }) =>
          Promise.resolve({ index, start_date: null, days: [], unreadable: [] }),
      },
    }),
  );
  return {
    api,
    logs,
    db: ctx.db,
    coach: auth(ctx.coachToken),
    other: auth(ctx.otherCoachToken),
    student: auth(ctx.traineeToken),
  };
}
it('recognizes without a bond and isolates the 60 Shanghai-day slots from single imports', async () => {
  const { api, db, coach, logs } = await setup();
  await db.deleteFrom('bind_requests').execute();
  const status = () => api.get(root + '/status').set(coach);
  expect((await status()).body).toEqual({ enabled: true, daily_limit: 60, remaining_today: 60 });
  await api.post(root).set(coach).send(batch).expect(200);
  expect((await status()).body.remaining_today).toBe(59);
  expect(logs.join('')).not.toContain('PRIVATE_CELL');
});
it('allows ten calls for 17 weeks through the seventh Shanghai day and keeps single quota separate', async () => {
  const { api, coach, db } = await setup(17);
  const send = () =>
    api
      .post(root)
      .set(coach)
      .send({ ...batch, trainee_id: ids.trainee });
  const run = await send().expect(200);
  for (let i = 1; i < 10; i++) await send().expect(200);
  expect(
    (await api.get(root + '/status?trainee_id=' + ids.trainee).set(coach)).body.remaining_today,
  ).toBe(3);
  const call = () =>
    api
      .post(root + '/' + String(run.body.import_id) + '/weeks')
      .set(coach)
      .send({ weeks: [{ index: 0, cells: batch.sheets[0]?.cells }], header_cells: [] });
  await db
    .updateTable('plan_import_runs')
    .set({ created_at: new Date(Date.now() - 6 * 86400000) })
    .execute();
  for (let i = 0; i < 10; i++) await call().expect(200);
  await call().expect(409);
  await db
    .updateTable('plan_import_runs')
    .set({ created_at: new Date(Date.now() - 7 * 86400000) })
    .execute();
  await call().expect(404);
});
it.each([
  { blocks: 9, weeks: 1, limit: 18 },
  { blocks: 1, weeks: 26, limit: 14 },
])(
  'budgets week calls per block for $blocks blocks of $weeks weeks',
  async ({ blocks, weeks, limit }) => {
    const { api, coach } = await setup(weeks);
    const sheets = Array.from({ length: blocks }, (_, index) => ({
      ...batch.sheets[0],
      name: 'Block ' + String(index + 1),
    }));
    const run = await api
      .post(root)
      .set(coach)
      .send({ ...batch, sheets })
      .expect(200);
    expect(run.body.blocks).toHaveLength(blocks);
    for (const block of run.body.blocks) expect(block.weeks).toHaveLength(weeks);
    const call = () =>
      api
        .post(root + '/' + String(run.body.import_id) + '/weeks')
        .set(coach)
        .send({ weeks: [{ index: 0, cells: batch.sheets[0]?.cells }], header_cells: [] });
    for (let i = 0; i < limit; i++) await call().expect(200);
    await call().expect(409, { error: 'IMPORT_WEEK_CALL_LIMIT' });
  },
);
const items = root + '/items';
const review = { version: 2, content_hash: 'mark', content: { unknown: { flags: ['inferred'] } } };
const exercise = {
  exercise_id: ids.exercise,
  sort_order: 0,
  is_main_lift: false,
  notes: 'PRIVATE_EXERCISE',
  sets: [
    {
      set_number: 1,
      target_reps: 4,
      intensity_mode: 'rpe',
      target_value: '8',
      set_type: 'working',
    },
  ],
};
const day = { week_number: 1, day_of_week: 1, sort_order: 0, exercises: [exercise] };
const item = () => ({
  client_key: randomUUID(),
  student_label: '  PRIVATE_LABEL ',
  name: 'PRIVATE_PLAN',
  start_date: '2099-01-01',
  plan_weeks: 1,
  date_estimated: true,
  content_hash: 'hash',
  content: { upsert_days: [day] },
  review,
});
it('stores an unbound item, replays the key, lists metadata only and deletes privately', async () => {
  const { api, coach, other, logs, db } = await setup();
  await db.deleteFrom('bind_requests').execute();
  const body = item();
  const created = await api.post(items).set(coach).send(body).expect(201);
  const path = items + '/' + String(created.body.id);
  expect(created.body).toMatchObject({
    student_label: 'PRIVATE_LABEL',
    plan_id: null,
    trainee_id: null,
    ended: false,
    content_hash: 'hash',
    assigned_at: null,
  });
  await api.post(items).set(coach).send(body).expect(200, created.body);
  await api
    .get(items)
    .set(coach)
    .expect(200, { items: [created.body] });
  expect(created.body).not.toHaveProperty('content');
  expect(created.body).not.toHaveProperty('review');
  await api
    .get(path)
    .set(coach)
    .expect(200, { ...created.body, content: body.content, review });
  await api.get(items).set(other).expect(200, { items: [] });
  await api.get(path).set(other).expect(404, { error: 'IMPORT_ITEM_NOT_FOUND' });
  await api.delete(path).set(other).expect(404);
  await api.delete(path).set(coach).expect(204);
  await api.get(path).set(coach).expect(404);
  expect(logs.join('')).not.toContain('PRIVATE_');
});
const trainee_id = ids.trainee;
const list = '/students/' + trainee_id + '/plans';
it('materializes today as a draft and yesterday as history by trainee date, carrying only draft review', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T18:00Z'));
  const { api, db, coach } = await setup();
  await db
    .updateTable('users')
    .set({ timezone: 'America/Los_Angeles' })
    .where('id', '=', trainee_id)
    .execute();
  for (const [start_date, ended] of [
    ['2026-12-22', false],
    ['2026-12-21', true],
  ] as const) {
    const body = { ...item(), trainee_id, start_date };
    const created = await api.post(items).set(coach).send(body).expect(201);
    expect(created.body).toMatchObject({ ended, trainee_id, plan_id: expect.any(String) });
    await api.post(items).set(coach).send(body).expect(200, created.body);
    const detail = await api
      .get(items + '/' + String(created.body.id))
      .set(coach)
      .expect(200);
    expect(detail.body).toMatchObject({ content: null, review: null, ended });
    const plan = '/plans/' + String(created.body.plan_id);
    const tree = await api.get(plan).set(coach).expect(200);
    expect(tree.body).toMatchObject({
      status: ended ? 'completed' : 'draft',
      published_at: null,
      anchor_weekday: ended ? 1 : 2,
      imported_history: ended,
      date_estimated: true,
      days: [{ exercises: [{ is_main_lift: true, sets: [{ target_reps: 4 }] }] }],
    });
    const revision = await api
      .get(plan + '/pending-revision')
      .set(coach)
      .set('X-MeetPR-Targets', '3')
      .expect(ended ? 404 : 200);
    if (!ended) {
      expect(revision.body).toMatchObject(review);
      expect(tree.body.pending_revision_saved_at).toBe(revision.body.saved_at);
      expect(
        Date.parse(revision.body.saved_at) - Date.parse(tree.body.updated_at),
      ).toBeGreaterThanOrEqual(1);
    }
  }
  expect((await api.get(list).set(coach).expect(200)).body.plans).toHaveLength(2);
});
const assign = root + '/assign';
it('assigns only the exact trimmed label once and rechecks dates on assignment', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T15:59Z'));
  const { api, coach, other } = await setup();
  for (const student_label of [' A', 'A ', 'a']) {
    const saved = await api
      .post(items)
      .set(coach)
      .send({ ...item(), student_label, start_date: '2026-12-22' })
      .expect(201);
    expect(saved.body.ended).toBe(false);
  }
  vi.setSystemTime(new Date('2026-12-28T16:00Z'));
  const send = (student_label: string, headers = coach) =>
    api.post(assign).set(headers).send({ student_label, trainee_id });
  const empty = { items: [], plans: [] };
  await send('A', other).expect(200, empty);
  const assigned = await send(' A ').expect(200);
  expect(assigned.body.plans).toHaveLength(2);
  expect(assigned.body.items).toMatchObject([{ ended: true }, { ended: true }]);
  await send('A').expect(200, empty);
  expect((await send('a')).body.plans).toHaveLength(1);
  expect((await api.get(list).set(coach)).body.plans).toHaveLength(3);
});
it('rejects history writes including the old imported-history log endpoint; supports both deletions', async () => {
  const { api, coach, student } = await setup();
  for (const direct of [true, false]) {
    const created = await api
      .post(items)
      .set(coach)
      .send({ ...item(), trainee_id, start_date: '2020-01-01' })
      .expect(201);
    const plan = '/plans/' + String(created.body.plan_id);
    const path = items + '/' + String(created.body.id);
    const tree = await api.get(plan).set(coach).expect(200);
    const d = String(tree.body.days[0].id);
    await api.get(plan).set(student).expect(404);
    await api
      .post(plan + '/imported-history')
      .set(student)
      .send({ confirm: true })
      .expect(404);
    await api
      .get('/students/' + trainee_id + '/plan-days/' + d + '/weight-suggestions')
      .set(student)
      .expect(404);
    await api.patch(plan).set(coach).send({ name: 'change' }).expect(409);
    await api
      .post(plan + '/days/batch')
      .set(coach)
      .send(item().content)
      .expect(409);
    await api
      .delete('/plans/days/' + d)
      .set(coach)
      .expect(409);
    await api
      .post(plan + '/imported-history')
      .set(coach)
      .send({ confirm: true })
      .expect(409);
    await api
      .post(plan + '/publish')
      .set(coach)
      .expect(409);
    await api
      .delete(direct ? plan : path)
      .set(coach)
      .expect(204);
    await api.get(plan).set(coach).expect(404);
    await api.get(path).set(coach).expect(404);
  }
});
it('keeps student, first-run, tracking and coach statistics byte-identical with 20 historical plans', async () => {
  const { db, api, coach, student } = await setup();
  await db.deleteFrom('bind_requests').where('coach_id', '=', ids.otherCoach).execute();
  await db
    .updateTable('bind_requests')
    .set({ responded_at: new Date('2020-01-01') })
    .execute();
  const base = '/students/' + trainee_id;
  const paths = [
    list,
    list + '?include_all=true',
    base + '/plan-handoff',
    '/bind-requests/mine',
    '/students/me/streak',
    '/exercises',
    base + '/sets?from=2026-12-01&to=2026-12-31',
  ];
  const tracking = '/coach' + base + '/exercise-stats';
  const coachPaths = [
    '/coach/students',
    tracking,
    tracking + '?exercise_id=' + ids.exercise,
    '/exercises/usage-stats',
    '/coach/tempo-phases',
  ];
  const snapshot = async () => {
    const result: Record<string, string> = {};
    for (const path of [...paths, ...coachPaths]) {
      const r = await api.get(path).set(paths.includes(path) ? student : coach);
      expect(r.status, path).toBe(200);
      result[path] = r.text;
    }
    return result;
  };
  const before = await snapshot();
  for (let i = 0; i < 20; i++)
    await api
      .post(items)
      .set(coach)
      .send({ ...item(), trainee_id, start_date: '2026-12-01' })
      .expect(201);
  expect((await api.get(list).set(coach)).body.plans).toHaveLength(20);
  expect(await snapshot()).toEqual(before);
}, 20000);
it('allows same-hash overlapping drafts but keeps publication and deletion gates', async () => {
  const { api, coach, student } = await setup();
  const create = () =>
    api
      .post(items)
      .set(coach)
      .send({ ...item(), trainee_id, review: null })
      .expect(201);
  const first = await create(),
    second = await create();
  const a = '/plans/' + String(first.body.plan_id),
    b = '/plans/' + String(second.body.plan_id);
  expect(a).not.toBe(b);
  const attempted = await api.patch(a).set(coach).send({ status: 'completed' });
  expect(attempted.status).toBeGreaterThanOrEqual(400);
  await api
    .post(a + '/publish')
    .set(coach)
    .expect(200);
  const published = await api.get(a).set(student).expect(200);
  expect(published.body).not.toHaveProperty('date_estimated');
  expect(published.body).not.toHaveProperty('imported_history');
  const collision = await api
    .post(b + '/publish')
    .set(coach)
    .expect(409);
  expect(collision.body.error).toBe('PLAN_DATES_OVERLAP');
  await api
    .delete(items + '/' + String(first.body.id))
    .set(coach)
    .expect(409, { error: 'PLAN_NOT_DELETABLE' });
  await api.delete(a).set(coach).expect(409);
  await api
    .delete(items + '/' + String(second.body.id))
    .set(coach)
    .expect(204);
  await api.get(b).set(coach).expect(404);
});
it('rejects unbound targets, hidden exercises, invalid content and oversized requests before saving', async () => {
  const { api, coach, student, logs } = await setup();
  const send = (body: object) => api.post(items).set(coach).send(body);
  await api.get(items).set(student).expect(403);
  await send({ ...item(), trainee_id: ids.otherStudent }).expect(403, {
    error: 'AUTHORIZATION_FORBIDDEN',
  });
  await api
    .post(assign)
    .set(coach)
    .send({ trainee_id: ids.otherStudent, student_label: 'X' })
    .expect(403);
  await send({
    ...item(),
    trainee_id: ids.otherStudent,
    content: { upsert_days: [{ ...day, exercises: [{ ...exercise, exercise_id: randomUUID() }] }] },
  }).expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
  for (const target of [null, trainee_id]) {
    await send({
      ...item(),
      trainee_id: target,
      content: {
        upsert_days: [
          day,
          { ...day, day_of_week: 2, exercises: [{ ...exercise, exercise_id: randomUUID() }] },
        ],
      },
    }).expect(422, { error: 'invalid_exercise' });
    await send({
      ...item(),
      trainee_id: target,
      content: { upsert_days: [day, { ...day, day_of_week: 8 }] },
    }).expect(400);
  }
  await send({
    ...item(),
    review: { ...review, content: { note: 'PRIVATE_CELL' + 'x'.repeat(2 * 1024 * 1024) } },
  }).expect(413);
  await api.get(items).set(coach).expect(200, { items: [] });
  await api.get(list).set(coach).expect(200, { plans: [] });
  expect(logs.join('')).not.toContain('PRIVATE_');
});
it('rejects batch run 61 but leaves single available', async () => {
  const { api, coach } = await setup();
  for (let i = 0; i < 60; i++) await api.post(root).set(coach).send(batch).expect(200);
  await api
    .post(root)
    .set(coach)
    .send(batch)
    .expect(429, { error: 'IMPORT_DAILY_LIMIT', remaining_today: 0 });
  await api
    .post(root)
    .set(coach)
    .send({ trainee_id, source: 'file', sheets: batch.sheets })
    .expect(200);
}, 15000);
it('checks batch binding and refuses to use either import path for expired coaches', async () => {
  const { api, coach } = await setup();
  await api
    .post(root)
    .set(coach)
    .send({ ...batch, trainee_id: ids.otherStudent })
    .expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
  const expired = await setup(1, true);
  for (const [path, body] of [
    [root, batch],
    [items, item()],
    [assign, { student_label: 'A', trainee_id }],
  ] as const) {
    const r = await expired.api.post(path).set(expired.coach).send(body).expect(402);
    expect(r.body.error).toBe('ENTITLEMENT_REQUIRED');
  }
});
it('restores review on assignment and retains only recent assigned items', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-28T15:59:59.999Z'));
  const { api, coach, db } = await setup();
  const saved = await api.post(items).set(coach).send(item()).expect(201);
  const r = await api
    .post(assign)
    .set(coach)
    .send({ trainee_id, student_label: 'PRIVATE_LABEL' })
    .expect(200);
  const planId = String(r.body.plans[0].id);
  expect(r.body.items[0].plan_id).toBe(planId);
  const pending = await api
    .get('/plans/' + planId + '/pending-revision')
    .set(coach)
    .set('X-MeetPR-Targets', '3')
    .expect(200);
  expect(pending.body).toMatchObject(review);
  const tree = await api
    .get('/plans/' + planId)
    .set(coach)
    .expect(200);
  expect(tree.body.pending_revision_saved_at).toBe(pending.body.saved_at);
  expect(tree.body.updated_at).toBe(r.body.plans[0].updated_at);
  expect(
    Date.parse(pending.body.saved_at) - Date.parse(tree.body.updated_at),
  ).toBeGreaterThanOrEqual(1);
  await db
    .updateTable('plan_import_items')
    .set({ assigned_at: new Date(Date.now() - 31 * 86400000) })
    .execute();
  const unassigned = await api.post(items).set(coach).send(item()).expect(201);
  await api
    .get(items)
    .set(coach)
    .expect(200, { items: [unassigned.body] });
  await api
    .get(items + '/' + String(saved.body.id))
    .set(coach)
    .expect(200);
});
it('removes the student’s materialized items on account deletion and leaves unassigned items', async () => {
  const { api, coach, db, student } = await setup();
  await sql`ALTER TABLE plans DROP CONSTRAINT plans_trainee_id_fk, ADD FOREIGN KEY(trainee_id) REFERENCES users(id) ON DELETE CASCADE`.execute(
    db,
  );
  await sql`CREATE TABLE user_identities(user_id uuid,provider text,apple_refresh_token text)`.execute(
    db,
  );
  const keep = await api.post(items).set(coach).send(item()).expect(201);
  await api
    .post(items)
    .set(coach)
    .send({ ...item(), trainee_id })
    .expect(201);
  await api
    .post(items)
    .set(coach)
    .send({ ...item(), trainee_id, start_date: '2020-01-01' })
    .expect(201);
  await api.delete('/me').set(student).expect(204);
  await api
    .get(items)
    .set(coach)
    .expect(200, { items: [keep.body] });
  await api.get(list).set(coach).expect(200, { plans: [] });
});
it('forbids deleting assigned plans through items after unbinding', async () => {
  const { api, coach, db } = await setup();
  const saved = await api
    .post(items)
    .set(coach)
    .send({ ...item(), trainee_id })
    .expect(201);
  await db.updateTable('bind_requests').set({ status: 'ended' }).execute();
  await api
    .delete(items + '/' + String(saved.body.id))
    .set(coach)
    .expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
  await api
    .get('/plans/' + String(saved.body.plan_id))
    .set(coach)
    .expect(200);
});
it('matches the original days/batch conversion of legacy bodyweight sets on direct save and assignment', async () => {
  const { api, coach } = await setup();
  const body = {
    ...item(),
    content: {
      upsert_days: [
        {
          ...day,
          exercises: [
            {
              ...exercise,
              sets: [{ ...exercise.sets[0], target_value: '10', coach_note: '自重' }],
            },
          ],
        },
      ],
    },
  };
  const original = await api
    .post('/plans')
    .set(coach)
    .send({
      trainee_id,
      source: 'coach',
      name: 'normal',
      start_date: body.start_date,
      plan_weeks: 1,
    })
    .expect(201);
  const path = '/plans/' + String(original.body.id);
  await api
    .post(path + '/days/batch')
    .set(coach)
    .send(body.content)
    .expect(200);
  const read = async (url: string) => {
    const r = await api.get(url).set(coach).set('X-MeetPR-Targets', '3').expect(200);
    const {
      id: _id,
      plan_exercise_id: _parent,
      created_at: _created,
      ...set
    } = r.body.days[0].exercises[0].sets[0] as Record<string, unknown>;
    return set;
  };
  const expected = await read(path);
  expect(expected.load_mode).toBe('bodyweight');
  const direct = await api
    .post(items)
    .set(coach)
    .send({ ...body, trainee_id })
    .expect(201);
  expect(await read('/plans/' + String(direct.body.plan_id))).toEqual(expected);
  await api
    .post(items)
    .set(coach)
    .send({ ...body, client_key: randomUUID() })
    .expect(201);
  const assigned = await api
    .post(assign)
    .set(coach)
    .send({ trainee_id, student_label: 'PRIVATE_LABEL' })
    .expect(200);
  expect(await read('/plans/' + String(assigned.body.plans[0].id))).toEqual(expected);
});
it('reserves the 500th unassigned slot and still replays at capacity', async () => {
  const { api, coach, db } = await setup();
  const seed = item();
  await db
    .insertInto('plan_import_items')
    .values(
      Array.from({ length: 499 }, () => ({
        ...seed,
        client_key: randomUUID(),
        coach_id: ids.coach,
        content: JSON.stringify(seed.content),
        review: null,
      })),
    )
    .execute();
  await api.post(items).set(coach).send(seed).expect(201);
  await api.post(items).set(coach).send(seed).expect(200);
  await api.post(items).set(coach).send(item()).expect(409, { error: 'IMPORT_ITEM_LIMIT' });
  await api
    .post(items)
    .set(coach)
    .send({ ...item(), trainee_id })
    .expect(201);
}, 15000);

async function deletionFixture() {
  const ctx = await setup();
  const { api, coach } = ctx;
  const created = await api
    .post('/exercises')
    .set(coach)
    .send({
      name: 'Import variation',
      exercise_type: 'main_lift_variation',
      main_lift_family: 'squat',
      is_competition_lift: false,
      muscle_groups: ['quad'],
      equipment: ['barbell'],
      movement_pattern: [],
    })
    .expect(201);
  const exercise_id = String(created.body.id);
  const row = { ...exercise, exercise_id };
  const customDay = { ...day, exercises: [row, row] };
  const save = () =>
    api
      .post(items)
      .set(coach)
      .send({ ...item(), content: { upsert_days: [day, customDay] } })
      .expect(201);
  const remove = () => api.delete('/exercises/' + exercise_id).set(coach);
  return { ...ctx, exercise_id, customDay, save, remove };
}

it('exercise deletion counts distinct unassigned items, ignores other coaches and notes, and releases deleted items', async () => {
  const { api, coach, db, customDay, exercise_id, save, remove } = await deletionFixture();
  const first = await save();
  const second = await save();
  // A foreign coach cannot submit this ID via HTTP. Seed a stale reference to verify scoping.
  await db
    .insertInto('plan_import_items')
    .values({
      ...item(),
      coach_id: ids.otherCoach,
      content: JSON.stringify({ upsert_days: [customDay] }),
      review: null,
    })
    .execute();
  await api
    .post(items)
    .set(coach)
    .send({
      ...item(),
      content: { upsert_days: [{ ...day, exercises: [{ ...exercise, notes: exercise_id }] }] },
    })
    .expect(201);
  for (const [saved, plan_count] of [
    [first, 2],
    [second, 1],
  ] as const) {
    await remove().expect(409, { error: 'EXERCISE_IN_USE', plan_count, log_count: 0 });
    await api
      .delete(items + '/' + String(saved.body.id))
      .set(coach)
      .expect(204);
  }
  await remove().expect(204);
});

it('rejects warmup_overrides on every import day, even null, without saving the item', async () => {
  const { api, coach } = await setup();
  for (const target of [undefined, trainee_id]) {
    for (const warmup_overrides of [null, { added: [randomUUID()], removed: [], order: null }]) {
      await api
        .post(items)
        .set(coach)
        .send({
          ...item(),
          trainee_id: target,
          content: { upsert_days: [{ ...day, warmup_overrides }] },
        })
        .expect(400, { error: 'VALIDATION_ERROR' });
    }
  }
  await api.get(items).set(coach).expect(200, { items: [] });
});

it('exercise deletion winning before save leaves no dangling unassigned reference', async () => {
  const { api, coach, customDay, remove } = await deletionFixture();
  await remove().expect(204);
  await api
    .post(items)
    .set(coach)
    .send({ ...item(), content: { upsert_days: [customDay] } })
    .expect(422, { error: 'invalid_exercise' });
  await api.get(items).set(coach).expect(200, { items: [] });
});

it('checks the whole group before writing any plan when a later exercise is unavailable', async () => {
  const { api, db, coach } = await setup();
  const old = await api.post(items).set(coach).send(item()).expect(201);
  await db
    .updateTable('plan_import_items')
    .set({
      created_at: new Date('2000-01-01'),
      content: JSON.stringify({
        upsert_days: [{ ...day, exercises: [{ ...exercise, exercise_id: randomUUID() }] }],
      }),
    })
    .where('id', '=', String(old.body.id))
    .execute();
  await api.post(items).set(coach).send(item()).expect(201);
  await api
    .post(assign)
    .set(coach)
    .send({ student_label: 'PRIVATE_LABEL', trainee_id: ids.otherStudent })
    .expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
  await api
    .post(assign)
    .set(coach)
    .send({ student_label: 'PRIVATE_LABEL', trainee_id })
    .expect(422, { error: 'invalid_exercise' });
  await api.get(list).set(coach).expect(200, { plans: [] });
  const rows = await api.get(items).set(coach).expect(200);
  expect(rows.body.items).toEqual([
    expect.objectContaining({ plan_id: null }),
    expect.objectContaining({ plan_id: null }),
  ]);
});

it('applies the rest day flag to explicit is_rest including false, on save and assignment', async () => {
  const { api, coach, db } = await setup();
  for (const target of [null, trainee_id])
    for (const is_rest of [true, false]) {
      await api
        .post(items)
        .set(coach)
        .send({
          ...item(),
          trainee_id: target,
          content: { upsert_days: [{ ...day, is_rest, exercises: [] }] },
        })
        .expect(409, { error: 'REST_DAYS_DISABLED' });
    }
  const enabled = supertestApp(
    createApp({
      db,
      config: { ...config, DEEPSEEK_API_KEY: 'test-placeholder', PLAN_REST_DAYS_ENABLED: true },
      logger: pino({ level: 'silent' }),
    }),
  );
  await enabled
    .post(items)
    .set(coach)
    .send({ ...item(), content: { upsert_days: [{ ...day, is_rest: true, exercises: [] }] } })
    .expect(201);
  await api
    .post(assign)
    .set(coach)
    .send({ student_label: 'PRIVATE_LABEL', trainee_id })
    .expect(409, { error: 'REST_DAYS_DISABLED' });
  await api.get(list).set(coach).expect(200, { plans: [] });
});

it('preserves prescribed exercises on a rest day when enabled', async () => {
  const { api, coach } = await setup(1, false, true);
  const created = await api
    .post(items)
    .set(coach)
    .send({ ...item(), trainee_id, content: { upsert_days: [{ ...day, is_rest: true }] } })
    .expect(201);
  const plan = await api
    .get('/plans/' + String(created.body.plan_id) + '?include_rest_days=true')
    .set(coach)
    .expect(200);
  expect(plan.body.days[0]).toMatchObject({
    is_rest: true,
    exercises: [{ exercise_id: exercise.exercise_id }],
  });
});

it.each(['draft revision', 'history references'])(
  'protects %s on both deletion paths for older clients',
  async (kind) => {
    const { api, coach, db } = await setup();
    await sql`ALTER TABLE plan_sets ADD COLUMN top_set_drop_kg NUMERIC(5,1)`.execute(db);
    const body =
      kind === 'draft revision'
        ? { ...item(), review: { ...review, content: { pctLift: 'bench' } } }
        : {
            ...item(),
            start_date: '2020-01-01',
            content: {
              upsert_days: [
                {
                  ...day,
                  exercises: [
                    {
                      ...exercise,
                      sets: [
                        {
                          set_number: 1,
                          target_reps: 4,
                          load_mode: 'pct',
                          target_pct: 75,
                          pct_lift: 'squat',
                          set_type: 'working',
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          };
    const modern = { ...coach, 'X-MeetPR-Targets': '3' };
    const created = await api
      .post(items)
      .set(modern)
      .send({ ...body, trainee_id })
      .expect(201);
    const path = items + '/' + String(created.body.id);
    for (const url of ['/plans/' + String(created.body.plan_id), path]) {
      await api.delete(url).set(coach).expect(409, { error: 'PLAN_TARGETS_REQUIRE_UPDATE' });
    }
    await api.delete(path).set(modern).expect(204);
  },
);

const maxInt = 2147483647;
function numberedDay(set_number = 1, dayOrder = 0, exerciseOrder = 0) {
  return {
    ...day,
    sort_order: dayOrder,
    exercises: [
      { ...exercise, sort_order: exerciseOrder, sets: [{ ...exercise.sets[0], set_number }] },
    ],
  };
}
it.each([
  ['set_number', numberedDay(32768), review],
  ['day sort_order', numberedDay(1, maxInt + 1), review],
  ['exercise sort_order', numberedDay(1, 0, maxInt + 1), review],
  ['review.version', day, { ...review, version: maxInt + 1 }],
] as const)(
  'rejects out-of-range %s before storing any import',
  async (_field, badDay, badReview) => {
    const { api, coach } = await setup();
    for (const target of [null, trainee_id]) {
      await api
        .post(items)
        .set(coach)
        .send({
          ...item(),
          trainee_id: target,
          content: { upsert_days: [badDay] },
          review: badReview,
        })
        .expect(400, { error: 'VALIDATION_ERROR' });
    }
    await api.get(items).set(coach).expect(200, { items: [] });
    await api.get(list).set(coach).expect(200, { plans: [] });
  },
);
it('accepts the exact database integer limits on import', async () => {
  const { api, coach } = await setup();
  await api
    .post(items)
    .set(coach)
    .send({
      ...item(),
      content: { upsert_days: [numberedDay(32767, maxInt, maxInt)] },
      review: { ...review, version: maxInt },
    })
    .expect(201);
  await api
    .post(assign)
    .set(coach)
    .send({ student_label: 'PRIVATE_LABEL', trainee_id })
    .expect(200);
});
it('counts student labels in Unicode characters after trimming on save and assign', async () => {
  const { api, coach } = await setup();
  const student_label = '甲'.repeat(59) + '𠀀';
  await api
    .post(items)
    .set(coach)
    .send({ ...item(), student_label: student_label + '乙' })
    .expect(400);
  await api
    .post(items)
    .set(coach)
    .send({ ...item(), student_label: '  ' + student_label + ' ' })
    .expect(201);
  const result = await api.post(assign).set(coach).send({ student_label, trainee_id }).expect(200);
  expect(result.body.items).toHaveLength(1);
});

it('keeps the batch quota and weeks after the selected student deletes their account', async () => {
  const { api, coach, student, db } = await setup();
  await sql`CREATE TABLE user_identities(user_id uuid,provider text,apple_refresh_token text)`.execute(
    db,
  );
  const run = await api
    .post(root)
    .set(coach)
    .send({ ...batch, trainee_id })
    .expect(200);
  const remaining = async () =>
    (
      await api
        .get(root + '/status')
        .set(coach)
        .expect(200)
    ).body.remaining_today as number;
  expect(await remaining()).toBe(59);
  await api.delete('/me').set(student).expect(204);
  expect(await remaining()).toBe(59);
  await api
    .post(root + '/' + String(run.body.import_id) + '/weeks')
    .set(coach)
    .send({ weeks: [{ index: 0, cells: batch.sheets[0]?.cells }], header_cells: [] })
    .expect(200);
});
it('checks the bond only for single weeks even if an earlier batch row has a trainee', async () => {
  const { api, coach, db } = await setup();
  const run = await api
    .post(root)
    .set(coach)
    .send({ ...batch, trainee_id })
    .expect(200);
  const single = await api
    .post(root)
    .set(coach)
    .send({ trainee_id, source: 'file', sheets: batch.sheets })
    .expect(200);
  await db
    .updateTable('plan_import_runs')
    .set({ trainee_id })
    .where('mode', '=', 'batch')
    .execute();
  await db.deleteFrom('bind_requests').execute();
  const weeks = (id: string) =>
    api
      .post(root + '/' + id + '/weeks')
      .set(coach)
      .send({ weeks: [{ index: 0, cells: batch.sheets[0]?.cells }], header_cells: [] });
  await weeks(String(run.body.import_id)).expect(200);
  await weeks(String(single.body.import_id)).expect(404);
});

it.each(['direct', 'assign'])(
  'rechecks the binding after waiting for exercises on %s',
  async (mode) => {
    // pg-mem does not block on locks. Model an unbind committing while the
    // HTTP request is waiting for its catalog rows.
    let onLock: (() => Promise<void>) | undefined;
    const ctx = await makeContext(undefined, {
      config: { DEEPSEEK_API_KEY: 'test-placeholder' },
      afterQuery: async (query) => {
        if (query.includes('from "exercises"') && query.includes('for share')) await onLock?.();
      },
    });
    onTestFinished(() => ctx.db.destroy());
    const api = supertestApp(ctx.app);
    const coach = auth(ctx.coachToken);
    if (mode === 'assign') await api.post(items).set(coach).send(item()).expect(201);
    onLock = async () => {
      onLock = undefined;
      await ctx.db.deleteFrom('bind_requests').execute();
    };
    const request =
      mode === 'assign'
        ? api.post(assign).set(coach).send({ trainee_id, student_label: 'PRIVATE_LABEL' })
        : api
            .post(items)
            .set(coach)
            .send({ ...item(), trainee_id });
    await request.expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
    await api.get(list).set(coach).expect(200, { plans: [] });
    const remaining = await api.get(items).set(coach).expect(200);
    expect(remaining.body.items).toEqual(
      mode === 'assign' ? [expect.objectContaining({ plan_id: null })] : [],
    );
  },
);

it('locks the plan once while checking the revision on item deletion', async () => {
  let locks = 0;
  const ctx = await makeContext(undefined, {
    config: { DEEPSEEK_API_KEY: 'test-placeholder' },
    afterQuery: (query) => {
      if (query.includes('from "plans"') && query.includes('for update')) locks++;
      return Promise.resolve();
    },
  });
  onTestFinished(() => ctx.db.destroy());
  const api = supertestApp(ctx.app);
  const coach = auth(ctx.coachToken);
  const created = await api
    .post(items)
    .set(coach)
    .send({ ...item(), trainee_id })
    .expect(201);
  locks = 0;
  await api
    .delete(items + '/' + String(created.body.id))
    .set(coach)
    .expect(204);
  expect(locks).toBe(1);
});

it.each(['pending', 'direct', 'assign', 'delete'])(
  'starts the %s import transaction with the coach lock before reading items',
  async (mode) => {
    const statements: string[] = [];
    const ctx = await makeContext(undefined, {
      config: { DEEPSEEK_API_KEY: 'test-placeholder' },
      afterQuery: (query) => {
        statements.push(query);
        return Promise.resolve();
      },
    });
    onTestFinished(() => ctx.db.destroy());
    const api = supertestApp(ctx.app);
    const coach = auth(ctx.coachToken);
    const saved = await api.post(items).set(coach).send(item()).expect(201);
    statements.length = 0;
    if (mode === 'delete')
      await api
        .delete(items + '/' + String(saved.body.id))
        .set(coach)
        .expect(204);
    else if (mode === 'assign')
      await api
        .post(assign)
        .set(coach)
        .send({ trainee_id, student_label: 'PRIVATE_LABEL' })
        .expect(200);
    else
      await api
        .post(items)
        .set(coach)
        .send({ ...item(), trainee_id: mode === 'direct' ? trainee_id : null })
        .expect(201);

    const begin = statements.indexOf('begin');
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(statements[begin + 1]).toMatch(/from "users".*for no key update$/);
    expect(statements.slice(begin + 2).some((q) => q.includes('from "plan_import_items"'))).toBe(
      true,
    );
    expect(
      statements.some((q) => q.includes('from "plan_import_items"') && q.includes('for update')),
    ).toBe(false);
  },
);
