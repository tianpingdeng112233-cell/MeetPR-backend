import type { PlanDayResponse } from '../../src/routes/plans/serialization';
import { expect, it } from 'vitest';
import { request } from '../helpers/inMemoryRequest';
import { auth, createPublishedPlan, ids, makeContext } from '../helpers/studentActions';

it.each([true, false])(
  'first day-linked adhoc log silently finishes earlier started plans, gate %s',
  async (enabled) => {
    const ctx = await makeContext(undefined, {
      config: { DAY_COMPLETION_V2_ENABLED: enabled, PUSH_ENABLED: true },
    });
    const earlier = await createPublishedPlan(ctx),
      later = await createPublishedPlan(ctx);
    await ctx.db
      .updateTable('plans')
      .set({ start_date: '2026-06-01', end_date: '2026-06-28' })
      .where('id', '=', later.planId)
      .execute();
    const untouched = await ctx.db
      .insertInto('plan_days')
      .values({ plan_id: earlier.planId, week_number: 1, day_of_week: 2 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const app = request(ctx.app),
      headers = auth(ctx.traineeToken);
    const submit = (body: object) =>
      app
        .post('/sets/log')
        .set(headers)
        .send({ weight_kg: null, reps: 3, set_index: 0, completed: true, ...body });
    const linked = { exercise_id: ids.exercise, logged_date: '2026-06-01' };
    expect((await submit({ ...linked, plan_day_id: earlier.dayId })).status).toBe(201);
    const at = new Date('2026-06-01T19:59:59Z');
    await ctx.db
      .updateTable('set_logs')
      .set({ logged_at: at })
      .where('plan_day_id', '=', earlier.dayId)
      .execute();
    const detail = async (id: string) =>
      (await app.get('/plans/' + id).set(headers)).body.days as PlanDayResponse[];
    expect(
      (await submit({ ...linked, logged_date: '2026-06-02', plan_day_id: later.dayId })).status,
    ).toBe(201);
    const days = await detail(earlier.planId);
    expect(days[0]).toMatchObject({
      completion_source: enabled ? 'silent' : null,
      actual_completion_date: enabled ? '2026-06-01' : null,
      completed_at: enabled ? at.toISOString() : null,
    });
    const plannedSet = days[0]?.exercises[0]?.sets[0];
    if (enabled) {
      expect(plannedSet).toHaveProperty('filled_by', 'silent');
    } else {
      expect(plannedSet).not.toHaveProperty('filled_by');
    }
    expect(days.find((d: { id: string }) => d.id === untouched.id)?.completed_at).toBeNull();
    const events = await app
      .get('/coach/students/' + ids.trainee + '/events?from=2026-06-01&to=2026-06-02')
      .set(auth(ctx.coachToken));
    expect(events.status).toBe(200);
    expect(events.body.events).toEqual([]);
    expect(await ctx.db.selectFrom('notification_outbox').selectAll().execute()).toHaveLength(0);
    // A later edit is not another first set, even after a real set starts a previously empty earlier day.
    expect((await submit({ ...linked, plan_day_id: untouched.id, set_index: 1 })).status).toBe(201);
    expect(
      (await submit({ plan_exercise_id: later.planExerciseId, failed: true, completed: false }))
        .status,
    ).toBe(201);
    expect((await detail(later.planId))[0]?.completion_source).toBe(enabled ? 'auto' : null);
    expect((await detail(earlier.planId))[1]?.completed_at).toBeNull();
    if (enabled) {
      const path = '/plans/days/' + later.dayId + '/complete';
      expect((await app.post(path).set(headers)).body.source).toBe('auto');
      expect((await app.delete(path).set(headers)).status).toBe(204);
      expect((await submit({ plan_exercise_id: later.planExerciseId })).status).toBe(201);
      expect((await detail(later.planId))[0]?.completion_source).toBe('auto');
    }
    await ctx.db.destroy();
  },
);

it.each([true, false])(
  'delivers the same session event once for automatic and manual completion (gate %s)',
  async (enabled) => {
    const ctx = await makeContext(undefined, {
      config: { DAY_COMPLETION_V2_ENABLED: enabled, PUSH_ENABLED: true },
    });
    const plan = await createPublishedPlan(ctx),
      app = request(ctx.app),
      headers = auth(ctx.traineeToken);
    const result = await app.post('/sets/log').set(headers).send({
      plan_exercise_id: plan.planExerciseId,
      set_index: 0,
      weight_kg: '20.00',
      reps: 2,
      completed: false,
      failed: true,
    });
    expect(result.status).toBe(201);
    for (const attempt of [1, 2]) {
      const complete = await app.post('/plans/days/' + plan.dayId + '/complete').set(headers);
      expect(complete.status, 'attempt ' + String(attempt)).toBe(200);
      expect(complete.body.source).toBe(enabled ? 'auto' : 'manual');
    }
    const events = await app
      .get('/coach/students/' + ids.trainee + '/events')
      .set(auth(ctx.coachToken));
    expect(events.body.events).toEqual([
      expect.objectContaining({
        event_type: 'session_completed',
        payload: expect.objectContaining({ plan_day_ids: [plan.dayId], sets_logged: 1 }),
      }),
    ]);
    expect(await ctx.db.selectFrom('notification_outbox').selectAll().execute()).toHaveLength(0);
    await ctx.db.destroy();
  },
);

it('on the first coached write finishes every earlier started day in the bond and skips another coach', async () => {
  const ctx = await makeContext(undefined, { config: { DAY_COMPLETION_V2_ENABLED: true } });
  const old = await createPublishedPlan(ctx),
    next = await createPublishedPlan(ctx),
    other = await createPublishedPlan(ctx, ids.otherCoach);
  const second = await ctx.db
    .insertInto('plan_days')
    .values({ plan_id: old.planId, week_number: 2, day_of_week: 1 })
    .returning('id')
    .executeTakeFirstOrThrow();
  await ctx.db
    .updateTable('plans')
    .set({ start_date: '2026-06-01', end_date: '2026-06-28' })
    .where('id', '=', next.planId)
    .execute();
  for (const [index, dayId] of [old.dayId, second.id, other.dayId].entries()) {
    await ctx.db
      .insertInto('set_logs')
      .values({
        student_id: ids.trainee,
        plan_day_id: dayId,
        exercise_id: ids.exercise,
        adhoc: true,
        set_index: index,
        weight_kg: null,
        reps: 4,
        logged_date: '2026-05-01',
      })
      .execute();
  }
  const app = request(ctx.app),
    headers = auth(ctx.traineeToken);
  const saved = await app.post('/sets/log').set(headers).send({
    plan_exercise_id: next.planExerciseId,
    set_index: 0,
    completed: true,
    reps: 5,
    weight_kg: '100',
  });
  expect(saved.status).toBe(201);
  const older = await app.get('/plans/' + old.planId).set(headers),
    unrelated = await app.get('/plans/' + other.planId).set(headers);
  expect(older.body.days.map((d: PlanDayResponse) => d.completion_source)).toEqual([
    'silent',
    'silent',
  ]);
  expect(unrelated.body.days[0].completion_source).toBeNull();
  await ctx.db.destroy();
});

it.each([
  { trigger: 'planned', enabled: true },
  { trigger: 'added', enabled: true },
  { trigger: 'planned', enabled: false },
])(
  'leaves open sets across plans on the first $trigger log only (V2 $enabled)',
  async ({ trigger, enabled }) => {
    const ctx = await makeContext(undefined, {
      config: { DAY_COMPLETION_V2_ENABLED: enabled, SILENT_COMPLETION_LEAVES_OPEN: true },
    });
    const earlier = await createPublishedPlan(ctx);
    const later = await createPublishedPlan(ctx);
    await ctx.db
      .updateTable('plans')
      .set({ start_date: '2026-06-01', end_date: '2026-06-28' })
      .where('id', '=', later.planId)
      .execute();
    const untouched = await ctx.db
      .insertInto('plan_days')
      .values({ plan_id: earlier.planId, week_number: 1, day_of_week: 2 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const app = request(ctx.app);
    const headers = auth(ctx.traineeToken);
    const log = (body: object) =>
      app
        .post('/sets/log')
        .set(headers)
        .send({ weight_kg: null, reps: 3, set_index: 0, completed: true, ...body });
    const added = { exercise_id: ids.exercise, logged_date: '2026-06-01' };
    const first = await log({ ...added, plan_day_id: earlier.dayId });
    expect(first.status).toBe(201);
    // 03:59:59 in Shanghai still belongs to the previous training day.
    const at = new Date('2026-06-01T19:59:59Z');
    await ctx.db
      .updateTable('set_logs')
      .set({ logged_at: at })
      .where('id', '=', first.body.id)
      .execute();
    const planned = { plan_exercise_id: later.planExerciseId, logged_date: '2026-06-02' };
    const adhoc = { ...added, logged_date: '2026-06-02', plan_day_id: later.dayId };
    const [start, second] =
      trigger === 'planned' ? ([planned, adhoc] as const) : ([adhoc, planned] as const);
    expect((await log(start)).status).toBe(201);
    const days = async () => {
      const response = await app.get('/plans/' + earlier.planId).set(headers);
      expect(response.status).toBe(200);
      return response.body.days as PlanDayResponse[];
    };
    expect(await days()).toMatchObject([
      {
        id: earlier.dayId,
        completion_source: enabled ? 'silent' : null,
        completed_at: enabled ? at.toISOString() : null,
        actual_completion_date: enabled ? '2026-06-01' : null,
      },
      { id: untouched.id, completed_at: null },
    ]);
    const prescribedLogs = await ctx.db
      .selectFrom('set_logs')
      .select('id')
      .where('plan_exercise_id', '=', earlier.planExerciseId)
      .execute();
    expect(prescribedLogs).toEqual([]);

    expect((await log({ ...added, plan_day_id: untouched.id, set_index: 1 })).status).toBe(201);
    expect((await log(second)).status).toBe(201);
    expect((await days())[1]?.completed_at).toBeNull();
    const next = await app.get('/plans/' + later.planId).set(headers);
    expect(next.body.days[0].completion_source).toBe(enabled ? 'auto' : null);
    await ctx.db.destroy();
  },
);
