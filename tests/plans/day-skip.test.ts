import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { runDailySettlement } from '../../src/jobs/activity-settlement';
import { randomUUID } from 'node:crypto';
import { expect, it, vi, onTestFinished } from 'vitest';
import { createApp } from '../../src/app';
import pino from 'pino';
import { config, auth, createPublishedPlan, ids, makeContext } from '../helpers/studentActions';
import { supertestApp } from '../helpers/supertest';

async function setup(enabled = true, push = false) {
  const ctx = await makeContext(undefined, {
    config: enabled
      ? { STUDENT_DAY_SKIP_ENABLED: true, PLAN_REST_DAYS_ENABLED: true, PUSH_ENABLED: push }
      : {},
  });
  const { db } = ctx;
  await sql
    .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
    .execute(db);
  onTestFinished(() => db.destroy());
  await db
    .updateTable('bind_requests')
    .set({ status: 'ended' })
    .where('coach_id', '=', ids.otherCoach)
    .execute();
  const plan = await createPublishedPlan(ctx);
  const api = supertestApp(ctx.app);
  const student = auth(ctx.traineeToken);
  const coach = auth(ctx.coachToken);
  const detail = (actor = student) => api.get('/plans/' + plan.planId).set(actor);
  const ask = (day = plan.dayId, reason = ' 出差 ', client_id = randomUUID(), actor = student) =>
    api
      .post('/plans/days/' + day + '/skip-request')
      .set(actor)
      .send({ client_id, reason });
  const off = supertestApp(createApp({ db, config, logger: pino({ level: 'silent' }) }));
  const decide = (request_id: string, decision = 'approve', actor = coach, client = api) =>
    client
      .post('/plans/days/' + plan.dayId + '/skip-decision')
      .set(actor)
      .send({ request_id, decision });
  const remove = (client = api) =>
    client.delete('/plans/days/' + plan.dayId + '/skip-request').set(student);
  const alerts = () => api.get('/coach/overview-alerts').set(coach).expect(200);
  const chat = async () => {
    const inbox = await api.get('/conversations').set(coach).expect(200);
    return (
      await api
        .get('/conversations/' + String(inbox.body.conversations[0].id) + '/messages')
        .set(coach)
        .expect(200)
    ).body.messages as unknown[];
  };
  return { ...plan, ctx, db, api, student, coach, detail, ask, decide, remove, alerts, chat, off };
}

it('A1 defaults off and omits the flag', async () => {
  const { ask, detail } = await setup(false);
  await ask().expect(409, { error: 'DAY_SKIP_DISABLED' });
  const result = await detail().expect(200);
  expect(result.body).not.toHaveProperty('day_skip_enabled');
  expect(result.body.days[0]).toHaveProperty('skip', null);
});

it('A2 creates one pending request linked to one unread chat and visible to both', async () => {
  const { ask, detail, coach, api, db } = await setup();
  const {
    body: { skip },
  } = await ask().expect(201);
  expect(skip).toEqual({
    id: expect.any(String),
    status: 'pending',
    reason: '出差',
    requested_at: expect.any(String),
    decided_at: null,
  });
  expect((await detail().expect(200)).body).toMatchObject({
    day_skip_enabled: true,
    days: [{ skip }],
  });
  const view = await detail(coach).expect(200);
  expect(view.body).not.toHaveProperty('day_skip_enabled');
  expect(view.body.days[0].skip).toEqual(skip);
  const inbox = await api.get('/conversations').set(coach).expect(200);
  expect(inbox.body.conversations).toMatchObject([
    {
      unread_count: 1,
      last_message: { seq: 1, sender_id: ids.trainee, preview: '申请跳过 W1 D1（周五 5/1）\n出差' },
    },
  ]);
  expect(await db.selectFrom('plan_day_skips').select('message_id').execute()).toEqual([
    { message_id: inbox.body.conversations[0].last_message.id },
  ]);
});

it('A3 replays client id and pending without editing or sending again', async () => {
  const { ask, api, coach } = await setup();
  const id = randomUUID();
  const first = await ask(undefined, undefined, id).expect(201);
  await ask(undefined, '改', id).expect(200, first.body);
  await ask(undefined, '改').expect(200, first.body);
  expect((await api.get('/conversations').set(coach)).body.conversations[0].unread_count).toBe(1);
});

it('A4 rejects invalid reasons and chat-blocked content, counts Unicode characters', async () => {
  const { ask, db } = await setup();
  await db.insertInto('coach_review_words').values({ word: 'badword' }).execute();
  for (const reason of [' \n ', '🏋'.repeat(201)]) await ask(undefined, reason).expect(400);
  await ask(undefined, 'BADWORD').expect(422, { error: 'CONTENT_BLOCKED' });
  await ask(undefined, '🏋'.repeat(200)).expect(201);
});

it('A4 checks ownership, active bond, publication, rest, placeholder and completion', async () => {
  const { ask, db, dayId, ctx } = await setup();
  await ask(undefined, undefined, undefined, auth(ctx.otherStudentToken)).expect(403, {
    error: 'NOT_PLAN_STUDENT',
  });
  await db.updateTable('plans').set({ status: 'paused' }).execute();
  await ask().expect(409, { error: 'PLAN_NOT_ACTIVE' });
  await db.updateTable('plans').set({ status: 'published' }).execute();
  for (const field of ['is_rest', 'is_placeholder'] as const) {
    await db
      .updateTable('plan_days')
      .set({ [field]: true })
      .execute();
    await ask().expect(409, { error: 'PLAN_DAY_REST' });
    await db
      .updateTable('plan_days')
      .set({ [field]: false })
      .execute();
  }
  await db
    .insertInto('plan_day_completions')
    .values({ student_id: ids.trainee, plan_day_id: dayId, source: 'manual' })
    .execute();
  await ask().expect(409, { error: 'DAY_COMPLETED' });
  await db.updateTable('bind_requests').set({ status: 'ended' }).execute();
  await ask().expect(403, { error: 'CHAT_BIND_REQUIRED' });
  await db.updateTable('plans').set({ coach_id: null }).execute();
  await ask().expect(403, { error: 'CHAT_BIND_REQUIRED' });
});

it('A5 uses the student 04:00 boundary, or first untouched day even tomorrow', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(new Date('2026-05-01T19:59:00Z'));
  const { ask, db, planId } = await setup();
  const [today, tomorrow] = await db
    .insertInto('plan_days')
    .values(
      [2, 3].map((day_of_week) => ({
        plan_id: planId,
        week_number: 1,
        day_of_week,
        sort_order: 0,
      })),
    )
    .returning('id')
    .execute();
  if (!today || !tomorrow) throw new Error('Missing fixture days');
  await ask(today.id).expect(409, { error: 'DAY_NOT_SKIPPABLE' });
  vi.setSystemTime(new Date('2026-05-01T20:00:00Z'));
  await ask().expect(201);
  await ask(today.id).expect(201);
  await ask(tomorrow.id).expect(409, { error: 'DAY_NOT_SKIPPABLE' });
  await db
    .updateTable('plan_day_skips')
    .set({ status: 'approved', decided_at: new Date() })
    .execute();
  await ask(tomorrow.id).expect(201);
});

it('A6 approves once, clears alert and rejects stale or opposite decisions', async () => {
  const { ask, decide, alerts, chat } = await setup();
  const {
    body: { skip },
  } = await ask().expect(201);
  expect((await alerts()).body.skip_requests).toHaveLength(1);
  const result = await decide(skip.id).expect(200);
  expect(result.body.skip).toEqual({ ...skip, status: 'approved', decided_at: expect.any(String) });
  await decide(skip.id).expect(200, result.body);
  await decide(skip.id, 'decline').expect(409, { error: 'SKIP_REQUEST_CHANGED' });
  await decide(randomUUID()).expect(409, { error: 'SKIP_REQUEST_CHANGED' });
  await ask().expect(409, { error: 'DAY_ALREADY_SKIPPED' });
  expect((await alerts()).body.skip_requests).toEqual([]);
  expect(await chat()).toMatchObject([
    { sender_id: ids.coach, body: '同意跳过 W1 D1（周五 5/1）' },
    { sender_id: ids.trainee },
  ]);
});

it('A7 preserves decline on delete and changes id on reapplication', async () => {
  const { ask, decide, remove, chat } = await setup();
  const client = randomUUID();
  const {
    body: { skip },
  } = await ask(undefined, undefined, client).expect(201);
  const declined = await decide(skip.id, 'decline').expect(200);
  await remove().expect(204);
  await ask(undefined, undefined, client).expect(200, declined.body);
  const next = await ask().expect(201);
  expect(next.body.skip.id).not.toBe(skip.id);
  await decide(skip.id).expect(409, { error: 'SKIP_REQUEST_CHANGED' });
  expect(await chat()).toHaveLength(3);
});

it('A8 withdraws and restores once each, handles existing data with flag off', async () => {
  const { ask, decide, remove, chat, detail, off } = await setup();
  const first = await ask().expect(201);
  await remove().expect(204);
  await remove().expect(204);
  await decide(first.body.skip.id).expect(409, { error: 'SKIP_REQUEST_CHANGED' });
  const next = await ask().expect(201);
  await decide(next.body.skip.id, 'approve', undefined, off).expect(200);
  await remove(off).expect(204);
  await remove().expect(204);
  expect((await detail()).body.days[0].skip).toBeNull();
  expect(await chat()).toMatchObject([
    { body: 'W1 D1（周五 5/1）我补上' },
    {},
    {},
    { body: '不跳过了，W1 D1（周五 5/1）我会练' },
    {},
  ]);
});

it('A13 keeps old pending alerts after viewing, uses training ordinal and shifted date, removes inactive plans and bonds', async () => {
  const { ask, db, dayId, planId, alerts, api, coach } = await setup();
  await db.updateTable('plan_days').set({ day_of_week: 5 }).execute();
  await db
    .insertInto('plan_days')
    .values([
      { plan_id: planId, week_number: 1, day_of_week: 1, is_rest: true, is_placeholder: false },
      { plan_id: planId, week_number: 1, day_of_week: 2, is_placeholder: true, is_rest: false },
      { plan_id: planId, week_number: 1, day_of_week: 3, is_rest: false, is_placeholder: false },
    ])
    .execute();
  await db
    .insertInto('plan_day_shifts')
    .values({
      plan_day_id: dayId,
      student_id: ids.trainee,
      batch_id: randomUUID(),
      shifted_to_date: '2026-05-06',
    })
    .execute();
  const first = await ask().expect(201);
  const old = new Date(Date.now() - 31 * 86400000);
  await db.updateTable('plan_day_skips').set({ requested_at: old }).execute();
  await api
    .post('/coach/students/' + ids.trainee + '/plan-viewed')
    .set(coach)
    .expect(204);
  expect((await alerts()).body.skip_requests).toEqual([
    {
      request_id: first.body.skip.id,
      message_id: expect.any(String),
      student_id: ids.trainee,
      plan_id: planId,
      plan_day_id: dayId,
      week_number: 1,
      day_number: 2,
      date: '2026-05-06',
      reason: '出差',
      requested_at: old.toISOString(),
      first_exercise_id: ids.exercise,
      exercise_count: 1,
    },
  ]);
  await db.updateTable('plans').set({ status: 'completed' }).execute();
  expect((await alerts()).body.skip_requests).toEqual([]);
  await db.updateTable('plans').set({ status: 'published' }).execute();
  await db.updateTable('bind_requests').set({ status: 'ended' }).execute();
  expect((await alerts()).body.skip_requests).toEqual([]);
});

for (const status of ['pending', 'approved'] as const) {
  it.each(['planned', 'extra', 'warmup', 'added', 'complete'])(
    'A9 clears ' + status + ' on %s without extra chat and blocks new requests',
    async (kind) => {
      const { ask, decide, detail, dayId, planExerciseId, api, student, chat } = await setup();
      const first = await ask().expect(201);
      if (status === 'approved') await decide(first.body.skip.id).expect(200);
      if (kind === 'complete')
        await api
          .post('/plans/days/' + dayId + '/complete')
          .set(student)
          .send({})
          .expect(200);
      else
        await api
          .post('/sets/log')
          .set(student)
          .send({
            ...(kind === 'added'
              ? { exercise_id: ids.exercise, plan_day_id: dayId }
              : { plan_exercise_id: planExerciseId }),
            set_index: kind === 'extra' || kind === 'warmup' ? 1 : 0,
            logged_date: '2026-05-01',
            weight_kg: '60.00',
            reps: 5,
            completed: true,
            ...(kind === 'warmup' && { is_warmup: true }),
          })
          .expect(201);
      expect((await detail()).body.days[0].skip).toBeNull();
      await ask().expect(409, { error: kind === 'complete' ? 'DAY_COMPLETED' : 'DAY_HAS_RECORDS' });
      expect(await chat()).toHaveLength(status === 'approved' ? 2 : 1);
    },
  );
}

it('A10 preserves identical saves, dates, notes and approved prescriptions, deletes pending on change and cascades on day deletion', async () => {
  const { ask, decide, db, detail, dayId, planExerciseId, api, coach } = await setup();
  const { id } = await db.selectFrom('plan_sets').select('id').executeTakeFirstOrThrow();
  const edit = (patch: object) =>
    api
      .patch('/plans/sets/' + id)
      .set(coach)
      .send(patch)
      .expect(200);
  const state = async () => (await detail().expect(200)).body.days[0].skip as unknown;
  const first = await ask().expect(201);
  await edit({ target_reps: 5 });
  await edit({ coach_note: 'notes' });
  await api
    .patch('/plans/exercises/' + planExerciseId)
    .set(coach)
    .send({ notes: 'notes' })
    .expect(200);
  await api
    .patch('/plans/days/' + dayId)
    .set(coach)
    .send({ day_of_week: 2 })
    .expect(200);
  expect(await state()).toEqual(first.body.skip);
  await edit({ target_reps: 6 });
  expect(await state()).toBeNull();
  const next = await ask().expect(201);
  const approved = await decide(next.body.skip.id).expect(200);
  await edit({ target_reps: 7 });
  expect(await state()).toEqual(approved.body.skip);
  await api
    .delete('/plans/days/' + dayId)
    .set(coach)
    .expect(204);
  expect(await db.selectFrom('plan_day_skips').selectAll().execute()).toEqual([]);
});

it('A10 same-slot batch resave keeps the request across new physical ids until prescription changes', async () => {
  const { ask, dayId, planId, api, coach } = await setup();
  const first = await ask().expect(201);
  const save = (id: string, target_reps: number) =>
    api
      .post('/plans/' + planId + '/days/batch')
      .set(coach)
      .send({
        delete_day_ids: [id],
        upsert_days: [
          {
            week_number: 1,
            day_of_week: 1,
            sort_order: 0,
            exercises: [
              {
                exercise_id: ids.exercise,
                sort_order: 0,
                notes: 'new note',
                sets: [
                  {
                    set_number: 1,
                    target_reps,
                    intensity_mode: 'weight',
                    target_value: '100',
                    set_type: 'working',
                  },
                ],
              },
            ],
          },
        ],
      })
      .expect(200);
  const same = await save(dayId, 5);
  expect(same.body.days[0].skip).toEqual(first.body.skip);
  expect((await save(same.body.days[0].id, 6)).body.days[0].skip).toBeNull();
});

it('A11 hands off the last skipped day and recomputes on restore', async () => {
  const { ask, decide, remove, ctx, api, student, db, planId } = await setup();
  const next = await createPublishedPlan(ctx);
  await db
    .updateTable('plans')
    .set({ start_date: '2026-06-01', end_date: '2026-06-28' })
    .where('id', '=', next.planId)
    .execute();
  const read = () =>
    api
      .get('/students/' + ids.trainee + '/plan-handoff')
      .set(student)
      .expect(200);
  const first = await ask().expect(201);
  expect((await read()).body.current_plan_id).toBe(planId);
  await decide(first.body.skip.id).expect(200);
  expect((await read()).body).toMatchObject({
    current_plan_id: next.planId,
    plans: [
      { handoff_status: 'past', total_training_days: 0, completed_training_days: 0 },
      { handoff_status: 'current' },
    ],
  });
  await remove().expect(204);
  expect((await read()).body.current_plan_id).toBe(planId);
});

it('A12 excludes only approvals from planned totals, roster and behind', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const today = new Date('2026-05-01T19:59:00Z');
  vi.setSystemTime(today);
  const { ask, decide, alerts, api, coach } = await setup();
  const first = await ask().expect(201);
  for (const skipped of [false, true]) {
    vi.setSystemTime(today);
    if (skipped) await decide(first.body.skip.id).expect(200);
    const roster = await api.get('/coach/students').set(coach).expect(200);
    expect(roster.body.students[0].today.state).toBe(skipped ? 'rest' : 'scheduled');
    const stats = await api
      .get('/coach/students/' + ids.trainee + '/exercise-stats')
      .set(coach)
      .expect(200);
    expect(stats.body.recent_4w.total_planned_days).toBe(skipped ? 0 : 1);
    vi.setSystemTime(new Date('2026-05-01T20:00:00Z'));
    expect((await alerts()).body.training).toMatchObject(
      skipped ? [] : [{ items: [{ type: 'behind' }] }],
    );
  }
});

it.each([false, true])('A12 missed_training after three days, approved=%s', async (approved) => {
  const { ask, decide, db, planId } = await setup();
  await db
    .insertInto('plan_days')
    .values([2, 3].map((day_of_week) => ({ plan_id: planId, week_number: 1, day_of_week })))
    .execute();
  const first = await ask().expect(201);
  if (approved) await decide(first.body.skip.id).expect(200);
  await runDailySettlement(
    db,
    '2026-05-03',
    new Date('2026-05-03T20:05:00Z'),
    pino({ level: 'silent' }),
  );
  expect(
    await db
      .selectFrom('student_signals')
      .select('id')
      .where('signal_type', '=', 'missed_training')
      .execute(),
  ).toHaveLength(approved ? 0 : 1);
});

it('A2 uses each sender locale and enqueues chat pushes once per action', async () => {
  const { ask, decide, db, chat } = await setup(true, true);
  const first = await ask().set('X-MeetPR-Locale', 'zh-Hant').expect(201);
  await ask().expect(200);
  await decide(first.body.skip.id, 'decline').set('X-MeetPR-Locale', 'en').expect(200);
  await decide(first.body.skip.id, 'decline').expect(200);
  expect(await chat()).toMatchObject([
    { body: 'Please make up W1 D1 (Fri 5/1) instead of skipping it' },
    { body: '申請跳過 W1 D1（週五 5/1）\n出差' },
  ]);
  const pushes = await db
    .selectFrom('notification_outbox')
    .select('recipient_id')
    .where('event_type', '=', 'chat_message')
    .execute();
  expect(pushes.map((row) => row.recipient_id).sort()).toEqual([ids.coach, ids.trainee]);
});

it('A6 forbids foreign coaches, inactive plans and ended bonds without a message', async () => {
  const { ask, decide, ctx, db, chat } = await setup();
  const {
    body: { skip },
  } = await ask().expect(201);
  await decide(skip.id, 'approve', auth(ctx.otherCoachToken)).expect(403, {
    error: 'AUTHORIZATION_FORBIDDEN',
  });
  await db.updateTable('plans').set({ status: 'paused' }).execute();
  await decide(skip.id).expect(409, { error: 'PLAN_NOT_ACTIVE' });
  await db.updateTable('plans').set({ status: 'published' }).execute();
  await db.updateTable('bind_requests').set({ status: 'ended' }).execute();
  await decide(skip.id).expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
  expect(await chat()).toHaveLength(1);
});

it('A5 uses the latest student move over the coach shift without moving the cursor', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(new Date('2026-05-04T12:00:00Z'));
  const { db, planId, ask, alerts } = await setup();
  const day = await db
    .insertInto('plan_days')
    .values({ plan_id: planId, week_number: 1, day_of_week: 2 })
    .returning('id')
    .executeTakeFirstOrThrow();
  for (const [kind, date] of [
    ['shift', '2026-05-06'],
    ['student_week', '2026-05-04'],
  ] as const) {
    const batch_id = randomUUID();
    await db
      .insertInto('plan_shift_batches')
      .values({
        id: batch_id,
        plan_id: planId,
        kind,
        anchor_date: date,
        offset_days: 1,
        actor_role: kind === 'shift' ? 'coach' : 'coached_student',
        actor_id: kind === 'shift' ? ids.coach : ids.trainee,
      })
      .execute();
    await db
      .insertInto('plan_day_shifts')
      .values({ plan_day_id: day.id, batch_id, shifted_to_date: date, student_id: ids.trainee })
      .execute();
    if (kind === 'shift') await ask(day.id).expect(409, { error: 'DAY_NOT_SKIPPABLE' });
  }
  await ask(day.id).expect(201);
  expect((await alerts()).body.skip_requests).toMatchObject([
    { date: '2026-05-04', day_number: 2, first_exercise_id: null, exercise_count: 0 },
  ]);
});

it('A10 exercise edits invalidate only the affected pending day', async () => {
  const { db, planId, planExerciseId, api, coach, ask, detail } = await setup();
  const second = await db
    .insertInto('plan_days')
    .values({ plan_id: planId, week_number: 1, day_of_week: 2 })
    .returning('id')
    .executeTakeFirstOrThrow();
  await ask().expect(201);
  const other = await ask(second.id).expect(201);
  await api
    .patch('/plans/exercises/' + planExerciseId)
    .set(coach)
    .send({ target: 'squat' })
    .expect(200);
  expect((await detail()).body.days).toMatchObject([{ skip: null }, { skip: other.body.skip }]);
});

it('A12 approved days neither break the streak nor create a session', async () => {
  const { db, ask, decide, api, student } = await setup();
  const at = new Date('2026-04-30T12:00:00Z');
  await db
    .insertInto('training_sessions')
    .values({
      student_id: ids.trainee,
      session_date: '2026-04-30',
      status: 'in_progress',
      started_at: at,
      last_set_at: at,
    })
    .execute();
  const streak = () => api.get('/students/me/streak?as_of=2026-05-02').set(student).expect(200);
  const pending = await ask().expect(201);
  expect((await streak()).body.streak.current).toBe(0);
  await decide(pending.body.skip.id).expect(200);
  expect((await streak()).body.streak).toMatchObject({
    current: 1,
    last_session_date: '2026-04-30',
  });
});

it('A9 clears declined requests on automatic completion by a legacy writer', async () => {
  const { ask, decide, db, planExerciseId, student, detail } = await setup();
  const pending = await ask().expect(201);
  await decide(pending.body.skip.id, 'decline').expect(200);
  const legacy = supertestApp(
    createApp({
      db,
      config: { ...config, DAY_COMPLETION_V2_ENABLED: true },
      logger: pino({ level: 'silent' }),
    }),
  );
  await legacy
    .post('/sets/log')
    .set(student)
    .send({
      plan_exercise_id: planExerciseId,
      set_index: 0,
      weight_kg: '60',
      reps: 5,
      completed: true,
    })
    .expect(201);
  expect((await detail()).body.days[0]).toMatchObject({ skip: null, completion_source: 'auto' });
});

it.each(['request', 'withdraw', 'restore', 'decision', 'alerts'])(
  'R1 rejects a noncanonical accepted coach for %s',
  async (action) => {
    const { db, ask, decide, remove, alerts } = await setup();
    let id = '';
    if (action !== 'request') {
      id = String((await ask().expect(201)).body.skip.id);
      if (action === 'restore') await decide(id).expect(200);
    }
    await db
      .updateTable('bind_requests')
      .set({ responded_at: new Date('2026-04-01') })
      .where('coach_id', '=', ids.coach)
      .execute();
    await db
      .updateTable('bind_requests')
      .set({ status: 'accepted', responded_at: new Date('2026-04-02') })
      .where('coach_id', '=', ids.otherCoach)
      .execute();
    if (action === 'alerts') expect((await alerts()).body.skip_requests).toEqual([]);
    else if (action === 'decision')
      await decide(id).expect(403, { error: 'AUTHORIZATION_FORBIDDEN' });
    else
      await (action === 'request' ? ask() : remove()).expect(403, { error: 'CHAT_BIND_REQUIRED' });
    expect(await db.selectFrom('messages').select('id').execute()).toHaveLength(
      action === 'request' ? 0 : action === 'restore' ? 2 : 1,
    );
  },
);

it.each(['completion', 'log'])('R2 commits cleanup before 409 after a legacy %s', async (kind) => {
  const { ask, decide, dayId, planExerciseId, db, off } = await setup();
  const pending = await ask().expect(201);
  if (kind === 'completion')
    await db
      .insertInto('plan_day_completions')
      .values({ student_id: ids.trainee, plan_day_id: dayId, source: 'manual' })
      .execute();
  else
    await db
      .insertInto('set_logs')
      .values({
        student_id: ids.trainee,
        plan_exercise_id: planExerciseId,
        exercise_id: ids.exercise,
        weight_kg: '60',
        reps: 5,
        completed: true,
        set_index: 0,
        logged_date: '2026-05-01',
      })
      .execute();
  await decide(
    pending.body.skip.id,
    kind === 'completion' ? 'approve' : 'decline',
    undefined,
    off,
  ).expect(409, { error: 'SKIP_REQUEST_CHANGED' });
  expect(await db.selectFrom('plan_day_skips').select('id').execute()).toEqual([]);
  expect(await db.selectFrom('messages').select('id').execute()).toHaveLength(1);
});

it.each(['detail', 'handoff'])(
  'R2 counts a legacy completion over an approval in %s',
  async (view) => {
    const { ask, decide, dayId, db, detail, api, student } = await setup();
    const pending = await ask().expect(201);
    await decide(pending.body.skip.id).expect(200);
    await db
      .insertInto('plan_day_completions')
      .values({ student_id: ids.trainee, plan_day_id: dayId, source: 'manual' })
      .execute();
    if (view === 'detail') expect((await detail().expect(200)).body.days[0].skip).toBeNull();
    else
      expect(
        (
          await api
            .get('/students/' + ids.trainee + '/plan-handoff')
            .set(student)
            .expect(200)
        ).body.plans[0],
      ).toMatchObject({ total_training_days: 1, completed_training_days: 1 });
  },
);

function batchExercise(target_reps = 5) {
  return {
    exercise_id: ids.exercise,
    sort_order: 0,
    sets: [
      {
        set_number: 1,
        target_reps,
        intensity_mode: 'weight',
        target_value: '100',
        set_type: 'working',
      },
    ],
  };
}
function batchSession(sort_order = 0, reps = 5, reset_date = false) {
  return {
    week_number: 1,
    day_of_week: 1,
    sort_order,
    reset_date,
    exercises: [batchExercise(reps)],
  };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
function resave(
  { api, coach, planId, dayId }: Fixture,
  upsert_days: unknown[],
  delete_day_ids = [dayId],
) {
  return api
    .post('/plans/' + planId + '/days/batch')
    .set(coach)
    .send({ upsert_days, delete_day_ids })
    .expect(200);
}

it.each([
  ['approved', true, 6, false],
  ['pending', true, 6, false],
  ['approved', true, 5, true],
  ['pending', true, 5, true],
  ['approved', false, 6, true],
] as const)(
  'R3 %s with reset_date=%s and %i reps retains request=%s',
  async (state, reset, reps, keep) => {
    const ctx = await setup();
    const pending = await ctx.ask().expect(201);
    const before =
      state === 'approved' ? await ctx.decide(pending.body.skip.id).expect(200) : pending;
    const result = await resave(ctx, [batchSession(0, reps, reset)]);
    expect(result.body.days[0].skip).toEqual(keep ? before.body.skip : null);
  },
);

it.each([0, 2])(
  'R3 multiple sessions require exact sort_order, replacement order %i',
  async (order) => {
    const ctx = await setup();
    const second = await ctx.db
      .insertInto('plan_days')
      .values({ plan_id: ctx.planId, week_number: 1, day_of_week: 1, sort_order: 1 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const pending = await ctx.ask().expect(201);
    const result = await resave(
      ctx,
      [batchSession(1, 7), batchSession(order)],
      [ctx.dayId, second.id],
    );
    expect(result.body.days.map((d: { skip: unknown }) => d.skip).filter(Boolean)).toEqual(
      order === 0 ? [pending.body.skip] : [],
    );
  },
);

async function missedSetup(fourth: boolean) {
  const ctx = await setup();
  const { db, planId, ask, decide, api, coach } = ctx;
  await db.updateTable('plan_days').set({ day_of_week: 2 }).execute();
  await db
    .insertInto('plan_days')
    .values(
      (fourth ? [1, 3, 4] : [1, 3]).map((day_of_week) => ({
        plan_id: planId,
        week_number: 1,
        day_of_week,
      })),
    )
    .execute();
  const pending = await ask().expect(201);
  const approve = () => decide(pending.body.skip.id).expect(200);
  const settle = async (day: number) => {
    const date = '2026-05-0' + String(day);
    expect(
      await runDailySettlement(db, date, new Date(date + 'T20:05:00Z'), pino({ level: 'silent' })),
    ).toEqual([]);
  };
  const read = async () =>
    (await api.get('/coach/signals').set(coach).expect(200)).body.signals as {
      id: string;
      payload: unknown;
      reason: string;
    }[];
  return { ...ctx, settle, approve, read };
}
it('R4 closes an open signal below threshold on a rest day after approval', async () => {
  const { settle, read, approve, db } = await missedSetup(false);
  await settle(3);
  expect(await read()).toHaveLength(1);
  await approve();
  await settle(4);
  expect(await read()).toEqual([]);
  expect(
    await db.selectFrom('student_signals').select(['status', 'resolved_at']).executeTakeFirst(),
  ).toMatchObject({ status: 'auto_resolved', resolved_at: new Date('2026-05-04T20:05:00Z') });
});
it('R4 replaces missed dates even at the same count and preserves the signal id', async () => {
  const { settle, read, approve } = await missedSetup(true);
  await settle(3);
  const id = (await read())[0]?.id;
  await approve();
  await settle(4);
  expect(await read()).toMatchObject([
    {
      id,
      payload: { consecutive_count: 3, missed_dates: ['2026-05-01', '2026-05-03', '2026-05-04'] },
      reason: '连续 3 个训练日未打卡（5-1 / 5-3 / 5-4）',
    },
  ]);
  await settle(3);
  expect((await read())[0]?.id).toEqual(id);
});
it('R4 restores a previously excluded date on a rest day without reopening or exposing bookkeeping', async () => {
  const { settle, read, approve, remove, planId } = await missedSetup(true);
  await approve();
  await settle(4);
  const [signal] = await read();
  expect(signal?.payload).toEqual({
    plan_id: planId,
    absence_epoch: 'never',
    streak_start_date: '2026-05-01',
    consecutive_count: 3,
    missed_dates: ['2026-05-01', '2026-05-03', '2026-05-04'],
  });
  await remove().expect(204);
  await settle(5);
  expect(await read()).toMatchObject([
    {
      id: signal?.id,
      payload: {
        consecutive_count: 4,
        missed_dates: ['2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04'],
      },
    },
  ]);
});
it('R4 leaves other calendar edits alone on rest days without skips', async () => {
  const { db, settle, read, dayId } = await missedSetup(false);
  await settle(3);
  const original = await read();
  await db.deleteFrom('plan_days').where('id', '=', dayId).execute();
  await settle(4);
  expect(await read()).toEqual(original);
});

it('R5 preserves tied exercise prescriptions across reversed UUID order, but still detects a changed set', async () => {
  const ctx = await setup();
  // Ensure the database sorts the replacement UUIDs in insertion order.
  await sql
    .raw(
      `CREATE SEQUENCE exercise_ids;
 ALTER TABLE plan_exercises ALTER COLUMN id SET DEFAULT
 ('00000000-0000-4000-8000-00000000000'||nextval('exercise_ids')::text)::uuid`,
    )
    .execute(ctx.db);
  const session = (a: number, b: number) => ({
    ...batchSession(),
    exercises: [batchExercise(a), batchExercise(b)],
  });
  const initial = await resave(ctx, [session(5, 6)]);
  const id = String(initial.body.days[0].id);
  const pending = await ctx.ask(id).expect(201);
  const same = await resave(ctx, [session(6, 5)], [id]);
  expect(same.body.days[0].skip).toEqual(pending.body.skip);
  const changed = await resave(ctx, [session(5, 5)], [String(same.body.days[0].id)]);
  expect(changed.body.days[0].skip).toBeNull();
});

it('R5 keeps a bodyweight request after a legacy RPE 10 + 自重 save', async () => {
  const ctx = await setup();
  await sql
    .raw(
      'ALTER TABLE plan_sets ALTER COLUMN intensity_mode DROP NOT NULL; ALTER TABLE plan_sets ALTER COLUMN target_value DROP NOT NULL',
    )
    .execute(ctx.db);
  await ctx.db
    .updateTable('plan_sets')
    .set({ load_mode: 'bodyweight', intensity_mode: null, target_value: null })
    .execute();
  const pending = await ctx.ask().expect(201);
  const exercise = batchExercise();
  const saved = await resave(ctx, [
    {
      ...batchSession(),
      exercises: [
        {
          ...exercise,
          sets: [
            { ...exercise.sets[0], intensity_mode: 'rpe', target_value: '10', coach_note: '自重' },
          ],
        },
      ],
    },
  ]);
  expect(
    (await ctx.db.selectFrom('plan_sets').select('load_mode').executeTakeFirst())?.load_mode,
  ).toBe('bodyweight');
  expect(saved.body.days[0].skip).toEqual(pending.body.skip);
});

it.each(['approved', 'declined', 'pending'])(
  'R6 clears %s when switching to rest, including after switching back',
  async (status) => {
    const { ask, decide, api, planId, coach, dayId, db, detail } = await setup();
    const pending = await ask().expect(201);
    if (status !== 'pending')
      await decide(pending.body.skip.id, status === 'approved' ? 'approve' : 'decline').expect(200);
    const change = (is_rest: boolean) =>
      api
        .post('/plans/' + planId + '/days/batch')
        .set(coach)
        .send({ day_types: [{ day_id: dayId, is_rest }] })
        .expect(200);
    await change(true);
    expect(await db.selectFrom('plan_day_skips').select('id').execute()).toEqual([]);
    await change(false);
    expect((await detail()).body.days[0].skip).toBeNull();
  },
);
it('R6 clears a historical approval when publishing an empty day as a placeholder', async () => {
  const { ask, decide, api, planId, coach, dayId, db } = await setup();
  const pending = await ask().expect(201);
  await decide(pending.body.skip.id).expect(200);
  await api
    .post('/plans/' + planId + '/days/batch')
    .set(coach)
    .send({ upsert_days: [{ ...batchSession(), day_of_week: 2 }] })
    .expect(200);
  await db.updateTable('plans').set({ status: 'draft' }).execute();
  await db.deleteFrom('plan_exercises').where('plan_day_id', '=', dayId).execute();
  await api
    .post('/plans/' + planId + '/publish?allow_empty_training_days=true')
    .set(coach)
    .expect(200);
  expect(
    await db
      .selectFrom('plan_days')
      .select('is_placeholder')
      .where('id', '=', dayId)
      .executeTakeFirst(),
  ).toEqual({ is_placeholder: true });
  expect(await db.selectFrom('plan_day_skips').select('id').execute()).toEqual([]);
});

it('R3 counts sessions reactivated from rest when rejecting a loose weekday match', async () => {
  const ctx = await setup();
  const { api, planId, coach, db, dayId } = ctx;
  const batch = () => api.post('/plans/' + planId + '/days/batch').set(coach);
  await batch()
    .send({ upsert_days: [{ ...batchSession(1, 7), is_rest: true }] })
    .expect(200);
  const rest = await db
    .selectFrom('plan_days')
    .select('id')
    .where('is_rest', '=', true)
    .executeTakeFirstOrThrow();
  await ctx.ask().expect(201);
  await batch()
    .send({
      day_types: [{ day_id: rest.id, is_rest: false }],
      delete_day_ids: [dayId],
      upsert_days: [batchSession(2)],
    })
    .expect(200);
  expect(await db.selectFrom('plan_day_skips').select('id').execute()).toEqual([]);
});
