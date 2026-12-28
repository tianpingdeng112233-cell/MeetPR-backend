import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { runDailySettlement } from '../../src/jobs/activity-settlement';
import { normalizeDateOnly } from '../../src/utils/date';
import { request } from '../helpers/inMemoryRequest';
import {
  auth,
  config,
  createPublishedPlan,
  ids,
  makeContext,
  type TestContext,
} from '../helpers/studentActions';

let ctx: TestContext;
let adjustments: unknown[];
beforeEach(async () => {
  adjustments = [];
  const logger = pino({
    hooks: {
      logMethod(args) {
        if (args[1] === 'student_week_dates_adjusted') adjustments.push(args[0]);
      },
    },
  });
  ctx = await makeContext(logger, {
    config: { STUDENT_WEEK_DATES_ENABLED: true, COACH_PLAN_SHIFT_ENABLED: true },
  });
});
afterEach(async () => {
  vi.useRealTimers();
  await ctx.db.destroy();
});

async function planStarting(start_date: string, coach = ids.coach) {
  const plan = await createPublishedPlan(ctx, coach);
  await ctx.db.updateTable('plans').set({ start_date }).where('id', '=', plan.planId).execute();
  return plan;
}

async function addDay(plan_id: string, week_number: number, day_of_week: number) {
  const { id } = await ctx.db
    .insertInto('plan_days')
    .values({ plan_id, week_number, day_of_week })
    .returning('id')
    .executeTakeFirstOrThrow();
  return id;
}

function complete(plan_day_id: string) {
  return ctx.db
    .insertInto('plan_day_completions')
    .values({ plan_day_id, student_id: ids.trainee, source: 'manual' })
    .execute();
}

function detail(planId: string, token = ctx.traineeToken) {
  return request(ctx.app)
    .get('/plans/' + planId)
    .set(auth(token));
}

function move(day_id: string, from_date: string, to_date: string) {
  return { day_id, from_date, to_date };
}

function put(planId: string, days: ReturnType<typeof move>[], token = ctx.traineeToken) {
  return request(ctx.app).put(`/plans/${planId}/training-dates`).set(auth(token)).send({ days });
}

it('shows only the student a window ending before the next same-coach training day', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  await ctx.db
    .insertInto('plan_days')
    .values([
      { plan_id: planId, week_number: 2, day_of_week: 1, is_rest: true, is_placeholder: false },
      { plan_id: planId, week_number: 2, day_of_week: 2, is_rest: false, is_placeholder: true },
    ])
    .execute();
  await planStarting('2026-05-02', ids.otherCoach);
  const paused = await planStarting('2026-05-03');
  await ctx.db
    .updateTable('plans')
    .set({ status: 'paused' })
    .where('id', '=', paused.planId)
    .execute();
  const next = await planStarting('2026-05-04');
  await ctx.db
    .updateTable('plan_days')
    .set({ is_rest: true })
    .where('id', '=', next.dayId)
    .execute();
  const first = await addDay(next.planId, 1, 3);
  expect((await put(next.planId, [move(first, '2026-05-06', '2026-05-09')])).status).toBe(200);
  expect((await detail(planId)).body).toMatchObject({
    date_window: { from: '2026-05-01', to: '2026-05-08' },
    week_date_options: [{ week_number: 1, dates: ['2026-05-01'] }],
  });
  expect((await detail(planId, ctx.coachToken)).body).not.toHaveProperty('date_window');
  await complete(dayId);
  const done = await detail(planId);
  expect(done.body.week_date_options).toEqual([]);
  expect(done.body).not.toHaveProperty('date_window');
});

it('moves W2D3 and W3D1 together from Tuesday and Wednesday and returns the whole plan', async () => {
  const { planId, dayId } = await planStarting('2026-05-06');
  const d1 = await addDay(planId, 2, 1);
  const d2 = await addDay(planId, 2, 4);
  const tuesday = await addDay(planId, 2, 7);
  const wednesday = await addDay(planId, 3, 1);
  const days = [
    move(wednesday, '2026-05-20', '2026-05-21'),
    move(tuesday, '2026-05-19', '2026-05-20'),
  ];
  const saved = await put(planId, days);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body).toEqual({
    days: [
      { day_id: dayId, date: '2026-05-06', coach_date: null },
      { day_id: d1, date: '2026-05-13', coach_date: null },
      { day_id: d2, date: '2026-05-16', coach_date: null },
      { day_id: tuesday, date: '2026-05-20', coach_date: '2026-05-19' },
      { day_id: wednesday, date: '2026-05-21', coach_date: '2026-05-20' },
    ],
    date_window: { from: '2026-05-06', to: null },
    week_date_options: (await detail(planId)).body.week_date_options,
  });
  const batches = () => ctx.db.selectFrom('plan_shift_batches').selectAll().execute();
  const stored = await batches();
  expect(stored).toMatchObject([
    { kind: 'student_week', actor_role: 'coached_student', offset_days: 1 },
  ]);
  expect(stored.map((row) => normalizeDateOnly(row.anchor_date))).toEqual(['2026-05-20']);
  expect((await put(planId, days)).body).toEqual(saved.body);
  expect(await batches()).toEqual(stored);
  expect(adjustments).toEqual([
    { planId, studentId: ids.trainee, weekNumbers: [2, 3], dayCount: 2 },
  ]);
});

async function planWithLateCompletion() {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-27T08:00:00Z') });
  const { planId, dayId } = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plans')
    .set({ start_date: '2026-12-09', end_date: '2027-01-05' })
    .where('id', '=', planId)
    .execute();
  await ctx.db.updateTable('plan_days').set({ day_of_week: 5 }).where('id', '=', dayId).execute();
  expect((await put(planId, [move(dayId, '2026-12-13', '2026-12-27')])).status).toBe(200);
  const completed = await request(ctx.app)
    .post(`/plans/days/${dayId}/complete`)
    .set(auth(ctx.traineeToken));
  expect(completed.status).toBe(200);
  // Add W2 at its original date once W1 is complete so the two unfinished days never cross.
  const next = await addDay(planId, 2, 1);
  return { planId, dayId, next };
}

it('lets W2 move to a free date before the delayed W1 completion', async () => {
  const { planId, dayId, next } = await planWithLateCompletion();
  const view = await detail(planId);
  expect(view.status).toBe(200);
  expect.soft(view.body.date_window).toEqual({ from: '2026-12-09', to: null });

  const saved = await put(planId, [move(next, '2026-12-16', '2026-12-17')]);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.days).toEqual([
    { day_id: dayId, date: '2026-12-27', coach_date: '2026-12-13' },
    { day_id: next, date: '2026-12-17', coach_date: '2026-12-16' },
  ]);
});

it('still rejects the completed date, dates before start and moves past unfinished days', async () => {
  const { planId, next } = await planWithLateCompletion();
  await addDay(planId, 4, 1); // 2026-12-30
  for (const target of ['2026-12-27', '2026-12-08', '2026-12-31']) {
    expect(await put(planId, [move(next, '2026-12-16', target)]), target).toMatchObject({
      status: 409,
      body: { error: 'DATE_NOT_ALLOWED' },
    });
  }
});

it('enforces both window edges on changed dates without the legacy overlap checks', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  await complete(dayId);
  const last = await addDay(planId, 1, 4);
  const overlap = await planStarting('2026-05-03');
  await addDay(overlap.planId, 1, 5);
  await planStarting('2026-05-06', ids.otherCoach);
  const next = await planStarting('2026-05-07');
  await ctx.db
    .updateTable('plan_days')
    .set({ day_of_week: 2 })
    .where('id', '=', next.dayId)
    .execute();
  const window = { from: '2026-05-01', to: '2026-05-07' };
  expect((await detail(planId)).body.date_window).toEqual(window);
  for (const target of ['2026-04-30', '2026-05-08', '2026-06-01']) {
    expect(await put(planId, [move(last, '2026-05-04', target)])).toMatchObject({
      status: 409,
      body: { error: 'DATE_NOT_ALLOWED' },
    });
  }
  const saved = await put(planId, [move(last, '2026-05-04', '2026-05-07')]);
  expect(saved.status).toBe(200);
  expect(saved.body.date_window).toEqual(window);
  const earlier = await put(planId, [move(last, '2026-05-07', '2026-05-02')]);
  expect(earlier.status).toBe(200);
  expect(earlier.body.date_window).toEqual(window);
});

it.each([
  ['collision', '2026-05-04'],
  ['inversion', '2026-05-05'],
  ['out-of-window date', '2026-04-30'],
])('allows a move away from a pre-existing %s', async (_, earlierDate) => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const earlier = await addDay(planId, 1, 2);
  await addDay(planId, 1, 4);
  const last = await addDay(planId, 2, 1);
  // Simulate old rows that the student is not changing.
  await ctx.db
    .insertInto('plan_day_shifts')
    .values([
      {
        plan_day_id: dayId,
        student_id: ids.trainee,
        batch_id: ids.coach,
        shifted_to_date: '2026-05-06',
      },
      {
        plan_day_id: earlier,
        student_id: ids.trainee,
        batch_id: ids.coach,
        shifted_to_date: earlierDate,
      },
    ])
    .execute();
  await complete(dayId);
  const saved = await put(planId, [move(last, '2026-05-08', '2026-05-25')]);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.date_window).toEqual({ from: '2026-05-01', to: null });
});

it('checks both neighbours across weeks, including across a completed day', async () => {
  const { planId } = await planStarting('2026-05-06');
  const tuesday = await addDay(planId, 2, 7);
  const wednesday = await addDay(planId, 3, 1);
  const friday = await addDay(planId, 3, 3);
  for (const change of [
    move(tuesday, '2026-05-19', '2026-05-20'),
    move(tuesday, '2026-05-19', '2026-05-21'),
    move(wednesday, '2026-05-20', '2026-05-18'),
  ]) {
    expect((await put(planId, [change])).body.error).toBe('DATE_NOT_ALLOWED');
  }
  await complete(wednesday);
  expect((await put(planId, [move(wednesday, '2026-05-20', '2026-05-21')])).body.error).toBe(
    'DAY_COMPLETED',
  );
  for (const change of [
    move(tuesday, '2026-05-19', '2026-05-20'),
    move(tuesday, '2026-05-19', '2026-05-23'),
    move(friday, '2026-05-22', '2026-05-20'),
  ]) {
    expect((await put(planId, [change])).body.error).toBe('DATE_NOT_ALLOWED');
  }
  expect((await put(planId, [move(tuesday, '2026-05-19', '2026-05-21')])).status).toBe(200);
  expect((await put(planId, [move(tuesday, '2026-05-21', '2026-05-18')])).status).toBe(200);
});

it('keeps W3D3 when Sunday moves to Monday, and lets both versions replace the same move', async () => {
  const { planId } = await planStarting('2026-05-04');
  await addDay(planId, 3, 1);
  await addDay(planId, 3, 4);
  const sunday = await addDay(planId, 3, 7);
  const change = move(sunday, '2026-05-24', '2026-05-25');
  expect((await put(planId, [change])).status).toBe(200);
  expect((await detail(planId, ctx.coachToken)).body.days[3]).toMatchObject({
    id: sunday,
    week_number: 3,
    day_of_week: 7,
    coach_date: '2026-05-24',
    shifted_to_date: '2026-05-25',
  });
  const legacy = (from: string, to: string) =>
    request(ctx.app)
      .put(`/plans/${planId}/weeks/3/dates`)
      .set(auth(ctx.traineeToken))
      .send({ days: [move(sunday, from, to)] });
  expect((await legacy('2026-05-25', '2026-05-26')).body.error).toBe('DATE_NOT_ALLOWED');
  const older = await legacy('2026-05-25', '2026-05-23');
  expect(older.status).toBe(200);
  expect(older.body.days).toHaveLength(3);
  expect(older.body).not.toHaveProperty('date_window');
  expect((await put(planId, [change])).body.error).toBe('WEEK_DATES_CHANGED');
  expect((await put(planId, [move(sunday, '2026-05-23', '2026-05-25')])).status).toBe(200);
  const back = await put(planId, [move(sunday, '2026-05-25', '2026-05-24')]);
  expect(back.body.days[3]).toEqual({ day_id: sunday, date: '2026-05-24', coach_date: null });
  expect(await ctx.db.selectFrom('plan_day_shifts').selectAll().execute()).toEqual([]);
  expect(await ctx.db.selectFrom('plan_shift_batches').selectAll().execute()).toEqual([]);
});

it('allows an exact retry after completion without a window or a second write', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const change = move(dayId, '2026-05-01', '2026-05-11');
  expect((await put(planId, [change])).status).toBe(200);
  const rows = () => ctx.db.selectFrom('plan_day_shifts').selectAll().execute();
  const stored = await rows();
  await complete(dayId);
  const retry = await put(planId, [change]);
  expect(retry.status).toBe(200);
  expect(retry.body).toEqual({
    days: [{ day_id: dayId, date: '2026-05-11', coach_date: '2026-05-01' }],
    week_date_options: [],
  });
  expect(await rows()).toEqual(stored);
  expect(adjustments).toHaveLength(1);
});

it('hides the window and blocks writes when student week dates are disabled', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const change = move(dayId, '2026-05-01', '2026-05-11');
  const disabled = createApp({ db: ctx.db, config, logger: pino({ level: 'silent' }) });
  const blocked = await request(disabled)
    .put(`/plans/${planId}/training-dates`)
    .set(auth(ctx.traineeToken))
    .send({ days: [change] });
  expect(blocked).toMatchObject({ status: 409, body: { error: 'STUDENT_WEEK_DATES_DISABLED' } });
  const view = await request(disabled)
    .get('/plans/' + planId)
    .set(auth(ctx.traineeToken));
  expect(view.status).toBe(200);
  expect(view.body).not.toHaveProperty('date_window');
});

it('rejects malformed, unauthorized, stale and inactive writes without changing any dates', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const later = await addDay(planId, 2, 1);
  const foreign = await createPublishedPlan(ctx, ids.coach, ids.otherStudent);
  const day = move(dayId, '2026-05-01', '2026-05-02');
  for (const days of [
    [],
    [day, { ...day, day_id: dayId.toUpperCase() }],
    [{ ...day, to_date: '2026-02-30' }],
    [{ ...day, from_date: day.to_date }],
  ]) {
    expect((await put(planId, days)).status).toBe(400);
  }
  expect(await put(planId, [day], ctx.otherStudentToken)).toMatchObject({
    status: 403,
    body: { error: 'NOT_PLAN_STUDENT' },
  });
  for (const token of [ctx.coachToken, ctx.selfTrainStudentToken]) {
    expect((await put(planId, [day], token)).status).toBe(403);
  }
  expect(
    (await put(planId, [day, move(foreign.dayId, '2026-05-01', '2026-05-03')])).body.error,
  ).toBe('DATE_NOT_ALLOWED');
  expect((await put(planId, [day, move(later, '2026-05-07', '2026-05-09')])).body.error).toBe(
    'WEEK_DATES_CHANGED',
  );
  await ctx.db.updateTable('plans').set({ status: 'paused' }).where('id', '=', planId).execute();
  expect(await put(planId, [day])).toMatchObject({
    status: 409,
    body: { error: 'PLAN_NOT_ACTIVE' },
  });
  expect(await ctx.db.selectFrom('plan_shift_batches').selectAll().execute()).toEqual([]);
  expect(adjustments).toEqual([]);
});

it.each(['shift', 'undo', 'start', 'position'])(
  'preserves the cross-week move through a content edit and clears it on a coach %s',
  async (action) => {
    const { planId, dayId, planExerciseId } = await createPublishedPlan(ctx);
    const shift = () =>
      request(ctx.app)
        .post(`/plans/${planId}/shift`)
        .set(auth(ctx.coachToken))
        .send({ anchor_date: '2026-05-01', offset_days: 1 });
    const patch = (path: string, body: object) =>
      request(ctx.app)
        .patch('/plans/' + path)
        .set(auth(ctx.coachToken))
        .send(body);
    if (action === 'undo') expect((await shift()).status).toBe(201);
    const coachDate = action === 'undo' ? '2026-05-02' : '2026-05-01';
    expect((await put(planId, [move(dayId, coachDate, '2026-05-10')])).status).toBe(200);
    expect((await patch('exercises/' + planExerciseId, { notes: 'New note' })).status).toBe(200);
    expect((await detail(planId)).body.days[0]).toMatchObject({
      coach_date: coachDate,
      shifted_to_date: '2026-05-10',
    });
    if (action === 'undo') {
      const undo = await request(ctx.app)
        .delete(`/plans/${planId}/shift`)
        .set(auth(ctx.coachToken));
      expect(undo.status).toBe(204);
    } else if (action === 'shift') {
      expect((await shift()).status).toBe(201);
    } else if (action === 'start') {
      expect((await patch(planId, { start_date: '2026-05-03' })).status).toBe(200);
    } else {
      expect((await patch('days/' + dayId, { day_of_week: 3 })).status).toBe(200);
    }
    expect((await detail(planId)).body.days[0]).toMatchObject({
      coach_date: null,
      shifted_to_date: action === 'shift' ? '2026-05-02' : null,
    });
    expect(
      await ctx.db
        .selectFrom('plan_shift_batches')
        .select('id')
        .where('kind', '=', 'student_week')
        .execute(),
    ).toEqual([]);
  },
);

it('uses a cross-week move in coach alerts and the student training streak', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-08T08:00:00Z') });
  await sql
    .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
    .execute(ctx.db);
  const { planId, dayId } = await createPublishedPlan(ctx);
  await ctx.db.updateTable('plan_days').set({ day_of_week: 7 }).where('id', '=', dayId).execute();
  for (const session_date of ['2026-05-06', '2026-05-08']) {
    const time = new Date(session_date + 'T07:00:00Z');
    await ctx.db
      .insertInto('training_sessions')
      .values({
        student_id: ids.trainee,
        session_date,
        status: 'completed',
        started_at: time,
        last_set_at: time,
        completed_at: time,
      })
      .execute();
  }
  const alerts = () => request(ctx.app).get('/coach/overview-alerts').set(auth(ctx.coachToken));
  const streak = () =>
    request(ctx.app).get('/students/me/streak?as_of=2026-05-08').set(auth(ctx.traineeToken));
  expect((await alerts()).body.training[0].items).toMatchObject([
    { type: 'behind', recommended_date: '2026-05-07' },
  ]);
  expect((await streak()).body.streak.current).toBe(1);
  expect((await put(planId, [move(dayId, '2026-05-07', '2026-05-08')])).status).toBe(200);
  expect((await alerts()).body.training).toEqual([]);
  expect((await streak()).body.streak.current).toBe(2);
});

it('settles a missed W1 training day on its effective date in W2 only', async () => {
  const { planId } = await createPublishedPlan(ctx);
  await addDay(planId, 1, 2);
  const third = await addDay(planId, 1, 7);
  expect((await put(planId, [move(third, '2026-05-07', '2026-05-08')])).status).toBe(200);
  const signals = ctx.db
    .selectFrom('student_signals')
    .select('payload')
    .where('signal_type', '=', 'missed_training');
  expect(await runDailySettlement(ctx.db, '2026-05-07', new Date('2026-05-07T20:05:00Z'))).toEqual(
    [],
  );
  expect(await signals.execute()).toEqual([]);
  expect(await runDailySettlement(ctx.db, '2026-05-08', new Date('2026-05-08T20:05:00Z'))).toEqual(
    [],
  );
  const { payload } = await signals.executeTakeFirstOrThrow();
  expect(typeof payload === 'string' ? JSON.parse(payload) : payload).toMatchObject({
    plan_id: planId,
    missed_dates: ['2026-05-01', '2026-05-02', '2026-05-08'],
  });
});

it('allows moving back to the plan start even after completing the last representable date', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  expect((await put(planId, [move(dayId, '2026-05-01', '9999-12-31')])).status).toBe(200);
  await complete(dayId);
  const later = await addDay(planId, 2, 1);
  const saved = await put(planId, [move(later, '2026-05-08', '2026-05-01')]);
  expect(saved.status).toBe(200);
  expect((await detail(planId)).body.date_window).toEqual({ from: '2026-05-01', to: null });
});

describe('coach overlap after a student move', () => {
  const sunday = '2026-05-10';
  const monday = '2026-05-11';

  async function sundayPlan() {
    const plan = await planStarting('2026-05-04');
    await ctx.db
      .updateTable('plans')
      .set({ end_date: sunday, plan_weeks: 1 })
      .where('id', '=', plan.planId)
      .execute();
    await ctx.db
      .updateTable('plan_days')
      .set({ day_of_week: 7 })
      .where('id', '=', plan.dayId)
      .execute();
    return plan;
  }

  async function movedToMonday() {
    const plan = await sundayPlan();
    expect((await put(plan.planId, [move(plan.dayId, sunday, monday)])).status).toBe(200);
    return plan;
  }

  async function publishMonday() {
    const next = await planStarting(monday);
    await ctx.db
      .updateTable('plans')
      .set({ status: 'draft' })
      .where('id', '=', next.planId)
      .execute();
    return request(ctx.app).post(`/plans/${next.planId}/publish`).set(auth(ctx.coachToken));
  }

  it('publishes the next plan on Monday without clearing the Sunday move', async () => {
    const { planId } = await movedToMonday();
    const published = await publishMonday();
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    const previous = await detail(planId);
    expect(previous.body.date_window.to).toBe(sunday);
    expect(previous.body.days[0]).toMatchObject({
      coach_date: sunday,
      shifted_to_date: monday,
    });
  });

  it('lets the coach PATCH the next published start_date back to Monday', async () => {
    await movedToMonday();
    const next = await planStarting('2026-05-12');
    const changed = await request(ctx.app)
      .patch('/plans/' + next.planId)
      .set(auth(ctx.coachToken))
      .send({ start_date: monday });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.start_date.slice(0, 10)).toBe(monday);
  });

  it('allows a plan group starting on Monday', async () => {
    await sql.raw(readFileSync('db/migrations/0102-plan-groups.sql', 'utf8')).execute(ctx.db);
    await movedToMonday();
    const group = await request(ctx.app)
      .post('/plan-groups')
      .set(auth(ctx.coachToken))
      .send({
        trainee_id: ids.trainee,
        name: 'Spring',
        plans: [
          { name: 'First', plan_weeks: 1, start_date: monday },
          { name: 'Second', plan_weeks: 1, start_date: '2026-05-18' },
        ],
      });
    expect(group.status, JSON.stringify(group.body)).toBe(201);
    expect(group.body.plans[0].start_date.slice(0, 10)).toBe(monday);
  });

  it('ends the window on Sunday after publication and allows moving back from Monday', async () => {
    const { planId, dayId } = await movedToMonday();
    await planStarting(monday);
    expect((await detail(planId)).body.date_window.to).toBe(sunday);
    expect((await put(planId, [move(dayId, monday, '2026-05-12')])).body.error).toBe(
      'DATE_NOT_ALLOWED',
    );
    const back = await put(planId, [move(dayId, monday, sunday)]);
    expect(back.status).toBe(200);
    expect(back.body.date_window.to).toBe(sunday);
    expect(back.body.days).toEqual([{ day_id: dayId, date: sunday, coach_date: null }]);
  });

  it('still reserves a coach shift to Monday even if the student moves back to Sunday', async () => {
    const { planId, dayId } = await sundayPlan();
    const shifted = await request(ctx.app)
      .post(`/plans/${planId}/shift`)
      .set(auth(ctx.coachToken))
      .send({ anchor_date: sunday, offset_days: 1 });
    expect(shifted.status).toBe(201);
    expect((await put(planId, [move(dayId, monday, sunday)])).status).toBe(200);
    expect(await publishMonday()).toMatchObject({
      status: 409,
      body: { error: 'PLAN_DATES_OVERLAP', conflicts: [{ id: planId, end_date: monday }] },
    });
  });

  it('keeps the legacy student whole-plan shift checking effective sibling dates', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-10T08:00:00Z') });
    await movedToMonday();
    const next = await planStarting(sunday);
    const shifted = await request(ctx.app)
      .post(`/plans/${next.planId}/shift`)
      .set(auth(ctx.traineeToken));
    expect(shifted).toMatchObject({ status: 409, body: { error: 'PLAN_DATES_OVERLAP' } });
  });
});
