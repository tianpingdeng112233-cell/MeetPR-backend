import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  auth,
  createPublishedPlan,
  makeContext,
  ids,
  signToken,
  type TestContext,
} from './helpers/studentActions';
import { createReadyAttachment, makeFakeOss } from './helpers/uploads';
import supertest from 'supertest';
import { createServer } from 'node:net';
import { request, type InMemoryResponse } from './helpers/inMemoryRequest';
import { billingDay } from '../src/services/coach-entitlements';

// Exercise the same Express app without a listening socket only on restricted runners.
let canListen = true;
beforeAll(async () => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') {
        reject(error);
        return;
      }
      canListen = false;
      resolve();
    });
    server.listen(0, '127.0.0.1', () =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  });
});

interface HttpRequest extends PromiseLike<Pick<InMemoryResponse, 'status' | 'body' | 'text'>> {
  set(headers: Record<string, string>): HttpRequest;
  send(body: object): HttpRequest;
}
type HttpClient = Record<
  'get' | 'post' | 'put' | 'delete' | 'patch',
  (path: string) => HttpRequest
>;
const contexts: TestContext[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(contexts.splice(0).map((ctx) => ctx.db.destroy()));
});
async function setup(enforced = true) {
  const oss = makeFakeOss();
  const ctx = await makeContext(undefined, {
    oss: oss.service,
    config: { COACH_BILLING_ENFORCED: enforced, COACH_PLAN_SHIFT_ENABLED: true },
  });
  contexts.push(ctx);
  for (const file of ['0076-plan-import-runs.sql', '0095-coach-entitlements.sql'])
    await sql.raw(readFileSync('db/migrations/' + file, 'utf8')).execute(ctx.db);
  const admin = randomUUID();
  await ctx.db
    .insertInto('users')
    .values({ id: admin, role: 'admin', password_hash: 'disabled' })
    .execute();
  const api: HttpClient = canListen ? supertest(ctx.app) : request(ctx.app);
  return {
    ...ctx,
    oss,
    api,
    coach: auth(ctx.coachToken),
    admin: auth(signToken(admin, 'admin')),
    adminId: admin,
  };
}
const adminPath = '/admin/coaches/' + ids.coach + '/entitlement';
async function setupAfterVipExpiry() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T15:59:59Z'));
  const ctx = await setup();
  const saved = await ctx.api
    .put(adminPath)
    .set(ctx.admin)
    .send({ vip_tier: 'growth', vip_until: '2026-12-01', note: 'VIP ending today' });
  expect(saved.status).toBe(200);
  expect((await ctx.api.get('/coach/entitlement').set(ctx.coach)).body).toMatchObject({
    status: 'vip',
    daysLeft: 0,
    graceUntil: null,
  });
  vi.setSystemTime(new Date('2026-12-01T16:00:00Z'));
  return ctx;
}

it.each([false, true])('reports billingEnforced=%s for an expired coach', async (enforced) => {
  const { api, coach } = await setup(enforced);
  const response = await api.get('/coach/entitlement').set(coach);
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ status: 'expired', billingEnforced: enforced });
});

it('keeps trialImports null for a trial coach with billing enforced', async () => {
  const { api, coach, admin } = await setup();
  await api.put(adminPath).set(admin).send({ trial_until: '2099-12-01', note: 'trial' });
  expect((await api.get('/coach/entitlement').set(coach)).body).toMatchObject({
    status: 'trial',
    trialImports: null,
  });
});

it('returns stored entitlement dates and tier after VIP expiry', async () => {
  const { api, coach, admin } = await setup();
  const read = () => api.get('/coach/entitlement').set(coach);
  const empty = await read();
  expect(empty.status).toBe(200);
  expect(empty.body).toMatchObject({
    lastTier: null,
    lastDates: { trialUntil: null, vipUntil: null, legacyFreeUntil: null },
  });
  const saved = await api.put(adminPath).set(admin).send({
    trial_until: '2020-01-31',
    legacy_free_until: '2020-06-30',
    vip_tier: 'growth',
    vip_until: '2020-12-01',
    note: 'expired periods',
  });
  expect(saved.status).toBe(200);
  expect((await read()).body).toMatchObject({
    status: 'expired',
    tier: null,
    until: null,
    lastTier: 'growth',
    lastDates: { trialUntil: '2020-01-31', legacyFreeUntil: '2020-06-30', vipUntil: '2020-12-01' },
  });
});

it('returns resolved coach status with flag off and audits manual changes under the live admin guard', async () => {
  const { api, coach, admin, adminId } = await setup(false);
  expect((await api.get('/coach/entitlement').set(coach)).body).toMatchObject({
    status: 'expired',
    boundStudents: 1,
    trialImports: null,
  });
  expect((await api.put(adminPath).set(coach).send({ note: 'test' })).status).toBe(403);
  for (const body of [
    { vip_tier: 'starter' },
    { vip_tier: 'custom', note: 'test' },
    { trial_until: '2026-02-30', note: 'test' },
  ])
    expect((await api.put(adminPath).set(admin).send(body)).status).toBe(422);
  expect(
    (await api.put(adminPath).set(admin).send({ trial_until: '2099-12-01', note: 'trial' })).status,
  ).toBe(200);
  expect((await api.get('/coach/entitlement').set(coach)).body).toMatchObject({
    status: 'trial',
    trialImports: null,
  });
  expect(
    (
      await api.put(adminPath).set(admin).send({
        vip_tier: 'custom',
        vip_student_limit: 80,
        vip_until: '2099-12-31',
        trial_until: null,
        note: 'manual',
      })
    ).status,
  ).toBe(200);
  const result = (await api.get(adminPath).set(admin)).body;
  expect(result.entitlement).toMatchObject({
    vip_tier: 'custom',
    vip_student_limit: 80,
    trial_until: null,
  });
  expect(result.resolved).toMatchObject({ status: 'vip', studentLimit: 80 });
  expect(result.events).toHaveLength(2);
  expect(result.events[0]).toMatchObject({
    actor_user_id: adminId,
    kind: 'admin_set',
    note: 'manual',
    before: { trial_until: '2099-12-01' },
    after: { trial_until: null, vip_until: '2099-12-31' },
  });
});
it('blocks plan writes the day after VIP expiry and preserves draft and saved revision through renewal', async () => {
  const ctx = await setupAfterVipExpiry();
  const { planId, dayId, planExerciseId } = await createPublishedPlan(ctx);
  const set = await ctx.db
    .selectFrom('plan_sets')
    .select('id')
    .where('plan_exercise_id', '=', planExerciseId)
    .executeTakeFirstOrThrow();
  const plan = '/plans/' + planId,
    day = '/plans/days/' + dayId,
    exercise = '/plans/exercises/' + planExerciseId;
  for (const [method, path, body] of [
    [
      'post',
      '/plans',
      {
        trainee_id: ids.trainee,
        name: 'Plan',
        start_date: '2026-05-01',
        end_date: '2026-05-28',
        plan_weeks: 4,
        source: 'coach',
      },
    ],
    ['patch', plan, { name: 'rename' }],
    ['post', plan + '/imported-history', { confirm: true }],
    ['post', plan + '/days/batch', {}],
    ['post', plan + '/days', {}],
    ['patch', day, {}],
    ['delete', day, {}],
    ['post', day + '/exercises', {}],
    ['patch', exercise, {}],
    ['delete', exercise, {}],
    ['post', exercise + '/sets', {}],
    ['patch', '/plans/sets/' + set.id, {}],
    ['delete', '/plans/sets/' + set.id, {}],
    ['post', plan + '/shift', {}],
    ['delete', plan + '/shift', {}],
  ] as const) {
    const r = await ctx.api[method](path).set(ctx.coach).send(body);
    expect([r.status, r.body], method + ' ' + path).toEqual([
      402,
      { error: 'ENTITLEMENT_REQUIRED', reason: 'expired', status: 'expired' },
    ]);
  }
  await ctx.db.updateTable('plans').set({ status: 'paused' }).where('id', '=', planId).execute();
  expect((await ctx.api.patch(plan).set(ctx.coach).send({ status: 'published' })).status).toBe(402);
  await ctx.db.updateTable('plans').set({ status: 'draft' }).where('id', '=', planId).execute();
  expect((await ctx.api.patch(plan).set(ctx.coach).send({ name: 'Saved draft' })).status).toBe(200);
  const revision = { version: 1, content_hash: 'draft', content: { name: 'draft revision' } };
  expect(
    (
      await ctx.api
        .put(plan + '/pending-revision')
        .set(ctx.coach)
        .send(revision)
    ).status,
  ).toBe(200);
  expect((await ctx.api.post(plan + '/publish').set(ctx.coach)).status).toBe(402);
  expect(
    (
      await ctx.api
        .put(adminPath)
        .set(ctx.admin)
        .send({ vip_tier: 'starter', vip_until: '2099-12-31', note: 'renew' })
    ).status,
  ).toBe(200);
  expect((await ctx.api.post(plan + '/publish').set(ctx.coach)).status).toBe(200);
  expect((await ctx.api.get(plan).set(ctx.coach)).body).toMatchObject({
    name: 'Saved draft',
    status: 'published',
  });
  expect((await ctx.api.get(plan + '/pending-revision').set(ctx.coach)).body).toMatchObject(
    revision,
  );
});
it.each(['trial', 'expired', 'the day after VIP expiry'])(
  'keeps student training and videos accessible during %s and restores video links on renewal',
  async (status) => {
    const ctx = status === 'the day after VIP expiry' ? await setupAfterVipExpiry() : await setup();
    if (status === 'trial')
      await ctx.api
        .put(adminPath)
        .set(ctx.admin)
        .send({ trial_until: '2099-12-01', note: 'trial' });
    const student = auth(ctx.traineeToken);
    const { planId, planExerciseId } = await createPublishedPlan(ctx);
    const plan = await ctx.api.get('/plans/' + planId).set(student);
    expect(plan.status).toBe(200);
    const log = await ctx.api.post('/sets/log').set(student).send({
      plan_exercise_id: planExerciseId,
      rpe: '8',
      set_index: 0,
      weight_kg: '100.00',
      reps: 5,
      completed: true,
    });
    expect(log.status, log.text).toBe(201);
    const attachment = await createReadyAttachment(ctx, ctx.traineeToken, {
      set_log_id: log.body.id,
    });
    const chatVideo = await createReadyAttachment(ctx, ctx.traineeToken, { kind: 'chat_video' });
    await ctx.db
      .updateTable('bind_requests')
      .set({ responded_at: new Date() })
      .where('coach_id', '=', ids.coach)
      .execute();
    const conversation = await ctx.api
      .post('/conversations')
      .set(student)
      .send({ other_user_id: ids.coach });
    const messages = '/conversations/' + String(conversation.body.conversation.id) + '/messages';
    expect(
      (
        await ctx.api
          .post(messages)
          .set(student)
          .send({ kind: 'text', body: '[视频]', video_id: chatVideo, client_id: 'video' })
      ).status,
    ).toBe(201);
    const feedback = { student_id: ids.trainee, video_id: attachment, text: 'History' };
    await ctx.db
      .insertInto('feedback')
      .values({ ...feedback, coach_id: ids.coach })
      .execute();
    const feedbackPath = '/students/' + ids.trainee + '/feedback';
    const wall = '/students/' + ids.trainee + '/videos';
    const video = '/videos/' + attachment,
      download = '/uploads/' + attachment + '/url';
    expect((await ctx.api.get(download).set(student)).body.url).toEqual(expect.any(String));
    expect((await ctx.api.get(feedbackPath).set(student)).body.items[0]).toMatchObject({
      text: 'History',
      video: { poster_url: expect.any(String) },
    });
    if (status === 'trial') {
      expect((await ctx.api.get(download).set(ctx.coach)).body.url).toContain('sig=get');
      await ctx.api
        .put(adminPath)
        .set(ctx.admin)
        .send({ trial_until: '2020-01-31', note: 'expire trial' });
    }
    const markerBody = { time_ms: 10, note: 'Review' };
    for (const [method, path, body] of [
      ['get', download, {}],
      ['get', '/uploads/' + chatVideo + '/url', {}],
      ['get', video + '/markers', {}],
      ['post', video + '/markers', markerBody],
      ['delete', video + '/markers/' + randomUUID(), {}],
      ['post', video + '/viewed', {}],
      ['post', '/coach/feedback', feedback],
    ] as const) {
      const r = await ctx.api[method](path).set(ctx.coach).send(body);
      expect([r.status, r.body], path).toEqual([
        402,
        { error: 'ENTITLEMENT_REQUIRED', reason: 'video_requires_vip', status: 'expired' },
      ]);
    }
    const signs = ctx.oss.calls.signGet.length,
      posters = ctx.oss.calls.signPoster.length;
    expect((await ctx.api.get(wall).set(ctx.coach)).body.videos[0]).toMatchObject({
      id: attachment,
      video_locked: true,
      poster_url: null,
    });
    expect((await ctx.api.get(messages).set(ctx.coach)).body.messages[0]).toMatchObject({
      video_id: chatVideo,
      video_url: null,
      poster_url: null,
      video_locked: true,
    });
    expect((await ctx.api.get(feedbackPath).set(ctx.coach)).body.items[0]).toMatchObject({
      text: 'History',
      video: { id: attachment, video_locked: true, poster_url: null },
    });
    expect([ctx.oss.calls.signGet.length, ctx.oss.calls.signPoster.length]).toEqual([
      signs,
      posters,
    ]);
    await ctx.api
      .put(adminPath)
      .set(ctx.admin)
      .send({ vip_tier: 'starter', vip_until: '2099-12-31', note: 'renew' });
    expect((await ctx.api.get(download).set(ctx.coach)).status).toBe(200);
    expect((await ctx.api.get('/uploads/' + chatVideo + '/url').set(ctx.coach)).status).toBe(200);
    expect(
      (await ctx.api.get('/uploads/' + chatVideo + '/url').set(auth(ctx.otherCoachToken))).status,
    ).toBe(404);
    expect((await ctx.api.get(messages).set(ctx.coach)).body.messages[0].video_url).toEqual(
      expect.any(String),
    );
    expect((await ctx.api.get(feedbackPath).set(ctx.coach)).body.items[0].video.poster_url).toEqual(
      expect.any(String),
    );
    expect((await ctx.api.get(wall).set(ctx.coach)).body.videos[0].poster_url).toEqual(
      expect.any(String),
    );
    expect((await ctx.api.post('/coach/feedback').set(ctx.coach).send(feedback)).status).toBe(201);
  },
);
it('keeps an application pending the day after VIP expiry and at capacity, then accepts after unbinding or in trial at sixty', async () => {
  const ctx = await setupAfterVipExpiry();
  await sql`ALTER TABLE bind_requests ADD COLUMN skip_reason text`.execute(ctx.db);
  async function bond(status: 'accepted' | 'pending') {
    const student = await ctx.db
      .insertInto('users')
      .values({ role: 'coached_student', password_hash: 'disabled' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return ctx.db
      .insertInto('bind_requests')
      .values({
        student_id: student.id,
        coach_id: ids.coach,
        status,
        expired_at: new Date('2099-12-31'),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  }
  for (let i = 1; i < 10; i++) await bond('accepted');
  const pending = await bond('pending');
  const accept = (id: string) =>
    ctx.api
      .post('/coach/bind-requests/' + id + '/accept')
      .set(ctx.coach)
      .send({ skip_evaluation: true });
  const expired = await accept(pending.id);
  expect([expired.status, expired.body]).toEqual([
    402,
    { error: 'ENTITLEMENT_REQUIRED', reason: 'expired', status: 'expired' },
  ]);
  await ctx.api
    .put(adminPath)
    .set(ctx.admin)
    .send({ vip_tier: 'starter', vip_until: '2099-12-31', note: 'starter' });
  const capped = await accept(pending.id);
  expect([capped.status, capped.body]).toEqual([
    402,
    { error: 'ENTITLEMENT_REQUIRED', reason: 'student_limit', status: 'vip', limit: 10, bound: 10 },
  ]);
  expect(
    (
      await ctx.db
        .selectFrom('bind_requests')
        .select('status')
        .where('id', '=', pending.id)
        .executeTakeFirstOrThrow()
    ).status,
  ).toBe('pending');
  await ctx.db
    .updateTable('bind_requests')
    .set({ status: 'ended' })
    .where('student_id', '=', ids.trainee)
    .where('coach_id', '=', ids.coach)
    .execute();
  expect((await accept(pending.id)).status).toBe(200);
  await ctx.api
    .put(adminPath)
    .set(ctx.admin)
    .send({ vip_until: null, trial_until: '2099-12-31', note: 'trial' });
  for (let i = 10; i < 59; i++) await bond('accepted');
  expect((await accept((await bond('pending')).id)).status).toBe(200);
  expect((await ctx.api.get('/coach/entitlement').set(ctx.coach)).body.boundStudents).toBe(60);
});
it('retains the stored student limit on a same-tier renewal', async () => {
  const ctx = await setup();
  await ctx.db
    .updateTable('coach_entitlements')
    .set({ vip_tier: 'starter', vip_student_limit: 12, vip_until: '2026-12-01' })
    .where('coach_user_id', '=', ids.coach)
    .execute();
  await ctx.api
    .put(adminPath)
    .set(ctx.admin)
    .send({ vip_tier: 'starter', vip_until: '2099-12-31', note: 'renew' });
  expect((await ctx.api.get('/coach/entitlement').set(ctx.coach)).body.studentLimit).toBe(12);
});
it('preserves the existing student-only and delete-plan errors for an expired coach', async () => {
  const ctx = await setup();
  const { planId, dayId } = await createPublishedPlan(ctx);
  expect((await ctx.api.post('/plans/days/' + dayId + '/complete').set(ctx.coach)).status).toBe(
    403,
  );
  expect((await ctx.api.delete('/plans/' + planId).set(ctx.coach)).status).toBe(409);
});
it.each(['trial_until', 'legacy_free_until'] as const)(
  'blocks plan creation the day after %s and exposes the stored end date',
  async (field) => {
    const ctx = await setup();
    const yesterday = billingDay(new Date(Date.now() - 86400000));
    await ctx.db
      .updateTable('coach_entitlements')
      .set({ [field]: yesterday })
      .where('coach_user_id', '=', ids.coach)
      .execute();
    const state = await ctx.api.get('/coach/entitlement').set(ctx.coach);
    expect(state.status).toBe(200);
    expect(state.body).toMatchObject({
      status: 'expired',
      until: null,
      graceUntil: null,
      daysLeft: 0,
      lastDates: { [field === 'trial_until' ? 'trialUntil' : 'legacyFreeUntil']: yesterday },
    });
    const plan = await ctx.api.post('/plans').set(ctx.coach).send({
      trainee_id: ids.trainee,
      name: 'Plan',
      start_date: '2027-01-01',
      end_date: '2027-01-28',
      plan_weeks: 4,
      source: 'coach',
    });
    expect([plan.status, plan.body]).toEqual([
      402,
      { error: 'ENTITLEMENT_REQUIRED', status: 'expired', reason: 'expired' },
    ]);
  },
);
const activeStatuses = ['trial', 'vip', 'legacy_free', 'off'] as const;
async function setStatus(
  ctx: Awaited<ReturnType<typeof setup>>,
  status: (typeof activeStatuses)[number],
) {
  if (status === 'off') return;
  const date = billingDay();
  const patch =
    status === 'vip'
      ? { vip_tier: 'starter' as const, vip_student_limit: 10, vip_until: date }
      : status === 'trial'
        ? { trial_until: date }
        : { legacy_free_until: date };
  await ctx.db
    .updateTable('coach_entitlements')
    .set(patch)
    .where('coach_user_id', '=', ids.coach)
    .execute();
}
it.each(activeStatuses)(
  'allows plan tree, binding and entitled video actions for %s',
  async (status) => {
    const ctx = await setup(status !== 'off');
    await setStatus(ctx, status);
    const { planId } = await createPublishedPlan(ctx);
    const plan = '/plans/' + planId;
    const send = async (
      method: 'get' | 'put' | 'post' | 'delete' | 'patch',
      path: string,
      body: Record<string, unknown>,
      expected: number,
    ) => {
      const result = await ctx.api[method](path).set(ctx.coach).send(body);
      expect(result.status, method + ' ' + path + ' ' + result.text).toBe(expected);
      return result.body as { id: string };
    };
    await ctx.db.updateTable('plans').set({ status: 'draft' }).where('id', '=', planId).execute();
    await send(
      'post',
      '/plans',
      {
        trainee_id: ids.trainee,
        name: 'Plan',
        start_date: '2027-01-01',
        end_date: '2027-01-28',
        plan_weeks: 4,
        source: 'coach',
      },
      201,
    );
    await send('post', plan + '/publish', {}, 200);
    await send('patch', plan, { status: 'paused' }, 200);
    await send('patch', plan, { status: 'published' }, 200);
    await send('post', plan + '/days/batch', {}, 200);
    const day = await send(
      'post',
      plan + '/days',
      { day_of_week: 2, week_number: 1, sort_order: 0 },
      201,
    );
    const dayPath = '/plans/days/' + day.id;
    await send('patch', dayPath, { sort_order: 1 }, 200);
    const exercise = await send(
      'post',
      dayPath + '/exercises',
      { exercise_id: ids.exercise, is_main_lift: true, sort_order: 0 },
      201,
    );
    const exercisePath = '/plans/exercises/' + exercise.id;
    await send('patch', exercisePath, { notes: 'updated' }, 200);
    const set = await send(
      'post',
      exercisePath + '/sets',
      {
        set_number: 1,
        target_reps: 5,
        intensity_mode: 'weight',
        target_value: '100',
        set_type: 'working',
      },
      201,
    );
    await send('patch', '/plans/sets/' + set.id, { target_reps: 4 }, 200);
    await send('delete', '/plans/sets/' + set.id, {}, 204);
    await send('delete', exercisePath, {}, 204);
    await send('delete', dayPath, {}, 204);
    await send('post', plan + '/shift', { anchor_date: '2026-05-01', offset_days: 1 }, 201);
    await send('delete', plan + '/shift', {}, 204);
    await send('post', plan + '/imported-history', { confirm: true }, 200);
    await sql`ALTER TABLE bind_requests ADD COLUMN skip_reason text`.execute(ctx.db);
    const pending = await ctx.db
      .insertInto('bind_requests')
      .values({
        coach_id: ids.coach,
        student_id: ids.otherStudent,
        status: 'pending',
        expired_at: new Date('2099-12-31'),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await send(
      'post',
      '/coach/bind-requests/' + pending.id + '/accept',
      { skip_evaluation: true },
      200,
    );

    const video = await createReadyAttachment(ctx, ctx.traineeToken);
    const path = '/videos/' + video;
    const feedback = { student_id: ids.trainee, video_id: video, text: 'review' };
    await ctx.db
      .insertInto('feedback')
      .values({ ...feedback, coach_id: ids.coach })
      .execute();
    await send('get', '/uploads/' + video + '/url', {}, 200);
    await send('get', path + '/markers', {}, 200);
    const marker = await send('post', path + '/markers', { time_ms: 1 }, 201);
    await send('delete', path + '/markers/' + marker.id, {}, 204);
    await send('post', path + '/viewed', {}, 200);
    await send('post', '/coach/feedback', feedback, 201);
    await ctx.db
      .updateTable('bind_requests')
      .set({ responded_at: new Date() })
      .where('coach_id', '=', ids.coach)
      .execute();
    const student = auth(ctx.traineeToken);
    const chatVideo = await createReadyAttachment(ctx, ctx.traineeToken, { kind: 'chat_video' });
    const opened = await ctx.api
      .post('/conversations')
      .set(student)
      .send({ other_user_id: ids.coach });
    const messages = '/conversations/' + String(opened.body.conversation.id) + '/messages';
    expect(
      (
        await ctx.api
          .post(messages)
          .set(student)
          .send({ kind: 'text', body: '[视频]', video_id: chatVideo, client_id: 'matrix' })
      ).status,
    ).toBe(201);
    await send('get', '/uploads/' + chatVideo + '/url', {}, status === 'off' ? 404 : 200);
    const item = (await ctx.api.get(messages).set(ctx.coach)).body.messages[0];
    const wall = (await ctx.api.get('/students/' + ids.trainee + '/videos').set(ctx.coach)).body
      .videos[0];
    const reviewed = (await ctx.api.get('/students/' + ids.trainee + '/feedback').set(ctx.coach))
      .body.items[0].video;
    for (const v of [item, wall, reviewed]) {
      expect(v).not.toHaveProperty('video_locked');
      expect(v.poster_url).toContain('sig=poster');
    }
    expect(item.video_url).toContain('sig=get');
  },
);
