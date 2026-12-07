import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { expect, it } from 'vitest';
import { request } from '../helpers/inMemoryRequest';
import { auth, createPublishedPlan, ids, makeContext } from '../helpers/studentActions';

it.each([false, true])(
  'fills only unresolved slots and keeps edited sets on undo (gate %s)',
  async (enabled) => {
    const ctx = await makeContext(undefined, { config: { DAY_COMPLETION_V2_ENABLED: enabled } });
    const p = await createPublishedPlan(ctx);
    for (const n of [2, 3, 4]) {
      await ctx.db
        .insertInto('plan_sets')
        .values({
          plan_exercise_id: p.planExerciseId,
          set_number: n,
          target_reps: 3,
          intensity_mode: 'rpe',
          target_value: '8',
          set_type: 'working',
          rest_seconds: null,
        })
        .execute();
    }
    const app = request(ctx.app);
    const headers = auth(ctx.traineeToken);
    const slot = {
      plan_exercise_id: p.planExerciseId,
      set_index: 0,
      weight_kg: '130.00',
      reps: 5,
      rpe: '7.0',
    };
    const log = (index: number) =>
      app
        .post('/sets/log')
        .set(headers)
        .send({ ...slot, set_index: index, completed: false, failed: true });
    expect((await log(1)).status).toBe(201);
    expect(
      (
        await app
          .post('/sets/log')
          .set(headers)
          .send({ ...slot, set_index: 3, completed: false })
      ).status,
    ).toBe(201);
    const path = '/plans/days/' + p.dayId + '/complete';
    const fill = { fill: [slot, { ...slot, set_index: 1 }], fill_remaining: true };
    const invalid = await app
      .post(path)
      .set(headers)
      .send({ ...fill, fill: [slot, { ...slot, set_index: 10 }] });
    expect(invalid.status).toBe(400);
    const rejected = await app.get('/plans/' + p.planId).set(headers);
    expect(rejected.body.days[0]).toMatchObject({ completed_at: null });
    expect(rejected.body.days[0].exercises[0].sets[0]).not.toHaveProperty('filled_by');
    expect((await app.post(path).set(headers).send(fill)).status).toBe(200);
    const logs = async () =>
      (
        await app
          .get('/students/' + ids.trainee + '/sets?from=2020-01-01&to=2100-01-01')
          .set(headers)
          .set('x-meetpr-caps', 'set-weight-nullable')
      ).body.logs as unknown[];
    expect(await logs()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...slot,
          assumed: true,
          filled_by: 'hold',
          completed: true,
          failed: false,
        }),
        expect.objectContaining({ set_index: 1, failed: true, filled_by: null }),
        expect.objectContaining({
          set_index: 2,
          reps: 3,
          weight_kg: null,
          rpe: '8.0',
          filled_by: 'hold',
        }),
      ]),
    );
    const detail = await app.get('/plans/' + p.planId).set(headers);
    const sets = detail.body.days[0].exercises[0].sets;
    expect(sets).toMatchObject([
      { filled_by: 'hold' },
      { set_number: 2 },
      { filled_by: 'hold' },
      { filled_by: 'hold' },
    ]);
    expect(sets[1]).not.toHaveProperty('filled_by');
    expect((await log(0)).status).toBe(201);
    expect((await app.delete(path).set(headers)).status).toBe(204);
    expect(await logs()).toHaveLength(2);
    expect(await logs()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ set_index: 0, filled_by: null, assumed: false }),
      ]),
    );
    await ctx.db.destroy();
  },
);

it('counts a filled day in coach progress while excluding its weight from e1RM and rep PRs', async () => {
  const ctx = await makeContext();
  const p = await createPublishedPlan(ctx),
    today = new Date().toISOString().slice(0, 10);
  await ctx.db
    .updateTable('plans')
    .set({ start_date: today, end_date: today })
    .where('id', '=', p.planId)
    .execute();
  const app = request(ctx.app);
  expect(
    (
      await app
        .post('/plans/days/' + p.dayId + '/complete')
        .set(auth(ctx.traineeToken))
        .send({ fill_remaining: true })
    ).status,
  ).toBe(200);
  const path = '/coach/students/' + ids.trainee + '/exercise-stats';
  const stats = await app.get(path).set(auth(ctx.coachToken));
  expect(stats.status).toBe(200);
  expect(stats.body.e1rm.squat).toBeNull();
  expect(stats.body.weekly_volume).toEqual([]);
  expect(stats.body.recent_4w.trained_days).toBe(1);
  const detail = await app.get(path + '?exercise_id=' + ids.exercise).set(auth(ctx.coachToken));
  expect(detail.body.rep_prs).toEqual([]);
  expect(
    (
      await app.post('/sets/log').set(auth(ctx.traineeToken)).send({
        plan_exercise_id: p.planExerciseId,
        set_index: 0,
        reps: 5,
        weight_kg: '100',
        completed: true,
      })
    ).status,
  ).toBe(201);
  expect((await app.get(path).set(auth(ctx.coachToken))).body.e1rm.squat.value).toBe('116.67');
  await ctx.db.destroy();
});

it.each([false, true])(
  'overview keeps failed sets and gates missing-set reminders (gate %s)',
  async (enabled) => {
    const ctx = await makeContext(undefined, { config: { DAY_COMPLETION_V2_ENABLED: enabled } });
    const p = await createPublishedPlan(ctx),
      today = new Date().toISOString().slice(0, 10);
    await ctx.db
      .updateTable('plans')
      .set({ start_date: today, end_date: today })
      .where('id', '=', p.planId)
      .execute();
    await ctx.db
      .insertInto('plan_sets')
      .values({
        plan_exercise_id: p.planExerciseId,
        set_number: 2,
        target_reps: 3,
        intensity_mode: 'weight',
        target_value: '80',
        set_type: 'working',
        rest_seconds: null,
      })
      .execute();
    const app = request(ctx.app);
    const headers = auth(ctx.traineeToken);
    expect(
      (
        await app.post('/sets/log').set(headers).send({
          plan_exercise_id: p.planExerciseId,
          set_index: 0,
          completed: false,
          failed: true,
          weight_kg: '80',
          reps: 0,
        })
      ).status,
    ).toBe(201);
    expect((await app.post('/plans/days/' + p.dayId + '/complete').set(headers)).status).toBe(200);
    await sql
      .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
      .execute(ctx.db);
    const response = await app.get('/coach/overview-alerts').set(auth(ctx.coachToken));
    expect(response.status).toBe(200);
    expect(response.body.training[0].items.map((i: { reason: string }) => i.reason).sort()).toEqual(
      enabled ? ['failed'] : ['failed', 'missing'],
    );
    await ctx.db.destroy();
  },
);

it('uses an explicit weight paired with an RPE target and leaves a percentage-only load empty', async () => {
  const ctx = await makeContext();
  const plan = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plan_sets')
    .set({ load_mode: 'rpe', target_rpe: '7', target_weight: '82.50' })
    .where('plan_exercise_id', '=', plan.planExerciseId)
    .execute();
  await ctx.db
    .insertInto('plan_sets')
    .values({
      plan_exercise_id: plan.planExerciseId,
      set_number: 9,
      target_reps: 6,
      intensity_mode: 'rpe',
      target_value: '8',
      load_mode: 'pct',
      target_pct: '80',
      set_type: 'working',
      rest_seconds: null,
    })
    .execute();
  const app = request(ctx.app),
    headers = auth(ctx.traineeToken);
  expect(
    (
      await app
        .post('/plans/days/' + plan.dayId + '/complete')
        .set(headers)
        .send({ fill_remaining: true })
    ).status,
  ).toBe(200);
  const response = await app
    .get('/students/' + ids.trainee + '/sets?from=2020-01-01&to=2100-01-01')
    .set(headers)
    .set('x-meetpr-caps', 'set-weight-nullable');
  expect(response.body.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ set_index: 0, weight_kg: '82.50', rpe: '7.0' }),
      expect.objectContaining({ set_index: 1, weight_kg: null, rpe: null }),
    ]),
  );
  await ctx.db.destroy();
});

it('accepts queued fill values after a legacy completion and preserves the original confirmation', async () => {
  const ctx = await makeContext(),
    plan = await createPublishedPlan(ctx);
  const app = request(ctx.app),
    headers = auth(ctx.traineeToken);
  const path = '/plans/days/' + plan.dayId + '/complete';
  const first = await app.post(path).set(headers).send({ actual_completion_date: '2026-03-01' });
  expect(first.status).toBe(200);
  const complete = () =>
    app
      .post(path)
      .set(headers)
      .send({
        fill: [{ plan_exercise_id: plan.planExerciseId, set_index: 0, weight_kg: '85', reps: 4 }],
      });
  expect((await complete()).body).toEqual(first.body);
  expect((await complete()).body).toEqual(first.body);
  const actual = await app
    .get('/students/' + ids.trainee + '/sets?from=2026-03-01&to=2026-03-02')
    .set(headers);
  expect(actual.body.logs).toEqual([
    expect.objectContaining({ filled_by: 'hold', weight_kg: '85.00', reps: 4 }),
  ]);
  await ctx.db.destroy();
});
