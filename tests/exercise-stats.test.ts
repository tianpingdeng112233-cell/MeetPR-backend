import { request as warmupRequest } from './helpers/inMemoryRequest';
import { supertestApp as request } from './helpers/supertest';
import { createPublishedPlan } from './helpers/studentActions';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { trainingDay } from '../src/utils/date';
import { auth, ids, makeContext, type TestContext } from './helpers/studentActions';

const COMPETITION_SQUAT_ID = '2f708759-821a-4d5b-9fde-32f60bc2b7f2';
const COMPETITION_DEADLIFT_ID = '4a912d5c-2248-4f3d-80ec-384f8360c315';

function daysFromToday(offset: number, timezone = 'Asia/Shanghai'): string {
  const date = new Date(`${trainingDay(new Date(), timezone)}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

afterEach(() => {
  vi.useRealTimers();
});

function atTenUtc(date: string, minute = 0): Date {
  return new Date(`${date}T10:${String(minute).padStart(2, '0')}:00.000Z`);
}

function weekStartMonday(date: string): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() - ((value.getUTCDay() + 6) % 7));
  return value.toISOString().slice(0, 10);
}

function repBuckets(countedRep: number | null = null) {
  return Array.from({ length: 8 }, (_, index) => ({
    reps: index + 1,
    count: countedRep === index + 1 ? 1 : 0,
  }));
}

function itemAt<T>(items: T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`Missing fixture item at index ${String(index)}`);
  return item;
}

async function addExercise(
  ctx: TestContext,
  id: string,
  name: string,
  family: 'squat' | 'bench' | 'deadlift',
  options: {
    isCompetitionLift?: boolean;
    competitionStance?: 'low_bar' | 'high_bar' | 'conventional' | 'sumo' | null;
  } = {},
) {
  await ctx.db
    .insertInto('exercises')
    .values({
      id,
      name,
      exercise_type: 'main_lift',
      main_lift_family: family,
      is_competition_lift: options.isCompetitionLift ?? true,
      competition_stance: options.competitionStance ?? null,
      muscle_groups: family === 'squat' ? ['quad'] : ['hamstring'],
      equipment: ['barbell'],
      movement_pattern: [],
    })
    .execute();
}

async function addPlanExercise(
  ctx: TestContext,
  exerciseId: string,
  coachId = ids.coach,
): Promise<string[]> {
  const plan = await ctx.db
    .insertInto('plans')
    .values({
      coach_id: coachId,
      trainee_id: ids.trainee,
      name: 'Stats Block',
      start_date: daysFromToday(-22),
      end_date: daysFromToday(5),
      plan_weeks: 4,
      source: 'coach',
      status: 'published',
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const days = await ctx.db
    .insertInto('plan_days')
    .values(
      Array.from({ length: 6 }, (_, index) => ({
        plan_id: plan.id,
        day_of_week: index + 1,
        week_number: 1,
        sort_order: 0,
      })),
    )
    .returning('id')
    .execute();
  const planExercises = await ctx.db
    .insertInto('plan_exercises')
    .values(
      days.map((day) => ({
        plan_day_id: day.id,
        exercise_id: exerciseId,
        is_main_lift: true,
        sort_order: 0,
      })),
    )
    .returning('id')
    .execute();
  return planExercises.map((exercise) => exercise.id);
}

describe('GET /coach/students/:id/exercise-stats', () => {
  it('localizes catalog statistics while preserving custom exercise names', async () => {
    const ctx = await makeContext();
    await addExercise(ctx, COMPETITION_DEADLIFT_ID, '传统硬拉', 'deadlift');
    const [planExerciseId] = await addPlanExercise(ctx, COMPETITION_DEADLIFT_ID);
    if (!planExerciseId) throw new Error('missing fixture');
    await ctx.db
      .insertInto('set_logs')
      .values({
        student_id: ids.trainee,
        plan_exercise_id: planExerciseId,
        exercise_id: COMPETITION_DEADLIFT_ID,
        logged_date: daysFromToday(0),
        set_index: 0,
        weight_kg: '100',
        reps: 5,
        completed: true,
        logged_at: new Date(),
      })
      .execute();
    const get = () =>
      request(ctx.app)
        .get(`/coach/students/${ids.trainee}/exercise-stats`)
        .set(auth(ctx.coachToken))
        .set('X-MeetPR-Locale', 'zh-Hant');
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.body.exercises[0].name).toBe('傳統硬舉');
    await ctx.db
      .updateTable('exercises')
      .set({ created_by_coach_id: ids.coach })
      .where('id', '=', COMPETITION_DEADLIFT_ID)
      .execute();
    expect((await get()).body.exercises[0].name).toBe('传统硬拉');
  });
  it.each([
    ['Asia/Shanghai', '2026-07-12T20:00:00Z'],
    ['Europe/London', '2026-01-13T04:00:00Z'],
    ['Europe/London', '2026-07-13T03:00:00Z'],
    ['America/New_York', '2026-07-13T08:00:00Z'],
  ])('anchors rolling and weekly windows on the %s gym day', async (timezone, instant) => {
    const now = new Date(instant);
    vi.useFakeTimers({ toFake: ['Date'], now });
    const ctx = await makeContext();
    await ctx.db.updateTable('users').set({ timezone }).where('id', '=', ids.trainee).execute();
    await addExercise(ctx, COMPETITION_SQUAT_ID, '竞技深蹲', 'squat');
    const [planExerciseId] = await addPlanExercise(ctx, COMPETITION_SQUAT_ID);
    if (planExerciseId === undefined) throw new Error('missing plan exercise');
    const today = trainingDay(now, timezone);
    await ctx.db
      .insertInto('set_logs')
      .values({
        student_id: ids.trainee,
        plan_exercise_id: planExerciseId,
        exercise_id: COMPETITION_SQUAT_ID,
        logged_date: today,
        set_index: 0,
        weight_kg: '100.00',
        reps: 5,
        rpe: '8.0',
        completed: true,
        logged_at: now,
      })
      .execute();

    const response = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats`)
      .set(auth(ctx.coachToken));

    expect(response.status).toBe(200);
    expect(response.body.recent_4w.trained_days).toBe(1);
    expect(response.body.e1rm_series.squat.points).toEqual([
      expect.objectContaining({ date: today }),
    ]);
    expect(response.body.weekly_volume).toEqual([
      expect.objectContaining({ week_start: weekStartMonday(today) }),
    ]);
  });

  it('resolves e1RM and references from the student competition stance', async () => {
    const ctx = await makeContext();
    const exercises = [
      ['71000000-0000-4000-8000-000000000001', '低杠位深蹲', 'squat', false, 'low_bar'],
      ['71000000-0000-4000-8000-000000000002', '高杠位深蹲', 'squat', false, 'high_bar'],
      ['71000000-0000-4000-8000-000000000003', '传统硬拉', 'deadlift', true, 'conventional'],
      ['71000000-0000-4000-8000-000000000004', '相扑硬拉', 'deadlift', true, 'sumo'],
      ['71000000-0000-4000-8000-000000000005', '竞技深蹲', 'squat', true, null],
      ['71000000-0000-4000-8000-000000000006', '竞技卧推', 'bench', true, null],
      ['71000000-0000-4000-8000-000000000007', '暂停深蹲', 'squat', false, null],
      ['71000000-0000-4000-8000-000000000008', '罗马尼亚硬拉', 'deadlift', false, null],
    ] as const;

    for (const [id, name, family, isCompetitionLift, competitionStance] of exercises) {
      await addExercise(ctx, id, name, family, { isCompetitionLift, competitionStance });
      const [planExerciseId] = await addPlanExercise(ctx, id);
      if (planExerciseId === undefined) throw new Error('Missing plan exercise fixture');
      await ctx.db
        .insertInto('set_logs')
        .values({
          student_id: ids.trainee,
          plan_exercise_id: planExerciseId,
          exercise_id: id,
          logged_date: daysFromToday(-1),
          set_index: 0,
          weight_kg: '100.00',
          reps: 5,
          completed: true,
          logged_at: atTenUtc(daysFromToday(-1)),
        })
        .execute();
    }
    await ctx.db
      .insertInto('student_onboarding_profiles')
      .values({
        user_id: ids.trainee,
        squat_stance: 'low_bar',
        deadlift_style: 'conventional',
        squat_1rm_kg: '180.00',
        bench_1rm_kg: '120.00',
        deadlift_1rm_kg: '220.00',
      })
      .execute();

    const detail = async (exerciseId: string) => {
      const response = await request(ctx.app)
        .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${exerciseId}`)
        .set(auth(ctx.coachToken));
      expect(response.status).toBe(200);
      return response.body as { e1rm: unknown; one_rm_reference: string | null };
    };
    const expectEligible = async (exerciseId: string, reference: string) => {
      const body = await detail(exerciseId);
      expect(body.e1rm).not.toBeNull();
      expect(body.one_rm_reference).toBe(reference);
    };
    const expectIneligible = async (exerciseId: string) => {
      const body = await detail(exerciseId);
      expect(body.e1rm).toBeNull();
      expect(body.one_rm_reference).toBeNull();
    };

    await expectEligible(exercises[0][0], '180.00');
    await expectIneligible(exercises[1][0]);
    await ctx.db
      .updateTable('student_onboarding_profiles')
      .set({ squat_stance: 'high_bar' })
      .where('user_id', '=', ids.trainee)
      .execute();
    await expectIneligible(exercises[0][0]);
    await expectEligible(exercises[1][0], '180.00');

    await expectEligible(exercises[2][0], '220.00');
    await expectIneligible(exercises[3][0]);
    await ctx.db
      .updateTable('student_onboarding_profiles')
      .set({ deadlift_style: 'sumo' })
      .where('user_id', '=', ids.trainee)
      .execute();
    await expectIneligible(exercises[2][0]);
    await expectEligible(exercises[3][0], '220.00');
    await ctx.db
      .updateTable('student_onboarding_profiles')
      .set({ deadlift_style: 'both' })
      .where('user_id', '=', ids.trainee)
      .execute();
    await expectEligible(exercises[2][0], '220.00');
    await expectEligible(exercises[3][0], '220.00');

    await ctx.db
      .updateTable('student_onboarding_profiles')
      .set({ squat_stance: null, deadlift_style: null })
      .where('user_id', '=', ids.trainee)
      .execute();
    await expectEligible(exercises[0][0], '180.00');
    await expectEligible(exercises[1][0], '180.00');
    await expectEligible(exercises[2][0], '220.00');
    await expectEligible(exercises[3][0], '220.00');
    await expectEligible(exercises[4][0], '180.00');
    await expectEligible(exercises[5][0], '120.00');
    await expectIneligible(exercises[6][0]);
    await expectIneligible(exercises[7][0]);
  });

  it('returns a resolved 1RM reference for a competition lift with no logs', async () => {
    const ctx = await makeContext();
    const lowBarId = '73000000-0000-4000-8000-000000000001';
    const pausedSquatId = '73000000-0000-4000-8000-000000000002';
    await addExercise(ctx, lowBarId, '低杠位深蹲', 'squat', {
      isCompetitionLift: false,
      competitionStance: 'low_bar',
    });
    await addExercise(ctx, pausedSquatId, '暂停深蹲', 'squat', {
      isCompetitionLift: false,
      competitionStance: null,
    });
    await ctx.db
      .insertInto('student_onboarding_profiles')
      .values({
        user_id: ids.trainee,
        squat_stance: 'low_bar',
        squat_1rm_kg: '180.00',
      })
      .execute();

    const detail = async (exerciseId: string) => {
      const response = await request(ctx.app)
        .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${exerciseId}`)
        .set(auth(ctx.coachToken));
      expect(response.status).toBe(200);
      return response.body as { e1rm: unknown; one_rm_reference: string | null };
    };

    expect(await detail(lowBarId)).toMatchObject({ e1rm: null, one_rm_reference: '180.00' });
    expect(await detail(pausedSquatId)).toMatchObject({ e1rm: null, one_rm_reference: null });

    await ctx.db
      .updateTable('student_onboarding_profiles')
      .set({ squat_stance: 'high_bar' })
      .where('user_id', '=', ids.trainee)
      .execute();
    expect(await detail(lowBarId)).toMatchObject({ e1rm: null, one_rm_reference: null });
  });

  async function scopedOverview() {
    const ctx = await makeContext();
    await addExercise(ctx, COMPETITION_SQUAT_ID, '竞技深蹲', 'squat');
    const ownedExercises = await addPlanExercise(ctx, COMPETITION_SQUAT_ID);
    const otherExercises = await addPlanExercise(ctx, COMPETITION_SQUAT_ID, ids.otherCoach);
    await ctx.db
      .insertInto('student_onboarding_profiles')
      .values({
        user_id: ids.trainee,
        squat_1rm_kg: '180.00',
        bench_1rm_kg: '120.00',
        deadlift_1rm_kg: '220.00',
      })
      .execute();
    await ctx.db
      .insertInto('set_logs')
      .values([
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(ownedExercises, 0),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-2),
          set_index: 0,
          weight_kg: '100.00',
          reps: 5,
          completed: true,
          failed: false,
          assumed: false,
          logged_at: atTenUtc(daysFromToday(-2)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(ownedExercises, 1),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-7),
          set_index: 0,
          weight_kg: '95.00',
          reps: 5,
          completed: true,
          failed: false,
          assumed: true,
          logged_at: atTenUtc(daysFromToday(-7)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(ownedExercises, 2),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-90),
          set_index: 0,
          weight_kg: '180.00',
          reps: 1,
          rpe: '10.0',
          completed: true,
          failed: false,
          assumed: false,
          logged_at: atTenUtc(daysFromToday(-90)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(otherExercises, 0),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-1),
          set_index: 0,
          weight_kg: '200.00',
          reps: 1,
          completed: true,
          failed: false,
          assumed: false,
          logged_at: atTenUtc(daysFromToday(-1)),
        },
      ])
      .execute();

    const response = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats`)
      .set(auth(ctx.coachToken));

    expect(response.status).toBe(200);
    await ctx.db.destroy();
    return response.body as Record<string, unknown>;
  }

  it('returns the overview scoped to an accepted coach bond and owned plan logs', async () => {
    const { tracking_daily: _daily, ...legacy } = await scopedOverview();
    expect(legacy).toEqual({
      exercises: [
        {
          exercise_id: COMPETITION_SQUAT_ID,
          name: '竞技深蹲',
          session_count: 3,
          last_logged_at: atTenUtc(daysFromToday(-2)).toISOString(),
        },
      ],
      one_rm: { squat: '180.00', bench: '120.00', deadlift: '220.00' },
      e1rm: {
        squat: {
          value: '116.67',
          computed_at: atTenUtc(daysFromToday(-2)).toISOString(),
        },
        bench: null,
        deadlift: null,
      },
      last_trained_at: atTenUtc(daysFromToday(-2)).toISOString(),
      recent_4w: { trained_days: 1, total_planned_days: 6, completion_rate: 0.1667 },
      e1rm_series: {
        squat: {
          points: [{ date: daysFromToday(-2), value: '116.67' }],
          trend: 'new',
        },
        bench: { points: [], trend: 'new' },
        deadlift: { points: [], trend: 'new' },
      },
      weekly_volume: [
        {
          week_start: weekStartMonday(daysFromToday(-2)),
          volume_kg: '500.00',
          avg_rpe: null,
          volume_by_family: {
            squat: '500.00',
            bench: '0.00',
            deadlift: '0.00',
            other: '0.00',
          },
        },
      ],
      weekly_family_metrics: {
        squat: [
          {
            week_start: weekStartMonday(daysFromToday(-2)),
            volume_kg: '500.00',
            avg_rpe: null,
            top_set_intensity: '85.7',
          },
        ],
        bench: [],
        deadlift: [],
      },
      intensity_distribution: {
        squat: { lt70: 0, b70_80: 0, b80_90: 1, gte90: 0 },
        bench: { lt70: 0, b70_80: 0, b80_90: 0, gte90: 0 },
        deadlift: { lt70: 0, b70_80: 0, b80_90: 0, gte90: 0 },
      },
      rep_distribution: {
        squat: repBuckets(5),
        bench: repBuckets(),
        deadlift: repBuckets(),
      },
    });
  });

  it('adds tracking_daily for all owned dates including backfills and excludes other coaches', async () => {
    const overview = await scopedOverview();
    expect(overview.tracking_daily).toEqual({
      squat: [
        expect.objectContaining({
          date: daysFromToday(-90),
          e1rm: { value: '180.00', backfilled: false },
          volume_real_kg: '180.00',
        }),
        expect.objectContaining({
          date: daysFromToday(-7),
          e1rm: { value: '110.83', backfilled: true },
          volume_backfilled_kg: '475.00',
        }),
        expect.objectContaining({
          date: daysFromToday(-2),
          e1rm: { value: '116.67', backfilled: false },
          volume_real_kg: '500.00',
        }),
      ],
      bench: [],
      deadlift: [],
    });
  });

  it('returns null overview e1RM values when the student has no logs', async () => {
    const ctx = await makeContext();

    const response = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats`)
      .set(auth(ctx.coachToken));

    expect(response.status).toBe(200);
    expect(response.body.e1rm).toEqual({ squat: null, bench: null, deadlift: null });
  });

  it('matches detail e1RM and excludes logs outside the student competition stance', async () => {
    const ctx = await makeContext();
    const lowBarSquatId = '74000000-0000-4000-8000-000000000001';
    const highBarSquatId = '74000000-0000-4000-8000-000000000002';
    const conventionalDeadliftId = '74000000-0000-4000-8000-000000000003';
    const sumoDeadliftId = '74000000-0000-4000-8000-000000000004';
    await addExercise(ctx, lowBarSquatId, '低杠位深蹲', 'squat', {
      isCompetitionLift: false,
      competitionStance: 'low_bar',
    });
    await addExercise(ctx, highBarSquatId, '高杠位深蹲', 'squat', {
      isCompetitionLift: false,
      competitionStance: 'high_bar',
    });
    await addExercise(ctx, conventionalDeadliftId, '传统硬拉', 'deadlift', {
      competitionStance: 'conventional',
    });
    await addExercise(ctx, sumoDeadliftId, '相扑硬拉', 'deadlift', {
      competitionStance: 'sumo',
    });
    const [lowBarPlanExercise] = await addPlanExercise(ctx, lowBarSquatId);
    const [highBarPlanExercise] = await addPlanExercise(ctx, highBarSquatId);
    const [conventionalPlanExercise] = await addPlanExercise(ctx, conventionalDeadliftId);
    const [sumoPlanExercise] = await addPlanExercise(ctx, sumoDeadliftId);
    if (
      lowBarPlanExercise === undefined ||
      highBarPlanExercise === undefined ||
      conventionalPlanExercise === undefined ||
      sumoPlanExercise === undefined
    ) {
      throw new Error('Missing plan exercise fixture');
    }
    await ctx.db
      .insertInto('student_onboarding_profiles')
      .values({
        user_id: ids.trainee,
        squat_stance: 'low_bar',
        deadlift_style: 'conventional',
      })
      .execute();
    await ctx.db
      .insertInto('set_logs')
      .values([
        {
          student_id: ids.trainee,
          plan_exercise_id: lowBarPlanExercise,
          exercise_id: lowBarSquatId,
          logged_date: daysFromToday(-2),
          set_index: 0,
          weight_kg: '100.00',
          reps: 5,
          rpe: '8.0',
          completed: true,
          logged_at: atTenUtc(daysFromToday(-2)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: highBarPlanExercise,
          exercise_id: highBarSquatId,
          logged_date: daysFromToday(-1),
          set_index: 0,
          weight_kg: '300.00',
          reps: 1,
          rpe: '10.0',
          completed: true,
          logged_at: atTenUtc(daysFromToday(-1)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: conventionalPlanExercise,
          exercise_id: conventionalDeadliftId,
          logged_date: daysFromToday(-2),
          set_index: 0,
          weight_kg: '180.00',
          reps: 3,
          rpe: '8.0',
          completed: true,
          logged_at: atTenUtc(daysFromToday(-2)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: sumoPlanExercise,
          exercise_id: sumoDeadliftId,
          logged_date: daysFromToday(-1),
          set_index: 0,
          weight_kg: '300.00',
          reps: 1,
          rpe: '10.0',
          completed: true,
          logged_at: atTenUtc(daysFromToday(-1)),
        },
      ])
      .execute();

    const overview = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats`)
      .set(auth(ctx.coachToken));
    const deadliftDetail = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${conventionalDeadliftId}`)
      .set(auth(ctx.coachToken));
    const mismatchedDetail = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${sumoDeadliftId}`)
      .set(auth(ctx.coachToken));

    expect(overview.status).toBe(200);
    expect(deadliftDetail.status).toBe(200);
    expect(mismatchedDetail.status).toBe(200);
    expect(overview.body.e1rm).toMatchObject({
      squat: { value: '123.30' },
      bench: null,
      deadlift: { value: '208.57' },
    });
    expect(overview.body.e1rm.deadlift.value).toBe(deadliftDetail.body.e1rm.value);
    expect(mismatchedDetail.body.e1rm).toBeNull();
  });

  it('anchors the family rolling window on the newest log across exercises', async () => {
    const ctx = await makeContext();
    // Two exercises resolving to the same deadlift family: the stale one holds a
    // stronger point, but it fell out of the family window once the newer
    // exercise logged. Detail keeps its own per-exercise anchor.
    const competitionDeadliftId = '75000000-0000-4000-8000-000000000001';
    const deadliftVariantId = '75000000-0000-4000-8000-000000000002';
    await addExercise(ctx, competitionDeadliftId, '传统硬拉', 'deadlift');
    await addExercise(ctx, deadliftVariantId, '暂停硬拉', 'deadlift');
    const [strongPlanExercise] = await addPlanExercise(ctx, competitionDeadliftId);
    const [recentPlanExercise] = await addPlanExercise(ctx, deadliftVariantId);
    if (strongPlanExercise === undefined || recentPlanExercise === undefined) {
      throw new Error('Missing plan exercise fixture');
    }
    await ctx.db
      .insertInto('set_logs')
      .values([
        {
          student_id: ids.trainee,
          plan_exercise_id: strongPlanExercise,
          exercise_id: competitionDeadliftId,
          logged_date: daysFromToday(-40),
          set_index: 0,
          weight_kg: '220.00',
          reps: 1,
          rpe: '9.0',
          completed: true,
          logged_at: atTenUtc(daysFromToday(-40)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: recentPlanExercise,
          exercise_id: deadliftVariantId,
          logged_date: daysFromToday(-1),
          set_index: 0,
          weight_kg: '180.00',
          reps: 3,
          rpe: '8.0',
          completed: true,
          logged_at: atTenUtc(daysFromToday(-1)),
        },
      ])
      .execute();

    const overview = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats`)
      .set(auth(ctx.coachToken));
    const staleDetail = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${competitionDeadliftId}`)
      .set(auth(ctx.coachToken));
    const recentDetail = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${deadliftVariantId}`)
      .set(auth(ctx.coachToken));

    expect(overview.status).toBe(200);
    // The family window is anchored on the newest family log, so the 40-day-old
    // 220kg point is out and the overview equals the recent exercise's detail…
    expect(overview.body.e1rm.deadlift).toEqual(recentDetail.body.e1rm);
    expect(overview.body.e1rm.deadlift).toEqual({
      value: recentDetail.body.e1rm.value,
      computed_at: atTenUtc(daysFromToday(-1)).toISOString(),
    });
    // …while the stale exercise's own detail still anchors on its own last log.
    expect(staleDetail.body.e1rm).toEqual({
      value: '230.37',
      computed_at: atTenUtc(daysFromToday(-40)).toISOString(),
    });
    expect(overview.body.e1rm.deadlift.value).not.toBe(staleDetail.body.e1rm.value);
  });

  it('returns PRs, five recent sessions, set-count buckets, e1RM, and video flags', async () => {
    const ctx = await makeContext();
    await addExercise(ctx, COMPETITION_SQUAT_ID, '竞技深蹲', 'squat');
    const planExerciseIds = await addPlanExercise(ctx, COMPETITION_SQUAT_ID);
    await ctx.db
      .insertInto('student_onboarding_profiles')
      .values({ user_id: ids.trainee, squat_1rm_kg: '180.00' })
      .execute();

    const rows = await ctx.db
      .insertInto('set_logs')
      .values([
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(planExerciseIds, 0),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-22),
          set_index: 0,
          weight_kg: '100.00',
          reps: 5,
          completed: true,
          failed: false,
          assumed: true,
          logged_at: atTenUtc(daysFromToday(-22)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(planExerciseIds, 1),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-7),
          set_index: 0,
          weight_kg: '95.00',
          reps: 5,
          rpe: '8.0',
          completed: true,
          failed: false,
          assumed: false,
          logged_at: atTenUtc(daysFromToday(-7)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(planExerciseIds, 1),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-7),
          set_index: 1,
          weight_kg: '90.00',
          reps: 5,
          rpe: '6.5',
          completed: true,
          failed: false,
          assumed: false,
          logged_at: atTenUtc(daysFromToday(-7), 5),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(planExerciseIds, 2),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-2),
          set_index: 0,
          weight_kg: '110.00',
          reps: 3,
          rpe: '9.0',
          completed: true,
          failed: false,
          assumed: false,
          e1rm_confidence: 'low',
          logged_at: atTenUtc(daysFromToday(-2)),
        },
      ])
      .returning(['id', 'logged_date'])
      .execute();
    const videoLog = itemAt(rows, 1);
    await ctx.db
      .insertInto('attachments')
      .values({
        owner_id: ids.trainee,
        kind: 'set_video',
        oss_key: 'stats/video.mp4',
        content_type: 'video/mp4',
        size_bytes: 100,
        set_log_id: videoLog.id,
        source_coach_id: ids.coach,
        part_count: 1,
        status: 'ready',
      })
      .execute();

    const response = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${COMPETITION_SQUAT_ID}`)
      .set(auth(ctx.coachToken));

    expect(response.status).toBe(200);
    expect(response.body.rep_prs).toEqual([
      {
        reps: 3,
        weight_kg: '110.00',
        logged_at: atTenUtc(daysFromToday(-2)).toISOString(),
        source: 'logged',
        to_failure: false,
      },
      {
        reps: 5,
        weight_kg: '100.00',
        logged_at: atTenUtc(daysFromToday(-22)).toISOString(),
        source: 'imported',
        to_failure: false,
      },
    ]);
    expect(response.body.recent_sessions).toHaveLength(3);
    expect(response.body.recent_sessions[1]).toMatchObject({
      date: daysFromToday(-7),
      sets: [
        expect.objectContaining({ set_index: 0, has_video: true, assumed: false }),
        expect.objectContaining({ set_index: 1, has_video: false, rpe: '6.5' }),
      ],
    });
    expect(response.body.by_set_count['1']).toHaveLength(2);
    expect(response.body.by_set_count['2']).toEqual([
      {
        date: daysFromToday(-7),
        set_count: 2,
        best_weight_kg: '95.00',
        total_reps: 10,
        completed_sets: 2,
      },
    ]);
    expect(response.body.e1rm).toEqual({
      value: '117.14',
      computed_at: atTenUtc(daysFromToday(-7)).toISOString(),
    });
    expect(response.body.one_rm_reference).toBe('180.00');
  });

  it('applies the deadlift rep ceiling and rejects unbound/non-coach callers', async () => {
    const ctx = await makeContext();
    await addExercise(ctx, COMPETITION_DEADLIFT_ID, '传统硬拉', 'deadlift');
    const planExerciseIds = await addPlanExercise(ctx, COMPETITION_DEADLIFT_ID);
    await ctx.db
      .insertInto('set_logs')
      .values({
        student_id: ids.trainee,
        plan_exercise_id: itemAt(planExerciseIds, 0),
        exercise_id: COMPETITION_DEADLIFT_ID,
        logged_date: daysFromToday(-2),
        set_index: 0,
        weight_kg: '150.00',
        reps: 6,
        rpe: '9.0',
        completed: true,
      })
      .execute();

    const detail = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${COMPETITION_DEADLIFT_ID}`)
      .set(auth(ctx.coachToken));
    const unbound = await request(ctx.app)
      .get(`/coach/students/${ids.otherStudent}/exercise-stats`)
      .set(auth(ctx.coachToken));
    const student = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats`)
      .set(auth(ctx.traineeToken));

    expect(detail.status).toBe(200);
    expect(detail.body.e1rm).toMatchObject({ value: '184.96' });
    expect(unbound.status).toBe(403);
    expect(unbound.body).toEqual({ error: 'AUTHORIZATION_FORBIDDEN' });
    expect(student.status).toBe(403);
    expect(student.body).toEqual({ error: 'AUTHORIZATION_FORBIDDEN' });
  });

  it('uses coach RPE before student RPE when taking the rolling e1RM max', async () => {
    const ctx = await makeContext();
    await addExercise(ctx, COMPETITION_SQUAT_ID, '竞技深蹲', 'squat');
    const planExerciseIds = await addPlanExercise(ctx, COMPETITION_SQUAT_ID);
    await ctx.db
      .insertInto('set_logs')
      .values([
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(planExerciseIds, 0),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-3),
          set_index: 0,
          weight_kg: '120.00',
          reps: 5,
          rpe: '6.0',
          completed: true,
          logged_at: atTenUtc(daysFromToday(-3)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(planExerciseIds, 1),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-2),
          set_index: 0,
          weight_kg: '140.00',
          reps: 5,
          rpe: null,
          completed: true,
          logged_at: atTenUtc(daysFromToday(-2)),
        },
        {
          student_id: ids.trainee,
          plan_exercise_id: itemAt(planExerciseIds, 2),
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: daysFromToday(-1),
          set_index: 0,
          weight_kg: '140.00',
          reps: 5,
          rpe: '6.0',
          coach_rpe: '8.0',
          completed: true,
          logged_at: atTenUtc(daysFromToday(-1)),
        },
      ])
      .execute();

    const response = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${COMPETITION_SQUAT_ID}`)
      .set(auth(ctx.coachToken));

    expect(response.status).toBe(200);
    expect(response.body.e1rm).toEqual({
      value: '172.63',
      computed_at: atTenUtc(daysFromToday(-1)).toISOString(),
    });
    expect(response.body.recent_sessions[0].sets[0].rpe).toBe('6.0');
  });

  it('keeps completed-plan logs in rep PRs and recent sessions', async () => {
    const ctx = await makeContext();
    await addExercise(ctx, COMPETITION_SQUAT_ID, '竞技深蹲', 'squat');
    const planExerciseIds = await addPlanExercise(ctx, COMPETITION_SQUAT_ID);
    const plan = await ctx.db
      .selectFrom('plans as p')
      .innerJoin('plan_days as pd', 'pd.plan_id', 'p.id')
      .innerJoin('plan_exercises as pe', 'pe.plan_day_id', 'pd.id')
      .select('p.id')
      .where('pe.id', '=', itemAt(planExerciseIds, 0))
      .executeTakeFirstOrThrow();
    await ctx.db
      .updateTable('plans')
      .set({ status: 'completed' })
      .where('id', '=', plan.id)
      .execute();
    await ctx.db
      .insertInto('set_logs')
      .values({
        student_id: ids.trainee,
        plan_exercise_id: itemAt(planExerciseIds, 0),
        exercise_id: COMPETITION_SQUAT_ID,
        logged_date: daysFromToday(-2),
        set_index: 0,
        weight_kg: '105.00',
        reps: 5,
        completed: true,
        logged_at: atTenUtc(daysFromToday(-2)),
      })
      .execute();

    const response = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats?exercise_id=${COMPETITION_SQUAT_ID}`)
      .set(auth(ctx.coachToken));

    expect(response.status).toBe(200);
    expect(response.body.rep_prs).toEqual([
      expect.objectContaining({ reps: 5, weight_kg: '105.00' }),
    ]);
    expect(response.body.recent_sessions).toEqual([
      expect.objectContaining({ date: daysFromToday(-2) }),
    ]);
  });

  it('counts completed-plan days in the recent four-week denominator', async () => {
    const ctx = await makeContext();
    await addExercise(ctx, COMPETITION_SQUAT_ID, '竞技深蹲', 'squat');
    const planExerciseIds = await addPlanExercise(ctx, COMPETITION_SQUAT_ID);
    const plan = await ctx.db
      .selectFrom('plans as p')
      .innerJoin('plan_days as pd', 'pd.plan_id', 'p.id')
      .innerJoin('plan_exercises as pe', 'pe.plan_day_id', 'pd.id')
      .select('p.id')
      .where('pe.id', '=', itemAt(planExerciseIds, 0))
      .executeTakeFirstOrThrow();
    await ctx.db
      .updateTable('plans')
      .set({ status: 'completed' })
      .where('id', '=', plan.id)
      .execute();

    const response = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats`)
      .set(auth(ctx.coachToken));

    expect(response.status).toBe(200);
    expect(response.body.recent_4w).toEqual({
      trained_days: 0,
      total_planned_days: 6,
      completion_rate: 0,
    });
  });
});

// Spec 051 keeps the existing HTTP seam and the legacy assertions above unchanged.
describe('spec 051 exercise history detail', () => {
  async function historyFixture() {
    const ctx = await makeContext();
    await addExercise(ctx, COMPETITION_SQUAT_ID, '竞技深蹲', 'squat');
    const planExerciseIds = await addPlanExercise(ctx, COMPETITION_SQUAT_ID);
    const detail = (query: Record<string, string | number> = {}) =>
      request(ctx.app)
        .get(`/coach/students/${ids.trainee}/exercise-stats`)
        .query({ exercise_id: COMPETITION_SQUAT_ID, ...query })
        .set(auth(ctx.coachToken));
    return { ctx, planExerciseIds, detail };
  }

  async function prescribe(ctx: TestContext, planExerciseId: string, reps: number[]) {
    await ctx.db
      .insertInto('plan_sets')
      .values(
        reps.map((targetReps, index) => ({
          plan_exercise_id: planExerciseId,
          set_number: index + 1,
          target_reps: targetReps,
          intensity_mode: 'weight' as const,
          target_value: '100.00',
          set_type: 'working' as const,
          rest_seconds: null,
        })),
      )
      .execute();
  }

  async function record(
    ctx: TestContext,
    planExerciseId: string,
    date: string,
    indices = [0],
    assumed = false,
  ) {
    return ctx.db
      .insertInto('set_logs')
      .values(
        indices.map((setIndex) => ({
          student_id: ids.trainee,
          plan_exercise_id: planExerciseId,
          exercise_id: COMPETITION_SQUAT_ID,
          logged_date: date,
          set_index: setIndex,
          weight_kg: '100.00',
          // Actual reps deliberately differ from the 3-rep prescription.
          reps: 2,
          rpe: '8.0',
          completed: true,
          failed: false,
          assumed,
          logged_at: atTenUtc(date, setIndex),
        })),
      )
      .returning(['id', 'set_index'])
      .execute();
  }

  // Spec 080 adds planned_sets to every filtered entry; pre-080 assertions compare the rest verbatim.
  type Entry = Record<string, unknown> & { sets: Record<string, unknown>[] };
  // Spec 080 adds filled_by to plan-aware entries' sets; legacy assertions compare without it.
  const withoutFill = (entries: Entry[]): Entry[] =>
    entries.map((entry) => ({ ...entry, sets: legacySets(entry.sets) }));
  const legacySets = (sets: Record<string, unknown>[]) =>
    sets.map(({ filled_by: _filled, ...set }) => set);
  const withoutPlanned = (entries: Entry[]) =>
    withoutFill(entries).map(({ planned_sets: _planned, ...rest }) => rest);

  const expectedSet = (setIndex: number, videoId: string | null = null) => ({
    to_failure: false,
    actual_rir: null,
    set_index: setIndex,
    weight_kg: '100.00',
    reps: 2,
    rpe: '8.0',
    completed: true,
    failed: false,
    assumed: false,
    has_video: videoId !== null,
    video_id: videoId,
  });

  describe('cancelled sets in exercise history', () => {
    async function cancelledSet(ctx: TestContext, planExerciseId: string, date = '2026-10-16') {
      const log = itemAt(await record(ctx, planExerciseId, date), 0);
      await ctx.db
        .updateTable('set_logs')
        .set({ completed: false, weight_kg: '170.00', reps: 8 })
        .where('id', '=', log.id)
        .execute();
      return log.id;
    }

    async function attachVideo(ctx: TestContext, logId: string) {
      return ctx.db
        .insertInto('attachments')
        .values({
          owner_id: ids.trainee,
          kind: 'set_video',
          oss_key: 'stats/cancelled.mp4',
          content_type: 'video/mp4',
          size_bytes: 100,
          set_log_id: logId,
          source_coach_id: ids.coach,
          part_count: 1,
          status: 'ready',
        })
        .returning('id')
        .executeTakeFirstOrThrow();
    }

    it('omits an entirely cancelled exercise on an unfinished day from all four views', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const exercise = itemAt(planExerciseIds, 0);
      await prescribe(ctx, exercise, [8]);
      await cancelledSet(ctx, exercise);

      const response = await detail({ sets: 1 });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        recent_sessions: [],
        recent_bricks: [],
        filtered_sessions: [],
        rep_prs: [],
        e1rm: null,
      });
      expect(response.body.by_set_count).toEqual({});
    });

    it('keeps the original index and prescription but counts only the remaining set', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const exercise = itemAt(planExerciseIds, 0);
      await prescribe(ctx, exercise, [8, 8]);
      await cancelledSet(ctx, exercise);
      await record(ctx, exercise, '2026-10-16', [1]);

      const response = await detail({ sets: 2, reps: 8 });

      expect(response.status).toBe(200);
      expect(response.body.recent_sessions).toEqual([
        { date: '2026-10-16', sets: [expectedSet(1)] },
      ]);
      for (const entries of [response.body.recent_bricks, response.body.filtered_sessions]) {
        expect(entries).toMatchObject([
          { prescribed: { sets: 2, reps: 8 }, sets: [expectedSet(1)] },
        ]);
        expect(entries[0].planned_sets).toHaveLength(2);
      }
      expect(response.body.by_set_count).toEqual({
        '1': [
          {
            date: '2026-10-16',
            set_count: 1,
            best_weight_kg: '100.00',
            total_reps: 2,
            completed_sets: 1,
          },
        ],
      });
    });

    it('keeps missed sets only for the completed plan day even on the same date', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const finished = itemAt(planExerciseIds, 0);
      for (const exercise of [finished, itemAt(planExerciseIds, 1)]) {
        await prescribe(ctx, exercise, [8]);
        await cancelledSet(ctx, exercise);
      }
      const { plan_day_id } = await ctx.db
        .selectFrom('plan_exercises')
        .select('plan_day_id')
        .where('id', '=', finished)
        .executeTakeFirstOrThrow();
      await ctx.db
        .insertInto('plan_day_completions')
        .values({ plan_day_id, student_id: ids.trainee, source: 'manual' })
        .execute();

      const response = await detail({ sets: 1 });

      expect(response.status).toBe(200);
      const sets = [{ set_index: 0, completed: false, weight_kg: '170.00', reps: 8 }];
      expect(response.body.recent_sessions).toMatchObject([{ sets }]);
      for (const entries of [response.body.recent_bricks, response.body.filtered_sessions]) {
        expect(entries).toMatchObject([{ plan_exercise_id: finished, sets }]);
      }
      expect(response.body.by_set_count['1']).toMatchObject([{ completed_sets: 0, total_reps: 8 }]);
    });

    it('retains video, failed and system-filled sets on an unfinished day', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const exercise = itemAt(planExerciseIds, 0);
      await prescribe(ctx, exercise, [8, 8, 8]);
      const video = await attachVideo(ctx, await cancelledSet(ctx, exercise));
      const rows = await record(ctx, exercise, '2026-10-16', [1, 2]);
      await ctx.db
        .updateTable('set_logs')
        .set({ completed: false, failed: true })
        .where('id', '=', itemAt(rows, 0).id)
        .execute();
      await ctx.db
        .updateTable('set_logs')
        .set({ completed: false, filled_by: 'hold', assumed: true })
        .where('id', '=', itemAt(rows, 1).id)
        .execute();

      const response = await detail({ sets: 3 });

      expect(response.status).toBe(200);
      for (const key of ['recent_sessions', 'recent_bricks', 'filtered_sessions']) {
        expect(response.body[key]).toMatchObject([
          {
            sets: [
              { set_index: 0, has_video: true, video_id: video.id },
              { set_index: 1, failed: true },
              { set_index: 2, assumed: true },
            ],
          },
        ]);
      }
      expect(response.body.by_set_count['3']).toMatchObject([{ completed_sets: 0 }]);
    });

    it('excludes a log detached by a prescription edit even if a video arrives later', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const exercise = itemAt(planExerciseIds, 0);
      await prescribe(ctx, exercise, [8]);
      const id = await cancelledSet(ctx, exercise);
      const set = await ctx.db
        .selectFrom('plan_sets')
        .select('id')
        .where('plan_exercise_id', '=', exercise)
        .executeTakeFirstOrThrow();
      const edit = await request(ctx.app)
        .patch(`/plans/sets/${set.id}`)
        .set(auth(ctx.coachToken))
        .send({ target_value: '150' });
      expect(edit.status).toBe(200);
      expect(
        await ctx.db
          .selectFrom('set_logs')
          .select('plan_exercise_id')
          .where('id', '=', id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ plan_exercise_id: null });
      await attachVideo(ctx, id);

      const response = await detail({ sets: 1 });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        recent_sessions: [],
        recent_bricks: [],
        filtered_sessions: [],
      });
      expect(response.body.by_set_count).toEqual({});
    });

    it('skips the newest cancellation before taking five sessions and three per count', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const dates = ['2026-10-15', '2026-10-14', '2026-10-13', '2026-10-12', '2026-10-11'];
      for (const [index, exercise] of planExerciseIds.entries()) {
        await prescribe(ctx, exercise, [8]);
        if (index === 0) await cancelledSet(ctx, exercise);
        else await record(ctx, exercise, itemAt(dates, index - 1));
      }

      const response = await detail({ sets: 1 });

      expect(response.status).toBe(200);
      for (const key of ['recent_sessions', 'recent_bricks', 'filtered_sessions']) {
        expect(response.body[key]).toMatchObject(dates.map((date) => ({ date })));
      }
      expect(response.body.by_set_count['1']).toMatchObject(
        dates.slice(0, 3).map((date) => ({ date })),
      );
    });
  });

  it('preserves the complete legacy detail response except for video_id without sets', async () => {
    const { ctx, planExerciseIds, detail } = await historyFixture();
    await record(ctx, itemAt(planExerciseIds, 0), '2026-10-16', [0], true);

    const response = await detail();

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      rep_prs: [
        {
          reps: 2,
          weight_kg: '100.00',
          logged_at: '2026-10-16T10:00:00.000Z',
          source: 'imported',
          to_failure: false,
        },
      ],
      recent_sessions: [{ date: '2026-10-16', sets: [{ ...expectedSet(0), assumed: true }] }],
      // Spec 080: additive field only; every legacy field above and below is unchanged.
      recent_bricks: [
        {
          date: '2026-10-16',
          plan_exercise_id: itemAt(planExerciseIds, 0),
          prescribed: null,
          planned_sets: [],
          sets: [{ ...expectedSet(0), assumed: true, filled_by: null }],
        },
      ],
      by_set_count: {
        '1': [
          {
            date: '2026-10-16',
            set_count: 1,
            best_weight_kg: '100.00',
            total_reps: 2,
            completed_sets: 1,
          },
        ],
      },
      e1rm: null,
      one_rm_reference: null,
    });
  });

  it('returns only the latest owned ready set video and null for other attachments', async () => {
    const { ctx, planExerciseIds, detail } = await historyFixture();
    const rows = await record(ctx, itemAt(planExerciseIds, 0), '2026-10-16', [0, 1, 2, 3, 4]);
    const attachments = await ctx.db
      .insertInto('attachments')
      .values(
        [
          { index: 0, owner: ids.trainee, kind: 'set_video', status: 'ready', day: 17 },
          { index: 0, owner: ids.trainee, kind: 'set_video', status: 'ready', day: 16 },
          { index: 0, owner: ids.trainee, kind: 'set_video', status: 'uploading', day: 18 },
          { index: 1, owner: ids.otherStudent, kind: 'set_video', status: 'ready', day: 18 },
          { index: 2, owner: ids.trainee, kind: 'set_video', status: 'uploading', day: 18 },
          { index: 3, owner: ids.trainee, kind: 'chat_image', status: 'ready', day: 18 },
        ].map((value, index) => ({
          owner_id: value.owner,
          kind: value.kind as 'set_video' | 'chat_image',
          status: value.status as 'ready' | 'uploading',
          set_log_id: itemAt(rows, value.index).id,
          source_coach_id: ids.coach,
          oss_key: `spec051/video-${String(index)}`,
          content_type: value.kind === 'chat_image' ? 'image/jpeg' : 'video/mp4',
          size_bytes: 100,
          part_count: 1,
          created_at: atTenUtc(`2026-10-${String(value.day)}`),
        })),
      )
      .returning('id')
      .execute();

    const response = await detail();

    expect(response.status).toBe(200);
    expect(response.body.recent_sessions).toEqual([
      {
        date: '2026-10-16',
        sets: [
          expectedSet(0, itemAt(attachments, 0).id),
          expectedSet(1),
          expectedSet(2),
          expectedSet(3),
          expectedSet(4),
        ],
      },
    ]);
  });

  it('separates same-day top and backoff rows by prescribed sets and reps', async () => {
    const { ctx, planExerciseIds, detail } = await historyFixture();
    const top = itemAt(planExerciseIds, 0);
    const backoff = itemAt(planExerciseIds, 1);
    const topRow = await ctx.db
      .selectFrom('plan_exercises')
      .select('plan_day_id')
      .where('id', '=', top)
      .executeTakeFirstOrThrow();
    await ctx.db
      .updateTable('plan_exercises')
      .set({ plan_day_id: topRow.plan_day_id, sort_order: 1 })
      .where('id', '=', backoff)
      .execute();
    await prescribe(ctx, top, [3]);
    await prescribe(ctx, backoff, [3, 3, 3]);
    await record(ctx, top, '2026-10-16');
    await record(ctx, backoff, '2026-10-16', [2, 0]);

    const backoffResponse = await detail({ sets: 3, reps: 3 });
    const topResponse = await detail({ sets: 1 });

    expect(backoffResponse.status).toBe(200);
    expect(topResponse.status).toBe(200);
    expect(withoutPlanned(backoffResponse.body.filtered_sessions)).toEqual([
      {
        date: '2026-10-16',
        plan_exercise_id: backoff,
        prescribed: { sets: 3, reps: 3 },
        sets: [expectedSet(0), expectedSet(2)],
      },
    ]);
    expect(withoutPlanned(topResponse.body.filtered_sessions)).toEqual([
      {
        date: '2026-10-16',
        plan_exercise_id: top,
        prescribed: { sets: 1, reps: 3 },
        sets: [expectedSet(0)],
      },
    ]);
    const { filtered_sessions: filtered, ...legacyFields } = backoffResponse.body;
    expect(filtered).toHaveLength(1);
    expect(legacyFields).toEqual((await detail()).body);
  });

  it('matches mixed prescribed reps by sets alone and returns no match with reps', async () => {
    const { ctx, planExerciseIds, detail } = await historyFixture();
    const planExerciseId = itemAt(planExerciseIds, 0);
    await prescribe(ctx, planExerciseId, [5, 3, 1]);
    await record(ctx, planExerciseId, '2026-10-16');

    const bySets = await detail({ sets: 3 });
    const bySetsAndReps = await detail({ sets: 3, reps: 3 });

    expect(bySets.status).toBe(200);
    expect(withoutPlanned(bySets.body.filtered_sessions)).toEqual([
      {
        date: '2026-10-16',
        plan_exercise_id: planExerciseId,
        prescribed: { sets: 3, reps: null },
        sets: [expectedSet(0)],
      },
    ]);
    expect(bySetsAndReps.status).toBe(200);
    expect(withoutPlanned(bySetsAndReps.body.filtered_sessions)).toEqual([]);
  });

  it('returns the newest five matching row-date records ordered by logged_date', async () => {
    const { ctx, planExerciseIds, detail } = await historyFixture();
    const planExerciseId = itemAt(planExerciseIds, 0);
    await prescribe(ctx, planExerciseId, [3, 3, 3]);
    const dates = [
      '2026-10-14',
      '2026-10-11',
      '2026-10-16',
      '2026-10-12',
      '2026-10-15',
      '2026-10-13',
    ];
    // The same prescription row can have different sets logged on different dates.
    for (const [setIndex, date] of dates.entries()) {
      await record(ctx, planExerciseId, date, [setIndex]);
    }
    // A backdated log is uploaded last; ordering must use the training date.
    await ctx.db
      .updateTable('set_logs')
      .set({ logged_at: atTenUtc('2026-10-19') })
      .where('logged_date', '=', '2026-10-11')
      .execute();

    const response = await detail({ sets: 3, reps: 3 });

    expect(response.status).toBe(200);
    expect(withoutPlanned(response.body.filtered_sessions)).toEqual(
      [
        { date: '2026-10-16', setIndex: 2 },
        { date: '2026-10-15', setIndex: 4 },
        { date: '2026-10-14', setIndex: 0 },
        { date: '2026-10-13', setIndex: 5 },
        { date: '2026-10-12', setIndex: 3 },
      ].map(({ date, setIndex }) => ({
        date,
        plan_exercise_id: planExerciseId,
        prescribed: { sets: 3, reps: 3 },
        sets: [expectedSet(setIndex)],
      })),
    );
  });

  it('includes extra sets and their videos without changing the prescribed count', async () => {
    const { ctx, planExerciseIds, detail } = await historyFixture();
    const planExerciseId = itemAt(planExerciseIds, 0);
    await prescribe(ctx, planExerciseId, [3, 3, 3]);
    const rows = await record(ctx, planExerciseId, '2026-10-16', [3, 1, 0, 2]);
    const video = await ctx.db
      .insertInto('attachments')
      .values({
        owner_id: ids.trainee,
        kind: 'set_video',
        status: 'ready',
        set_log_id: itemAt(rows, 0).id,
        source_coach_id: ids.coach,
        oss_key: 'spec051/extra-set.mp4',
        content_type: 'video/mp4',
        size_bytes: 100,
        part_count: 1,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    const response = await detail({ sets: 3, reps: 3 });

    expect(response.status).toBe(200);
    expect(withoutPlanned(response.body.filtered_sessions)).toEqual([
      {
        date: '2026-10-16',
        plan_exercise_id: planExerciseId,
        prescribed: { sets: 3, reps: 3 },
        sets: [expectedSet(0), expectedSet(1), expectedSet(2), expectedSet(3, video.id)],
      },
    ]);
    expect(legacySets(response.body.filtered_sessions[0].sets)).toEqual(
      response.body.recent_sessions[0].sets,
    );
    const noMatch = await detail({ sets: 4 });
    expect(noMatch.status).toBe(200);
    expect(withoutPlanned(noMatch.body.filtered_sessions)).toEqual([]);
  });

  it('ignores valid reps without sets and omits filtered_sessions', async () => {
    const { ctx, planExerciseIds, detail } = await historyFixture();
    await record(ctx, itemAt(planExerciseIds, 0), '2026-10-16');
    const withoutFilters = await detail();
    const withReps = await detail({ reps: 3 });

    expect(withReps.status).toBe(200);
    expect(withReps.body).toEqual(withoutFilters.body);
    expect(withReps.body).not.toHaveProperty('filtered_sessions');
  });

  it.each([
    { sets: 0 },
    { sets: 'abc' },
    { sets: 21 },
    { sets: -1 },
    { sets: 1.5 },
    { sets: '' },
    { reps: 999 },
    { sets: 3, reps: 999 },
    { sets: 3, reps: 0 },
    { sets: 3, reps: 1.5 },
    { sets: 3, reps: 'abc' },
    { sets: 3, reps: '' },
  ])('rejects invalid filters %j with 400', async (query) => {
    const { detail } = await historyFixture();
    const response = await detail(query);
    expect(response.status).toBe(400);
  });

  it.each([
    { sets: 1, reps: 1 },
    { sets: 20, reps: 50 },
  ])(
    'accepts inclusive filter boundaries %j and returns an empty list without logs',
    async (query) => {
      const { detail } = await historyFixture();
      const response = await detail(query);
      expect(response.status).toBe(200);
      expect(withoutPlanned(response.body.filtered_sessions)).toEqual([]);
    },
  );

  // Spec 080: recent_bricks = one plan exercise on one training day, with planned_sets.
  describe('spec 080 recent bricks', () => {
    async function sameDay(ctx: TestContext, planExerciseIds: string[]) {
      const top = itemAt(planExerciseIds, 0);
      const backoff = itemAt(planExerciseIds, 1);
      const topRow = await ctx.db
        .selectFrom('plan_exercises')
        .select('plan_day_id')
        .where('id', '=', top)
        .executeTakeFirstOrThrow();
      await ctx.db
        .updateTable('plan_exercises')
        .set({ plan_day_id: topRow.plan_day_id, sort_order: 1 })
        .where('id', '=', backoff)
        .execute();
      return { top, backoff, dayId: topRow.plan_day_id };
    }

    async function prescribeRpe(ctx: TestContext, planExerciseId: string, rpe: string[]) {
      await ctx.db
        .insertInto('plan_sets')
        .values(
          rpe.map((targetRpe, index) => ({
            plan_exercise_id: planExerciseId,
            set_number: index + 1,
            target_reps: 3,
            intensity_mode: 'rpe' as const,
            target_value: targetRpe,
            load_mode: 'rpe' as const,
            target_rpe: targetRpe,
            set_type: 'working' as const,
            rest_seconds: null,
          })),
        )
        .execute();
    }

    async function treeSets(ctx: TestContext, planExerciseId: string) {
      const plan = await ctx.db
        .selectFrom('plan_exercises as pe')
        .innerJoin('plan_days as pd', 'pd.id', 'pe.plan_day_id')
        .select('pd.plan_id')
        .where('pe.id', '=', planExerciseId)
        .executeTakeFirstOrThrow();
      const tree = await request(ctx.app).get(`/plans/${plan.plan_id}`).set(auth(ctx.coachToken));
      expect(tree.status).toBe(200);
      const exercise = (
        tree.body.days as { exercises: { id: string; sets: Record<string, unknown>[] }[] }[]
      )
        .flatMap((day) => day.exercises)
        .find((row) => row.id === planExerciseId);
      return (exercise?.sets ?? []).map(({ filled_by: _filled, ...set }) => set);
    }

    it('splits same-day blocks of one exercise into separate bricks in day order', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const { top, backoff } = await sameDay(ctx, planExerciseIds);
      await prescribeRpe(ctx, top, ['8.5']);
      await prescribe(ctx, backoff, [3, 3, 3]);
      // The later block is logged first; brick order must follow the day, not logged_at.
      await record(ctx, backoff, '2026-10-16', [2, 0]);
      await record(ctx, top, '2026-10-16');
      await ctx.db
        .updateTable('set_logs')
        .set({ logged_at: atTenUtc('2026-10-16', 30) })
        .where('plan_exercise_id', '=', backoff)
        .execute();
      // A set of the same block logged on an earlier date (set_logs are keyed per slot).
      await record(ctx, top, '2026-10-09', [1]);

      const response = await detail();

      expect(response.status).toBe(200);
      expect(withoutFill(response.body.recent_bricks)).toEqual([
        {
          date: '2026-10-16',
          plan_exercise_id: top,
          prescribed: { sets: 1, reps: 3 },
          planned_sets: await treeSets(ctx, top),
          sets: [expectedSet(0)],
        },
        {
          date: '2026-10-16',
          plan_exercise_id: backoff,
          prescribed: { sets: 3, reps: 3 },
          planned_sets: await treeSets(ctx, backoff),
          sets: [expectedSet(0), expectedSet(2)],
        },
        {
          date: '2026-10-09',
          plan_exercise_id: top,
          prescribed: { sets: 1, reps: 3 },
          planned_sets: await treeSets(ctx, top),
          sets: [expectedSet(1)],
        },
      ]);
      // recent_sessions keeps merging by date exactly as before.
      expect(response.body.recent_sessions).toEqual([
        { date: '2026-10-16', sets: [expectedSet(0), expectedSet(0), expectedSet(2)] },
        { date: '2026-10-09', sets: [expectedSet(1)] },
      ]);
    });

    it('returns planned_sets by set_number with the plan read field names', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const { top, backoff } = await sameDay(ctx, planExerciseIds);
      await prescribeRpe(ctx, top, ['8.5', '9.0']);
      await prescribe(ctx, backoff, [5, 3, 1]);
      await ctx.db
        .updateTable('plan_sets')
        .set({ target_reps_max: 6 })
        .where('plan_exercise_id', '=', backoff)
        .where('set_number', '=', 1)
        .execute();
      await record(ctx, top, '2026-10-16', [0, 1]);
      await record(ctx, backoff, '2026-10-16', [0, 1, 2]);

      const response = await detail();

      expect(response.status).toBe(200);
      const [rpeBrick, weightBrick] = response.body.recent_bricks as {
        planned_sets: Record<string, unknown>[];
      }[];
      expect(rpeBrick?.planned_sets).toEqual(await treeSets(ctx, top));
      expect(weightBrick?.planned_sets).toEqual(await treeSets(ctx, backoff));
      expect(rpeBrick?.planned_sets.map((set) => [set.set_number, set.target_rpe])).toEqual([
        [1, '8.5'],
        [2, '9.0'],
      ]);
      expect(
        weightBrick?.planned_sets.map((set) => [
          set.set_number,
          set.target_reps,
          set.target_reps_max,
          set.target_weight,
        ]),
      ).toEqual([
        [1, 5, 6, '100.00'],
        [2, 3, null, '100.00'],
        [3, 1, null, '100.00'],
      ]);
      for (const key of [
        'set_number',
        'target_reps',
        'target_reps_max',
        'intensity_mode',
        'target_value',
        'target_rpe',
        'rir_target',
        'target_pct',
        'pct_anchor',
        'load_mode',
        'target_weight',
        'weight_low',
        'weight_high',
      ]) {
        expect(weightBrick?.planned_sets[0]).toHaveProperty(key);
      }
    });

    it('keeps extra sets in sets only and gives student-added rows no plan', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const planned = itemAt(planExerciseIds, 0);
      const added = itemAt(planExerciseIds, 1);
      await prescribe(ctx, planned, [3, 3, 3]);
      await record(ctx, planned, '2026-10-16', [3, 1, 0, 2]);
      await record(ctx, added, '2026-10-15', [0, 1]);

      const response = await detail();

      expect(response.status).toBe(200);
      expect(withoutFill(response.body.recent_bricks)).toEqual([
        {
          date: '2026-10-16',
          plan_exercise_id: planned,
          prescribed: { sets: 3, reps: 3 },
          planned_sets: await treeSets(ctx, planned),
          sets: [expectedSet(0), expectedSet(1), expectedSet(2), expectedSet(3)],
        },
        {
          date: '2026-10-15',
          plan_exercise_id: added,
          prescribed: null,
          planned_sets: [],
          sets: [expectedSet(0), expectedSet(1)],
        },
      ]);
      expect(response.body.recent_bricks[0].planned_sets).toHaveLength(3);
    });

    it('returns the newest five bricks and an empty list without logs', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const empty = await detail();
      expect(empty.status).toBe(200);
      expect(empty.body.recent_bricks).toEqual([]);

      const planExerciseId = itemAt(planExerciseIds, 0);
      for (const [setIndex, date] of [
        '2026-10-14',
        '2026-10-11',
        '2026-10-16',
        '2026-10-12',
        '2026-10-15',
        '2026-10-13',
      ].entries()) {
        await record(ctx, planExerciseId, date, [setIndex]);
      }

      const response = await detail();

      expect(response.status).toBe(200);
      expect(
        (response.body.recent_bricks as { date: string }[]).map((brick) => brick.date),
      ).toEqual(['2026-10-16', '2026-10-15', '2026-10-14', '2026-10-13', '2026-10-12']);
    });

    it('adds planned_sets to filtered_sessions and leaves the rest unchanged', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const { top, backoff } = await sameDay(ctx, planExerciseIds);
      await prescribe(ctx, top, [3]);
      await prescribe(ctx, backoff, [3, 3, 3]);
      await record(ctx, top, '2026-10-16');
      await record(ctx, backoff, '2026-10-16', [2, 0]);

      const response = await detail({ sets: 3, reps: 3 });

      expect(response.status).toBe(200);
      expect(withoutFill(response.body.filtered_sessions)).toEqual([
        {
          date: '2026-10-16',
          plan_exercise_id: backoff,
          prescribed: { sets: 3, reps: 3 },
          planned_sets: await treeSets(ctx, backoff),
          sets: [expectedSet(0), expectedSet(2)],
        },
      ]);
      const brick = (
        response.body.recent_bricks as { plan_exercise_id: string; planned_sets: unknown }[]
      ).find((row) => row.plan_exercise_id === backoff);
      expect(brick?.planned_sets).toEqual(response.body.filtered_sessions[0].planned_sets);
    });

    it('marks system-filled sets on bricks and filtered entries only', async () => {
      const { ctx, planExerciseIds, detail } = await historyFixture();
      const planExerciseId = itemAt(planExerciseIds, 0);
      await prescribe(ctx, planExerciseId, [3, 3]);
      await record(ctx, planExerciseId, '2026-10-16', [0, 1]);
      await ctx.db
        .updateTable('set_logs')
        .set({ filled_by: 'hold', assumed: true })
        .where('plan_exercise_id', '=', planExerciseId)
        .where('set_index', '=', 1)
        .execute();

      const response = await detail({ sets: 2 });

      expect(response.status).toBe(200);
      for (const entry of [response.body.recent_bricks[0], response.body.filtered_sessions[0]]) {
        expect(entry.sets.map((set: { filled_by: string | null }) => set.filled_by)).toEqual([
          null,
          'hold',
        ]);
      }
      expect(response.body.recent_sessions[0].sets[1]).not.toHaveProperty('filled_by');
    });

    it('applies set-weight caps to actual sets only and never to planned weights', async () => {
      const { ctx, planExerciseIds } = await historyFixture();
      const planExerciseId = itemAt(planExerciseIds, 0);
      await prescribe(ctx, planExerciseId, [3, 3]);
      await record(ctx, planExerciseId, '2026-10-16', [0, 1]);
      await ctx.db
        .updateTable('set_logs')
        .set({ weight_kg: null })
        .where('set_index', '=', 1)
        .execute();
      const fetchWith = (caps?: string) => {
        const call = request(ctx.app)
          .get(`/coach/students/${ids.trainee}/exercise-stats`)
          .query({ exercise_id: COMPETITION_SQUAT_ID, sets: 2 })
          .set(auth(ctx.coachToken));
        return caps === undefined ? call : call.set('x-meetpr-caps', caps);
      };

      const legacy = await fetchWith();
      const nullable = await fetchWith('set-weight-nullable');

      expect(legacy.status).toBe(200);
      expect(nullable.status).toBe(200);
      expect(legacy.body.recent_sessions[0].sets[1].weight_kg).toBe('0');
      expect(nullable.body.recent_sessions[0].sets[1].weight_kg).toBeNull();
      for (const body of [legacy.body, nullable.body]) {
        expect(legacySets(body.recent_bricks[0].sets)).toEqual(body.recent_sessions[0].sets);
        expect(legacySets(body.filtered_sessions[0].sets)).toEqual(body.recent_sessions[0].sets);
        expect(body.recent_bricks[0].planned_sets).toEqual(await treeSets(ctx, planExerciseId));
        expect(body.filtered_sessions[0].planned_sets).toEqual(await treeSets(ctx, planExerciseId));
      }
    });
  });
});

describe('spec 053 adopted exercise statistics', () => {
  it('merges official and sibling alias histories without crossing coach/student scope', async () => {
    const ctx = await makeContext();
    const aliasA = '53000000-0000-4000-8000-000000000001';
    const aliasB = '53000000-0000-4000-8000-000000000002';
    await addExercise(ctx, COMPETITION_SQUAT_ID, 'Official Squat', 'squat');
    for (const alias of [aliasA, aliasB]) {
      await addExercise(ctx, alias, 'Coach Alias', 'bench', { isCompetitionLift: false });
      await ctx.db
        .updateTable('exercises')
        .set({
          created_by_coach_id: ids.coach,
          canonical_exercise_id: COMPETITION_SQUAT_ID,
          adopted_at: new Date(),
        })
        .where('id', '=', alias)
        .execute();
    }
    for (const [index, exerciseId] of [COMPETITION_SQUAT_ID, aliasA, aliasB].entries()) {
      const rows = await addPlanExercise(ctx, exerciseId);
      await ctx.db
        .insertInto('set_logs')
        .values({
          student_id: ids.trainee,
          plan_exercise_id: itemAt(rows, 0),
          exercise_id: exerciseId,
          logged_date: daysFromToday(index === 0 ? -1 : -2),
          set_index: 0,
          weight_kg: String(100 + index * 10),
          reps: 5,
          rpe: '8',
          completed: true,
          logged_at: atTenUtc(daysFromToday(index === 0 ? -1 : -2)),
        })
        .execute();
    }
    const foreignRows = await addPlanExercise(ctx, aliasA, ids.otherCoach);
    await ctx.db
      .insertInto('set_logs')
      .values({
        student_id: ids.trainee,
        plan_exercise_id: itemAt(foreignRows, 0),
        exercise_id: aliasA,
        logged_date: daysFromToday(-1),
        set_index: 0,
        weight_kg: '999',
        reps: 5,
        completed: true,
        logged_at: atTenUtc(daysFromToday(-1)),
      })
      .execute();
    const detail = async (exerciseId: string) => {
      const response = await request(ctx.app)
        .get(`/coach/students/${ids.trainee}/exercise-stats`)
        .query({ exercise_id: exerciseId })
        .set(auth(ctx.coachToken));
      expect(response.status).toBe(200);
      return response.body as Record<string, unknown>;
    };
    const official = await detail(COMPETITION_SQUAT_ID);
    expect(official.rep_prs).toEqual([expect.objectContaining({ reps: 5, weight_kg: '120.00' })]);
    expect(official.recent_sessions).toHaveLength(2);
    expect(official.recent_sessions).toEqual([
      expect.objectContaining({ sets: expect.any(Array) }),
      expect.objectContaining({
        sets: expect.arrayContaining([
          expect.objectContaining({ weight_kg: '110.00' }),
          expect.objectContaining({ weight_kg: '120.00' }),
        ]),
      }),
    ]);
    expect(await detail(aliasA)).toEqual(official);
    expect(await detail(aliasB)).toEqual(official);
    const overview = await request(ctx.app)
      .get(`/coach/students/${ids.trainee}/exercise-stats`)
      .set(auth(ctx.coachToken));
    expect(overview.status).toBe(200);
    expect(overview.body.exercises).toEqual([
      {
        exercise_id: COMPETITION_SQUAT_ID,
        name: 'Official Squat',
        session_count: 2,
        last_logged_at: atTenUtc(daysFromToday(-1)).toISOString(),
      },
    ]);
    await ctx.db.destroy();
  });
});

it('SPEC 068: two warm-ups leave four prescribed sets e1RM, PR and volume unchanged', async () => {
  const ctx = await makeContext();
  const plan = await createPublishedPlan(ctx);
  await ctx.db
    .insertInto('plan_sets')
    .values(
      [2, 3, 4].map((set_number) => ({
        plan_exercise_id: plan.planExerciseId,
        set_number,
        target_reps: 5,
        intensity_mode: 'weight' as const,
        target_value: '100',
        set_type: 'working' as const,
      })),
    )
    .execute();
  const write = (set_index: number, is_warmup = false) =>
    warmupRequest(ctx.app)
      .post('/sets/log')
      .set(auth(ctx.traineeToken))
      .send({
        plan_exercise_id: plan.planExerciseId,
        logged_date: daysFromToday(0),
        set_index,
        weight_kg: is_warmup ? '500' : '100',
        reps: 5,
        rpe: 8,
        completed: true,
        is_warmup,
      });
  for (let index = 0; index < 4; index++) expect((await write(index)).status).toBe(201);
  const stats = async () => {
    const results: unknown[] = [];
    for (const query of ['', `?exercise_id=${ids.exercise}`]) {
      const response = await warmupRequest(ctx.app)
        .get(`/coach/students/${ids.trainee}/exercise-stats${query}`)
        .set(auth(ctx.coachToken));
      expect(response.status).toBe(200);
      results.push(response.body);
    }
    return results;
  };
  const before = await stats();
  expect(before[0]).toMatchObject({
    exercises: [expect.any(Object)],
    e1rm: { squat: expect.any(Object) },
  });
  for (let index = 4; index < 6; index++) expect((await write(index, true)).status).toBe(201);
  expect(await stats()).toEqual(before);
});
