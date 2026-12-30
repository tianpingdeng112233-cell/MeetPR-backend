import fs from 'node:fs';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from './helpers/inMemoryRequest';
import {
  auth,
  createPublishedPlan,
  ids,
  makeContext,
  type TestContext,
} from './helpers/studentActions';

const now = new Date('2026-10-22T12:00:00Z');
const contexts: TestContext[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(contexts.splice(0).map((ctx) => ctx.db.destroy()));
});
async function context(afterQuery?: (query: string) => Promise<void>) {
  const ctx = await makeContext(undefined, {
    config: { COACH_PLAN_SHIFT_ENABLED: true, STUDENT_WEEK_DATES_ENABLED: true },
    ...(afterQuery && { afterQuery }),
  });
  contexts.push(ctx);
  // Install the production migration on the existing coach-route fixture.
  const path = 'db/migrations/0079-coach-student-plan-views.sql';
  await sql.raw(fs.readFileSync(path, 'utf8')).execute(ctx.db);
  return ctx;
}
async function seed(ctx: TestContext, coachId = ids.coach, studentId = ids.trainee) {
  const plan = await createPublishedPlan(ctx, coachId, studentId);
  await ctx.db
    .updateTable('plans')
    .set({ start_date: '2026-10-20', end_date: '2026-10-25' })
    .where('id', '=', plan.planId)
    .execute();
  await ctx.db
    .updateTable('plan_sets')
    .set({ load_mode: 'rpe', target_rpe: '8.0' })
    .where('plan_exercise_id', '=', plan.planExerciseId)
    .execute();
  await ctx.db
    .insertInto('plan_sets')
    .values({
      plan_exercise_id: plan.planExerciseId,
      set_number: 2,
      target_reps: 5,
      intensity_mode: 'weight',
      target_value: '100',
      set_type: 'working',
      rest_seconds: null,
    })
    .execute();
  await ctx.db
    .insertInto('plan_days')
    .values({ plan_id: plan.planId, day_of_week: 2, week_number: 1 })
    .execute();
  await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: studentId,
      plan_exercise_id: plan.planExerciseId,
      exercise_id: ids.exercise,
      set_index: 0,
      weight_kg: '100',
      reps: 5,
      rpe: '9.0',
      completed: true,
      logged_date: '2026-10-20',
      logged_at: new Date('2026-10-20T12:00:00Z'),
    })
    .execute();
  await ctx.db
    .insertInto('plan_day_completions')
    .values({
      student_id: studentId,
      plan_day_id: plan.dayId,
      source: 'manual',
      completed_at: new Date('2026-10-20T13:00:00Z'),
    })
    .execute();
  return plan;
}
const get = (ctx: TestContext, token = ctx.coachToken) =>
  request(ctx.app).get('/coach/overview-alerts').set(auth(token));
const viewed = (ctx: TestContext, token = ctx.coachToken) =>
  request(ctx.app).post(`/coach/students/${ids.trainee}/plan-viewed`).set(auth(token));

describe('coach overview alert routes', () => {
  it.each([
    ['2026-12-11', null],
    ['2027-01-16', -14],
  ] as const)(
    'reports the effective end on %s after a coach extends the training calendar',
    async (today, daysLeft) => {
      vi.setSystemTime(new Date(`${today}T12:00:00Z`));
      const ctx = await context();
      const { planId } = await createPublishedPlan(ctx);
      // Legacy row before backfill: its declared end still covers only the first six weeks.
      await ctx.db
        .updateTable('plans')
        .set({ start_date: '2026-10-24', end_date: '2026-12-04', plan_weeks: 12 })
        .where('id', '=', planId)
        .execute();
      const saved = await request(ctx.app)
        .post(`/plans/${planId}/days/batch`)
        .set(auth(ctx.coachToken))
        .send({
          upsert_days: [{ week_number: 11, day_of_week: 1, sort_order: 0, exercises: [] }],
        });
      expect(saved.status).toBe(200);
      const alerts = await get(ctx);
      expect(alerts.status).toBe(200);
      expect(alerts.body.plan_ending).toEqual(
        daysLeft === null
          ? []
          : [
              {
                student_id: ids.trainee,
                plan_id: planId,
                plan_name: 'Published Block',
                end_date: '2027-01-02',
                days_left: daysLeft,
              },
            ],
      );
    },
  );

  it('uses a shifted last training day even when the declared end predates the query window', async () => {
    const ctx = await context();
    const { planId } = await createPublishedPlan(ctx);
    await ctx.db
      .updateTable('plans')
      .set({ start_date: '2026-09-25', end_date: '2026-09-26' })
      .where('id', '=', planId)
      .execute();
    const shifted = await request(ctx.app)
      .post(`/plans/${planId}/shift`)
      .set(auth(ctx.coachToken))
      .send({ anchor_date: '2026-09-25', offset_days: 30 });
    expect(shifted.status).toBe(201);
    // Later editor-only placeholders and rest days do not extend training.
    await ctx.db
      .insertInto('plan_days')
      .values([
        { plan_id: planId, week_number: 6, day_of_week: 1, is_placeholder: true, is_rest: false },
        { plan_id: planId, week_number: 6, day_of_week: 2, is_placeholder: false, is_rest: true },
      ])
      .execute();
    const alerts = await get(ctx);
    expect(alerts.status).toBe(200);
    expect(alerts.body.plan_ending).toEqual([
      {
        student_id: ids.trainee,
        plan_id: planId,
        plan_name: 'Published Block',
        end_date: '2026-10-25',
        days_left: 3,
      },
    ]);
    const undone = await request(ctx.app)
      .delete(`/plans/${planId}/shift`)
      .set(auth(ctx.coachToken));
    expect(undone.status).toBe(204);
    expect((await get(ctx)).body.plan_ending).toEqual([]);
  });

  it('attributes a backdated session and its missing-set alert to the actual training day', async () => {
    const ctx = await context();
    const plan = await seed(ctx);
    await ctx.db.deleteFrom('plan_day_completions').where('plan_day_id', '=', plan.dayId).execute();
    const response = await request(ctx.app)
      .post(`/plans/days/${plan.dayId}/complete`)
      .set(auth(ctx.traineeToken))
      .send({ actual_completion_date: '2026-10-20' });
    expect(response.status).toBe(200);
    const alerts = await get(ctx);
    expect(alerts.body.training[0].items).toContainEqual(
      expect.objectContaining({ type: 'incomplete', date: '2026-10-20', reason: 'missing' }),
    );
    const roster = await request(ctx.app).get('/coach/students').set(auth(ctx.coachToken));
    expect(roster.body.students[0].today.state).toBe('rest');
  });

  it('summarizes plan/log data and dismisses training after plan-viewed, preserving plan ending', async () => {
    const ctx = await context();
    const plan = await seed(ctx);
    const before = await get(ctx);
    expect(before.status).toBe(200);
    expect(before.body.plan_ending).toEqual([
      {
        student_id: ids.trainee,
        plan_id: plan.planId,
        plan_name: 'Published Block',
        end_date: '2026-10-25',
        days_left: 3,
      },
    ]);
    expect(before.body.training).toHaveLength(1);
    expect(before.body.training[0].items.map((item: { type: string }) => item.type)).toEqual([
      'behind',
      'rpe_over',
      'incomplete',
    ]);
    expect(before.body.training[0].items).toContainEqual(
      expect.objectContaining({
        type: 'rpe_over',
        actual_rpe: '9.0',
        target_rpe: '8.0',
        set_index: 0,
      }),
    );
    expect((await viewed(ctx)).status).toBe(204);
    const after = await get(ctx);
    expect(after.status).toBe(200);
    expect(after.body.training).toEqual([]);
    expect(after.body.plan_ending).toEqual(before.body.plan_ending);
  });
  it('updates seen_at and repeat calls remain idempotent', async () => {
    const ctx = await context();
    await seed(ctx);
    expect((await viewed(ctx)).status).toBe(204);
    vi.setSystemTime(new Date('2026-10-22T12:05:00Z'));
    expect((await viewed(ctx)).status).toBe(204);
    expect((await viewed(ctx)).status).toBe(204);
    expect(await ctx.db.selectFrom('coach_student_plan_views').selectAll().execute()).toEqual([
      { coach_id: ids.coach, student_id: ids.trainee, seen_at: new Date('2026-10-22T12:05:00Z') },
    ]);
  });
  it('rejects unauthenticated callers, student roles and a non-bound coach', async () => {
    const ctx = await context();
    await ctx.db.deleteFrom('bind_requests').where('coach_id', '=', ids.otherCoach).execute();
    expect((await request(ctx.app).get('/coach/overview-alerts')).status).toBe(401);
    expect((await get(ctx, ctx.traineeToken)).status).toBe(403);
    expect((await viewed(ctx, ctx.traineeToken)).status).toBe(403);
    const forbidden = await viewed(ctx, ctx.otherCoachToken);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error).toBe('AUTHORIZATION_FORBIDDEN');
    expect(
      (
        await request(ctx.app)
          .post('/coach/students/not-a-uuid/plan-viewed')
          .set(auth(ctx.coachToken))
      ).status,
    ).toBe(400);
  });
  it('does not return another coach plans or unbound students, including training alerts', async () => {
    const ctx = await context();
    await seed(ctx, ids.otherCoach);
    await seed(ctx, ids.coach, ids.otherStudent);
    expect((await get(ctx)).body).toEqual({
      generated_at: now.toISOString(),
      meet_prompts: [],
      one_rm_suggestions: [],
      skip_requests: [],
      plan_ending: [],
      training: [],
    });
    await seed(ctx);
    await ctx.db.deleteFrom('bind_requests').where('coach_id', '=', ids.coach).execute();
    expect((await get(ctx)).body.training).toEqual([]);
    expect((await get(ctx)).body.plan_ending).toEqual([]);
    expect((await viewed(ctx)).status).toBe(403);
  });
  it('does not reinterpret old completed logs as missing when completion was recorded recently', async () => {
    const ctx = await context();
    const plan = await seed(ctx);
    await ctx.db
      .deleteFrom('plan_sets')
      .where('plan_exercise_id', '=', plan.planExerciseId)
      .where('set_number', '=', 2)
      .execute();
    await ctx.db
      .deleteFrom('plan_days')
      .where('plan_id', '=', plan.planId)
      .where('id', '!=', plan.dayId)
      .execute();
    await ctx.db
      .updateTable('set_logs')
      .set({ logged_date: '2026-10-01', logged_at: new Date('2026-10-01T12:00:00Z') })
      .execute();
    await ctx.db.updateTable('plan_day_completions').set({ completed_at: now }).execute();
    const response = await get(ctx);
    expect(response.status).toBe(200);
    expect(response.body.training).toEqual([]);
  });
  it('shows newly logged alerts after viewing and keeps seen records scoped to each coach', async () => {
    const ctx = await context();
    const plan = await seed(ctx);
    await seed(ctx, ids.otherCoach);
    expect((await viewed(ctx)).status).toBe(204);
    expect((await get(ctx)).body.training).toEqual([]);
    expect((await get(ctx, ctx.otherCoachToken)).body.training).toHaveLength(1);
    vi.setSystemTime(new Date('2026-10-22T12:01:00Z'));
    await ctx.db
      .updateTable('set_logs')
      .set({ logged_at: new Date(), logged_date: '2026-10-22' })
      .where('plan_exercise_id', '=', plan.planExerciseId)
      .execute();
    const response = await get(ctx);
    expect(response.body.training[0].items).toEqual([
      expect.objectContaining({ type: 'rpe_over', date: '2026-10-22' }),
    ]);
    expect(response.body.training[0].latest_at).toBe('2026-10-22T12:01:00.000Z');
  });
  it('loads student timezones and effective shifts from the database', async () => {
    const ctx = await context();
    const plan = await seed(ctx);
    await ctx.db
      .updateTable('users')
      .set({ timezone: 'America/Los_Angeles' })
      .where('id', '=', ids.trainee)
      .execute();
    vi.setSystemTime(new Date('2026-10-22T10:59:59Z')); // 03:59 local, training day Oct 21
    const early = await get(ctx);
    expect(early.body.plan_ending).toEqual([]);
    expect(early.body.training[0].items.map((item: { type: string }) => item.type)).not.toContain(
      'behind',
    );
    vi.setSystemTime(now);
    const day = await ctx.db
      .selectFrom('plan_days')
      .select('id')
      .where('plan_id', '=', plan.planId)
      .where('day_of_week', '=', 2)
      .executeTakeFirstOrThrow();
    await ctx.db
      .insertInto('plan_day_shifts')
      .values({
        plan_day_id: day.id,
        student_id: ids.trainee,
        batch_id: '90000000-0000-4000-8000-000000000001',
        shifted_to_date: '2026-10-23',
      })
      .execute();
    const shifted = await get(ctx);
    expect(shifted.body.plan_ending).toHaveLength(1);
    expect(shifted.body.training[0].items.map((item: { type: string }) => item.type)).not.toContain(
      'behind',
    );
  });
  it('does not load history for a plan that ended sixty days ago or change alerts', async () => {
    const queries: string[] = [];
    const ctx = await context((query) => {
      queries.push(query);
      return Promise.resolve();
    });
    await get(ctx); // Warm the shared suspension list for both measurements.
    queries.length = 0;
    const before = await get(ctx);
    expect(before.status).toBe(200);
    const count = queries.length;
    const oldPlan = await seed(ctx);
    await ctx.db
      .updateTable('plans')
      .set({ start_date: '2026-08-18', end_date: '2026-08-23' })
      .where('id', '=', oldPlan.planId)
      .execute();
    await ctx.db
      .updateTable('set_logs')
      .set({ logged_date: '2026-08-18', logged_at: new Date('2026-08-18T12:00:00Z') })
      .where('plan_exercise_id', '=', oldPlan.planExerciseId)
      .execute();
    await ctx.db
      .updateTable('plan_day_completions')
      .set({ completed_at: new Date('2026-08-18T13:00:00Z') })
      .where('plan_day_id', '=', oldPlan.dayId)
      .execute();
    queries.length = 0;
    const after = await get(ctx);
    expect(after.status).toBe(200);
    expect(after.body).toEqual(before.body);
    // An excluded plan must not trigger any of its downstream history reads.
    expect(queries).toHaveLength(count);
    expect(queries.some((query) => query.includes('from "plan_days"'))).toBe(false);
  });
  it('uses a constant query count when the bound roster grows to fifty students', async () => {
    const queries: string[] = [];
    const ctx = await context((query) => {
      queries.push(query);
      return Promise.resolve();
    });
    await seed(ctx);
    await get(ctx);
    queries.length = 0;
    expect((await get(ctx)).status).toBe(200);
    const count = queries.length;
    const studentIds = Array.from(
      { length: 49 },
      (_, index) => `90000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    );
    await ctx.db
      .insertInto('users')
      .values(
        studentIds.map((id, index) => ({
          id,
          phone: `+86139000${String(index).padStart(5, '0')}`,
          password_hash: 'hash',
          role: 'coached_student' as const,
        })),
      )
      .execute();
    await ctx.db
      .insertInto('bind_requests')
      .values(
        studentIds.map((student_id) => ({
          coach_id: ids.coach,
          student_id,
          status: 'accepted' as const,
          expired_at: now,
        })),
      )
      .execute();
    const plans = await ctx.db
      .insertInto('plans')
      .values(
        studentIds.map((trainee_id) => ({
          coach_id: ids.coach,
          trainee_id,
          name: 'Roster block',
          start_date: '2026-10-21',
          end_date: '2026-10-25',
          plan_weeks: 1,
          source: 'coach' as const,
          status: 'published' as const,
        })),
      )
      .returning('id')
      .execute();
    await ctx.db
      .insertInto('plan_days')
      .values(plans.map((plan) => ({ plan_id: plan.id, week_number: 1, day_of_week: 1 })))
      .execute();
    queries.length = 0;
    const response = await get(ctx);
    expect(response.status).toBe(200);
    expect(response.body.plan_ending).toHaveLength(50);
    expect(response.body.training).toHaveLength(50);
    expect(queries).toHaveLength(count);
    expect(count).toBeLessThanOrEqual(10);
  });
});

it('excludes ended students from overview alerts and plan-viewed writes', async () => {
  const ctx = await context();
  await seed(ctx);
  expect((await get(ctx)).body.training).toHaveLength(1);
  await request(ctx.app).post(`/coach/students/${ids.trainee}/unbind`).set(auth(ctx.coachToken));
  expect((await get(ctx)).body).toEqual({
    generated_at: now.toISOString(),
    meet_prompts: [],
    one_rm_suggestions: [],
    skip_requests: [],
    plan_ending: [],
    training: [],
  });
  expect((await viewed(ctx)).status).toBe(403);
});

it('SPEC 068: warm-ups never appear as coach RPE alerts', async () => {
  const ctx = await context();
  const plan = await seed(ctx);
  // A later prescription expansion may overlap a historical warm-up index.
  await ctx.db
    .insertInto('plan_sets')
    .values({
      plan_exercise_id: plan.planExerciseId,
      set_number: 3,
      target_reps: 5,
      intensity_mode: 'rpe',
      target_value: '8',
      load_mode: 'rpe',
      target_rpe: '8',
      set_type: 'working',
    })
    .execute();
  const before = await get(ctx);
  await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      plan_exercise_id: plan.planExerciseId,
      exercise_id: ids.exercise,
      set_index: 2,
      weight_kg: '20',
      reps: 5,
      rpe: '10',
      completed: true,
      is_warmup: true,
      logged_date: '2026-10-20',
      logged_at: new Date('2026-10-22T11:00:00Z'),
    })
    .execute();
  expect((await get(ctx)).body).toEqual(before.body);
});

it('returns the single-student meet prompt until the coach dismisses it', async () => {
  const ctx = await context();
  await ctx.db
    .insertInto('student_onboarding_profiles')
    .values([ids.trainee, ids.otherStudent].map((user_id) => ({ user_id, squat_1rm_kg: '100' })))
    .execute();
  const addMeet = (student_id: string, meet_date: string) =>
    ctx.db
      .insertInto('meet_results')
      .values({
        student_id,
        name: 'League',
        meet_date,
        squat_best_kg: '110',
        federation: 'IPF',
        weight_class: '83',
        bodyweight_kg: '81',
        entry_mode: 'best',
        lights_recorded: false,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  await addMeet(ids.trainee, '2026-09-01');
  const result = await addMeet(ids.trainee, '2026-10-01');
  const second = await addMeet(ids.otherStudent, '2026-10-12');
  const path = '/coach/students/' + ids.trainee + '/meet-results';
  const prompt = (await request(ctx.app).get(path).set(auth(ctx.coachToken))).body.one_rm_prompt;
  expect(prompt.meet_result_id).toBe(result.id);
  expect((await get(ctx)).body.meet_prompts).toEqual([
    {
      student_id: ids.trainee,
      meet_result_id: prompt.meet_result_id,
      meet_date: prompt.meet_date,
      name: prompt.name,
    },
  ]);
  await ctx.db
    .insertInto('bind_requests')
    .values({
      student_id: ids.otherStudent,
      coach_id: ids.coach,
      status: 'accepted',
      expired_at: now,
    })
    .execute();
  expect(
    (await get(ctx)).body.meet_prompts.map((p: { meet_result_id: string }) => p.meet_result_id),
  ).toEqual([second.id, result.id]);
  await ctx.db
    .updateTable('bind_requests')
    .set({ status: 'ended' })
    .where('student_id', '=', ids.otherStudent)
    .where('coach_id', '=', ids.coach)
    .execute();
  expect(
    (
      await request(ctx.app)
        .post(path + '/' + result.id + '/one-rm-prompt')
        .set(auth(ctx.coachToken))
        .send({ action: 'dismiss' })
    ).status,
  ).toBe(200);
  expect((await get(ctx)).body.meet_prompts).toEqual([]);
});

it('uses the specified RPE or upper bound alongside bodyweight and weight ranges', async () => {
  const ctx = await context();
  const plan = await seed(ctx);
  for (const fields of [
    { load_mode: 'bodyweight', target_rpe: '8' },
    {
      load_mode: 'weight_range',
      weight_low: '80',
      weight_high: '90',
      rpe_low: '7',
      rpe_high: '8',
      target_rpe: null,
    },
  ] as const) {
    await ctx.db
      .updateTable('plan_sets')
      .set(fields)
      .where('plan_exercise_id', '=', plan.planExerciseId)
      .where('set_number', '=', 1)
      .execute();
    expect((await get(ctx)).body.training[0].items).toContainEqual(
      expect.objectContaining({ type: 'rpe_over', target_rpe: '8.0', actual_rpe: '9.0' }),
    );
  }
});

it('uses a student week move for both behind alerts and the roster', async () => {
  const ctx = await context();
  const { planId, dayId } = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plans')
    .set({ start_date: '2026-10-20', end_date: '2026-10-26' })
    .where('id', '=', planId)
    .execute();
  expect((await get(ctx)).body.training[0].items).toMatchObject([
    { type: 'behind', recommended_date: '2026-10-20' },
  ]);
  const moved = await request(ctx.app)
    .put(`/plans/${planId}/weeks/1/dates`)
    .set(auth(ctx.traineeToken))
    .send({ days: [{ day_id: dayId, from_date: '2026-10-20', to_date: '2026-10-22' }] });
  expect(moved.status).toBe(200);
  expect((await get(ctx)).body.training).toEqual([]);
  const roster = await request(ctx.app).get('/coach/students').set(auth(ctx.coachToken));
  expect(roster.body.students[0].today.state).toBe('scheduled');
});

it('111 A16 preserves existing profile, rep PRs, e1RM and meet responses across migration', async () => {
  const ctx = await makeContext(undefined, { beforeOneRmAnswersMigration: true });
  contexts.push(ctx);
  const { planExerciseId } = await createPublishedPlan(ctx);
  await ctx.db
    .insertInto('student_onboarding_profiles')
    .values({ user_id: ids.trainee, squat_1rm_kg: '152.50' })
    .execute();
  await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      exercise_id: ids.exercise,
      plan_exercise_id: planExerciseId,
      set_index: 0,
      weight_kg: '155',
      reps: 3,
      completed: true,
      logged_date: '2026-10-21',
    })
    .execute();
  await ctx.db
    .insertInto('meet_results')
    .values({
      student_id: ids.trainee,
      name: 'Open',
      meet_date: '2026-10-18',
      federation: 'IPF',
      weight_class: '76',
      bodyweight_kg: '75',
      entry_mode: 'best',
      lights_recorded: false,
      squat_best_kg: '160',
    })
    .execute();
  const read = async (suffix: string) => {
    const result = await request(ctx.app)
      .get('/coach/students/' + ids.trainee + suffix)
      .set(auth(ctx.coachToken));
    expect(result.status).toBe(200);
    return result.body as unknown;
  };
  const history = () =>
    Promise.all([read('/exercise-stats?exercise_id=' + ids.exercise), read('/meet-results')]);
  const before = await history();
  expect(before).toMatchObject([
    {
      one_rm_reference: '152.50',
      rep_prs: [{ weight_kg: '155.00', reps: 3 }],
      e1rm: { value: '170.50' },
    },
    { items: [{ squat_best_kg: '160.00' }] },
  ]);
  await sql
    .raw(fs.readFileSync('db/migrations/0123-training-one-rm-answers.sql', 'utf8'))
    .execute(ctx.db);
  expect(await history()).toEqual(before);
});

it('111 A12 batches active PR suggestions across bound students in the same poll', async () => {
  const queries: string[] = [];
  const ctx = await context((query) => {
    queries.push(query);
    return Promise.resolve();
  });
  async function addPr(student_id: string) {
    await ctx.db
      .insertInto('student_onboarding_profiles')
      .values({ user_id: student_id, squat_1rm_kg: '90' })
      .execute();
    const { id } = await ctx.db
      .insertInto('set_logs')
      .values({
        student_id,
        exercise_id: ids.exercise,
        set_index: 0,
        weight_kg: '100',
        reps: 1,
        completed: true,
        logged_date: '2026-10-21',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.db
      .insertInto('student_events')
      .values({
        student_id,
        event_type: 'pr_e1rm',
        dedup_key: id,
        session_date: '2026-10-21',
        occurred_at: now,
        payload: JSON.stringify({ family: 'squat', metric: 'actual_weight', set_log_id: id }),
      })
      .execute();
  }
  await addPr(ids.trainee);
  await addPr(ids.otherStudent);
  await get(ctx);
  queries.length = 0;
  expect((await get(ctx)).body.one_rm_suggestions).toMatchObject([{ student_id: ids.trainee }]);
  const count = queries.length;
  await ctx.db
    .insertInto('bind_requests')
    .values({
      student_id: ids.otherStudent,
      coach_id: ids.coach,
      status: 'accepted',
      expired_at: now,
    })
    .execute();
  queries.length = 0;
  expect((await get(ctx)).body.one_rm_suggestions).toHaveLength(2);
  expect(queries).toHaveLength(count);
  expect(count).toBeLessThanOrEqual(8);
});
