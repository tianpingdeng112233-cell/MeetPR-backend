import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { SetLogResponse } from '../../src/handlers/sets-fetch';
import { request } from '../helpers/inMemoryRequest';
import {
  auth,
  createPublishedPlan,
  ids,
  makeContext,
  signToken,
  type TestContext,
} from '../helpers/studentActions';

const completionConfigs = [
  { DAY_COMPLETION_V2_ENABLED: false },
  { DAY_COMPLETION_V2_ENABLED: true },
  { DAY_COMPLETION_V2_ENABLED: false, SILENT_COMPLETION_LEAVES_OPEN: true },
  { DAY_COMPLETION_V2_ENABLED: true, SILENT_COMPLETION_LEAVES_OPEN: true },
];

async function addSecondSet(ctx: TestContext, planExerciseId: string) {
  await ctx.db
    .insertInto('plan_sets')
    .values({
      plan_exercise_id: planExerciseId,
      set_number: 2,
      target_reps: 3,
      intensity_mode: 'weight',
      target_value: '80',
      set_type: 'working',
      rest_seconds: null,
    })
    .execute();
}

it.each(['absent', 'unchecked'])(
  'logs an %s slot the next day without repeating completion or changing the current plan',
  async (state) => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-28T08:00:00Z') });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const ctx = await makeContext(undefined, {
      config: {
        DAY_COMPLETION_V2_ENABLED: true,
        SILENT_COMPLETION_LEAVES_OPEN: true,
        PUSH_ENABLED: true,
      },
    });
    onTestFinished(() => ctx.db.destroy());
    const plan = await createPublishedPlan(ctx);
    const next = await createPublishedPlan(ctx);
    await ctx.db
      .updateTable('bind_requests')
      .set({ status: 'ended' })
      .where('coach_id', '=', ids.otherCoach)
      .execute();
    await ctx.db
      .updateTable('plans')
      .set({ start_date: '2026-05-29', end_date: '2026-06-25' })
      .where('id', '=', next.planId)
      .execute();
    await ctx.db
      .updateTable('plan_days')
      .set({ day_of_week: 2 })
      .where('id', '=', plan.dayId)
      .execute();
    const earlier = await ctx.db
      .insertInto('plan_days')
      .values({ plan_id: plan.planId, week_number: 1, day_of_week: 1 })
      .returning('id')
      .executeTakeFirstOrThrow();
    await addSecondSet(ctx, plan.planExerciseId);

    const app = request(ctx.app);
    const headers = () => auth(signToken(ids.trainee, 'coached_student'));
    const log = (body: object) =>
      app
        .post('/sets/log')
        .set(headers())
        .send({
          weight_kg: null,
          reps: 3,
          set_index: 0,
          completed: true,
          ...body,
        });
    const planned = { plan_exercise_id: plan.planExerciseId, logged_date: '2026-05-28' };
    expect((await log(planned)).status).toBe(201);
    const unchecked =
      state === 'unchecked' ? await log({ ...planned, set_index: 1, completed: false }) : null;
    if (unchecked) expect(unchecked.status).toBe(201);
    const complete = await app.post('/plans/days/' + plan.dayId + '/complete').set(headers());
    expect(complete.status).toBe(200);
    expect(complete.body.source).toBe('manual');
    const logs = async () => {
      const response = await app
        .get('/students/' + ids.trainee + '/sets?from=2026-05-28&to=2026-05-30')
        .set(headers());
      expect(response.status).toBe(200);
      return response.body.logs as SetLogResponse[];
    };
    const initial = await logs();
    expect(initial).toHaveLength(unchecked ? 2 : 1);
    if (unchecked) {
      expect(initial).toContainEqual(
        expect.objectContaining({
          id: unchecked.body.id,
          completed: false,
          logged_date: '2026-05-28',
          filled_by: null,
        }),
      );
    }

    // Start the earlier day last so a repeated first-set check would silently finish it.
    for (const dayId of [next.dayId, earlier.id]) {
      const added = await log({
        plan_day_id: dayId,
        exercise_id: ids.exercise,
        logged_date: '2026-05-28',
        set_index: dayId === next.dayId ? 0 : 1,
      });
      expect(added.status).toBe(201);
    }
    const currentPlan = async () => {
      const response = await app.get('/students/' + ids.trainee + '/plan-handoff').set(headers());
      expect(response.status).toBe(200);
      return response.body.current_plan_id as string | null;
    };
    const completions = () => ctx.db.selectFrom('plan_day_completions').selectAll().execute();
    const before = await completions();
    expect(before).toMatchObject([{ plan_day_id: plan.dayId, source: 'manual' }]);
    expect(await currentPlan()).toBe(next.planId);

    vi.setSystemTime(new Date('2026-05-29T08:00:00Z'));
    const saved = await log({ ...planned, set_index: 1, logged_date: '2026-05-29' });
    expect(saved.status).toBe(201);
    if (unchecked) expect(saved.body.id).toBe(unchecked.body.id);
    const results = await logs();
    expect(results).toHaveLength(2);
    expect(results).toContainEqual(
      expect.objectContaining({
        id: saved.body.id,
        set_index: 1,
        completed: true,
        logged_date: '2026-05-29',
        filled_by: null,
      }),
    );
    expect(await completions()).toEqual(before);
    expect(await currentPlan()).toBe(next.planId);
    expect(await ctx.db.selectFrom('notification_outbox').selectAll().execute()).toHaveLength(0);
    const events = await app
      .get('/coach/students/' + ids.trainee + '/events?from=2026-05-28&to=2026-05-30')
      .set(auth(signToken(ids.coach, 'coach')));
    expect(events.status).toBe(200);
    expect(events.body.events).toEqual([]);
  },
);

it.each(completionConfigs)(
  'fills only unresolved slots and keeps edited sets on undo (%j)',
  async (config) => {
    const ctx = await makeContext(undefined, { config });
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

it.each(completionConfigs)(
  'overview keeps failed sets and gates missing-set reminders (%j)',
  async (config) => {
    const ctx = await makeContext(undefined, { config });
    const p = await createPublishedPlan(ctx),
      today = new Date().toISOString().slice(0, 10);
    await ctx.db
      .updateTable('plans')
      .set({ start_date: today, end_date: today })
      .where('id', '=', p.planId)
      .execute();
    await addSecondSet(ctx, p.planExerciseId);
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
    if (config.DAY_COMPLETION_V2_ENABLED && config.SILENT_COMPLETION_LEAVES_OPEN) {
      const next = await ctx.db
        .insertInto('plan_days')
        .values({ plan_id: p.planId, week_number: 1, day_of_week: 2 })
        .returning('id')
        .executeTakeFirstOrThrow();
      const start = await app.post('/sets/log').set(headers).send({
        plan_day_id: next.id,
        exercise_id: ids.exercise,
        logged_date: today,
        set_index: 0,
        completed: true,
        weight_kg: null,
        reps: 3,
      });
      expect(start.status).toBe(201);
      const plan = await app.get('/plans/' + p.planId).set(headers);
      expect(plan.body.days[0].completion_source).toBe('silent');
      expect(plan.body.days[0].exercises[0].sets[1]).not.toHaveProperty('filled_by');
    } else {
      expect((await app.post('/plans/days/' + p.dayId + '/complete').set(headers)).status).toBe(
        200,
      );
    }
    await sql
      .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
      .execute(ctx.db);
    const response = await app.get('/coach/overview-alerts').set(auth(ctx.coachToken));
    expect(response.status).toBe(200);
    expect(response.body.training[0].items.map((i: { reason: string }) => i.reason).sort()).toEqual(
      config.DAY_COMPLETION_V2_ENABLED ? ['failed'] : ['failed', 'missing'],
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
