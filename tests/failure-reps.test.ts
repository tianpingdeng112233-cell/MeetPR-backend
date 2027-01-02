import { expect, it, onTestFinished, vi } from 'vitest';
import { auth, createPublishedPlan, ids, makeContext } from './helpers/studentActions';
import { supertestApp } from './helpers/supertest';

const student = '/students/' + ids.trainee;
const stats = '/coach' + student + '/exercise-stats';

async function fixture() {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-05-15T10:00:00Z') });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const ctx = await makeContext(undefined, { config: { DAY_COMPLETION_V2_ENABLED: true } });
  onTestFinished(() => ctx.db.destroy());
  const plan = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plan_sets')
    .set({ set_type: 'failed', target_reps: 1 })
    .where('plan_exercise_id', '=', plan.planExerciseId)
    .execute();
  const api = supertestApp(ctx.app);
  const coach = auth(ctx.coachToken);
  const trainee = auth(ctx.traineeToken);
  const log = (set_index: number, reps: number, weight_kg = '150') =>
    api
      .post('/sets/log')
      .set(trainee)
      .send({
        plan_exercise_id: plan.planExerciseId,
        set_index,
        reps,
        weight_kg,
        rpe: '10',
        completed: true,
      })
      .expect(201);
  const detail = () => api.get(stats).set(coach).query({ exercise_id: ids.exercise }).expect(200);
  return { ctx, plan, api, coach, trainee, log, detail };
}

it('updates zero reps in place without awarding a rep PR, e1RM or actual-weight record for zero', async () => {
  const { ctx, api, coach, log, detail } = await fixture();
  await ctx.db
    .insertInto('student_onboarding_profiles')
    .values({ user_id: ids.trainee, squat_1rm_kg: '100' })
    .execute();
  const records = async () => {
    const res = await api
      .get('/coach' + student + '/events')
      .set(coach)
      .expect(200);
    const events = res.body.events as { event_type: string }[];
    return events.filter((event) => event.event_type === 'pr_e1rm');
  };
  const first = await log(0, 0);
  expect.soft((await detail()).body).toMatchObject({
    rep_prs: [],
    e1rm: null,
    recent_sessions: [{ sets: [{ reps: 0, completed: true }] }],
  });
  expect.soft(await records()).toEqual([]);

  // A zero must not raise the baseline for a lighter, successful lift either.
  const extra = await log(1, 3, '120');
  expect.soft(await records()).toMatchObject([{ payload: { set_log_id: extra.body.id } }]);
  expect((await log(0, 12)).body.id).toBe(first.body.id);
  expect((await detail()).body).toMatchObject({
    rep_prs: [{ reps: 3 }, { reps: 12 }],
    recent_sessions: [{ sets: [{ reps: 12 }, { reps: 3 }] }],
  });
});

it('marks actual sets, rep PRs and all-failure prescriptions without changing planned sets', async () => {
  const { api, coach, log } = await fixture();
  await log(0, 1);
  await log(1, 0);
  const res = await api
    .get(stats)
    .set(coach)
    .query({ exercise_id: ids.exercise, sets: 1, reps: 1 })
    .expect(200);
  const sets = [
    { set_index: 0, reps: 1, to_failure: true },
    { set_index: 1, reps: 0, to_failure: true },
  ];
  const block = { prescribed: { sets: 1, reps: 1, to_failure: true }, sets };
  expect(res.body).toMatchObject({
    recent_sessions: [{ sets }],
    recent_bricks: [block],
    filtered_sessions: [block],
    rep_prs: [{ reps: 1, to_failure: true }],
  });
  const planned = res.body.recent_bricks[0].planned_sets[0];
  expect(planned.set_type).toBe('failed');
  expect(planned).not.toHaveProperty('to_failure');
});

it('keeps explicit zero and assumed one distinct for completed days and marks both kinds of top set', async () => {
  const { ctx, api, plan, trainee, coach, log } = await fixture();
  const prescription = {
    plan_exercise_id: plan.planExerciseId,
    target_reps: 1,
    intensity_mode: 'weight' as const,
    target_value: '100',
    set_type: 'failed' as const,
    rest_seconds: null,
  };
  await ctx.db
    .insertInto('plan_sets')
    .values([
      { ...prescription, set_number: 5 },
      { ...prescription, set_number: 3 },
    ])
    .execute();
  await log(0, 0);
  await api
    .post('/plans/days/' + plan.dayId + '/complete')
    .set(trainee)
    .send({
      fill: [{ plan_exercise_id: plan.planExerciseId, set_index: 1, weight_kg: '125', reps: 0 }],
      fill_remaining: true,
    })
    .expect(200);
  const res = await api
    .get(student + '/sets?from=2026-05-15&to=2026-05-16')
    .set(trainee)
    .expect(200);
  expect(res.body.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        set_index: 1,
        reps: 0,
        assumed: true,
        completed: true,
        to_failure: true,
      }),
      expect.objectContaining({
        set_index: 2,
        reps: 1,
        assumed: true,
        completed: true,
        to_failure: true,
      }),
    ]),
  );
  const overview = await api.get(stats).set(coach).expect(200);
  expect(overview.body.tracking_daily.squat).toMatchObject([
    {
      top_real: { reps: 0, to_failure: true },
      top_backfilled: { reps: 0, to_failure: true },
    },
  ]);
});

it('keeps the prescribed placeholder for history imported by the coach', async () => {
  const { api, coach, plan } = await fixture();
  await api
    .post('/plans/' + plan.planId + '/imported-history')
    .set(coach)
    .send({ confirm: true })
    .expect(200);
  const res = await api
    .get(student + '/sets?from=2026-05-01&to=2026-05-02')
    .set(coach)
    .expect(200);
  expect(res.body.logs).toMatchObject([
    { reps: 1, assumed: true, completed: true, to_failure: true },
  ]);
});

async function mixedSets() {
  const setup = await fixture();
  const { ctx, plan, api, trainee, log } = setup;
  const base = {
    plan_exercise_id: plan.planExerciseId,
    target_reps: 1,
    intensity_mode: 'weight' as const,
    target_value: '100',
    rest_seconds: null,
  };
  await ctx.db
    .updateTable('plan_sets')
    .set({ set_type: 'working' })
    .where('plan_exercise_id', '=', plan.planExerciseId)
    .execute();
  await ctx.db
    .insertInto('plan_sets')
    .values([
      { ...base, set_number: 8, set_type: 'failed' },
      { ...base, set_number: 4, set_type: 'amrap' },
    ])
    .execute();
  const results = [
    { set_index: 0, reps: 1, to_failure: false },
    { set_index: 1, reps: 1, to_failure: false },
    { set_index: 2, reps: 0, to_failure: true },
    { set_index: 3, reps: 1, to_failure: true },
  ];
  const expected = [];
  for (const set of results) {
    const res = await log(set.set_index, set.reps);
    expected.push({ ...set, id: res.body.id as string });
  }
  const added = await api
    .post('/sets/log')
    .set(trainee)
    .send({
      exercise_id: ids.exercise,
      plan_day_id: plan.dayId,
      set_index: 0,
      reps: 2,
      weight_kg: '75',
      logged_date: '2026-05-15',
      completed: true,
    })
    .expect(201);
  expected.push({ id: added.body.id as string, set_index: 0, reps: 2, to_failure: false });
  return { ...setup, expected, results };
}

it('uses sorted positions for gaps, repeats the last type for extras and leaves added exercises unmarked', async () => {
  const { api, coach, trainee, expected, results, detail } = await mixedSets();
  const history = (await detail()).body;
  expect(history.recent_sessions).toMatchObject([{ sets: results }]);
  expect(history.recent_bricks[0].prescribed).toEqual({ sets: 3, reps: 1 });
  for (const headers of [coach, trainee]) {
    const res = await api
      .get(student + '/sets?from=2026-05-15&to=2026-05-16&scope=all')
      .set(headers)
      .expect(200);
    expect(res.body.logs).toHaveLength(expected.length);
    for (const row of expected) expect(res.body.logs).toContainEqual(expect.objectContaining(row));
  }
});

it('uses the video log’s prescription for both viewers on the video wall and in feedback', async () => {
  const { ctx, plan, api, coach, trainee, expected } = await mixedSets();
  const videos = [];
  for (const { id, ...set } of expected) {
    const video = await ctx.db
      .insertInto('attachments')
      .values({
        owner_id: ids.trainee,
        kind: 'set_video',
        oss_key: 'test/' + id,
        content_type: 'video/mp4',
        size_bytes: 1024,
        part_count: 1,
        status: 'ready',
        set_log_id: id,
        source_plan_id: plan.planId,
        source_coach_id: ids.coach,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await ctx.db
      .insertInto('feedback')
      .values({
        student_id: ids.trainee,
        coach_id: ids.coach,
        video_id: video.id,
        text: 'Review',
      })
      .execute();
    videos.push(expect.objectContaining({ id: video.id, ...set }));
  }
  for (const headers of [coach, trainee]) {
    const wall = await api
      .get(student + '/videos')
      .set(headers)
      .expect(200);
    const feedback = await api
      .get(student + '/feedback')
      .set(headers)
      .expect(200);
    expect.soft(wall.body.videos).toEqual(expect.arrayContaining(videos));
    expect
      .soft(feedback.body.items.map((item: { video: unknown }) => item.video))
      .toEqual(expect.arrayContaining(videos));
  }
});

it('suggests weight only for the working set when both targets match the same prior log', async () => {
  const { ctx, api, trainee, plan } = await fixture();
  const history = await createPublishedPlan(ctx);
  await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      exercise_id: ids.exercise,
      plan_exercise_id: history.planExerciseId,
      set_index: 0,
      weight_kg: '125',
      reps: 1,
      rpe: '8',
      completed: true,
      logged_date: '2026-05-14',
    })
    .execute();
  const target = { intensity_mode: 'rpe' as const, target_value: '8' };
  await ctx.db
    .updateTable('plan_sets')
    .set(target)
    .where('plan_exercise_id', '=', plan.planExerciseId)
    .execute();
  const working = await ctx.db
    .insertInto('plan_sets')
    .values({
      ...target,
      plan_exercise_id: plan.planExerciseId,
      set_number: 2,
      target_reps: 1,
      set_type: 'working',
      rest_seconds: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const res = await api
    .get(student + '/plan-days/' + plan.dayId + '/weight-suggestions')
    .set(trainee)
    .expect(200);
  expect(res.body.suggestions).toMatchObject([{ plan_set_id: working.id, weight_kg: '125.00' }]);
});
