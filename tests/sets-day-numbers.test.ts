import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  auth,
  createPublishedPlan,
  ids,
  makeContext,
  signToken,
  type TestContext,
} from './helpers/studentActions';
import { supertestApp } from './helpers/supertest';

const path = `/students/${ids.trainee}/sets?from=2026-05-15&to=2026-05-16`;
const result = {
  logged_date: '2026-05-15',
  set_index: 1,
  weight_kg: '100.00',
  reps: 5,
  completed: true,
};

describe('student set history', () => {
  let ctx: TestContext;
  beforeEach(async () => {
    ctx = await makeContext();
  });
  afterEach(async () => {
    await ctx.db.destroy();
  });

  it('uses the student plan sequence even when only one day has logs', async () => {
    const { planId, planExerciseId } = await createPublishedPlan(ctx);
    const week = {
      plan_id: planId,
      week_number: 4,
      sort_order: 0,
      is_rest: false,
      is_placeholder: false,
    };
    const deleted = '30000000-0000-4000-8000-000000000000';
    const target = 'a0000000-0000-4000-8000-000000000000';
    // StudentPlanSequence.dayNumbers / weekDayOrdinals: Thu 9…, Thu a…, Thu 1…. Rest never reaches the apps.
    await ctx.db
      .insertInto('plan_days')
      .values([
        { ...week, id: target, day_of_week: 4, sort_order: 2 },
        { ...week, id: '10000000-0000-4000-8000-000000000000', day_of_week: 4, sort_order: 10 },
        { ...week, id: '90000000-0000-4000-8000-000000000000', day_of_week: 4, sort_order: 2 },
        { ...week, id: deleted, day_of_week: 3 },
        {
          ...week,
          id: '20000000-0000-4000-8000-000000000000',
          day_of_week: 2,
          sort_order: 99,
          is_rest: true,
        },
        {
          ...week,
          id: '40000000-0000-4000-8000-000000000000',
          day_of_week: 1,
          is_placeholder: true,
        },
      ])
      .execute();
    await ctx.db.deleteFrom('plan_days').where('id', '=', deleted).execute();
    await ctx.db
      .updateTable('plan_exercises')
      .set({ plan_day_id: target })
      .where('id', '=', planExerciseId)
      .execute();
    await ctx.db
      .insertInto('set_logs')
      .values({
        ...result,
        student_id: ids.trainee,
        exercise_id: ids.exercise,
        plan_exercise_id: planExerciseId,
      })
      .execute();

    const res = await supertestApp(ctx.app)
      .get(path + '&scope=all')
      .set(auth(ctx.traineeToken));
    expect(res.status).toBe(200);
    expect(res.body.logs).toMatchObject([
      {
        plan_exercise_id: planExerciseId,
        plan_day_id: null,
        plan_week_number: 4,
        plan_day_number: 2,
      },
    ]);

    // The number must not change when the student loses access to the plan.
    const plan = await supertestApp(ctx.app).get(`/plans/${planId}`).set(auth(ctx.traineeToken));
    expect(plan.status).toBe(200);
    const days = (plan.body.days as { id: string; week_number: number }[]).filter(
      (day) => day.week_number === 4,
    );
    expect(days.findIndex((day) => day.id === target) + 1).toBe(2);
  });

  it('keeps numbers after unbinding and pausing, and preserves unlinked logs', async () => {
    const old = await createPublishedPlan(ctx, ids.otherCoach);
    const paused = await createPublishedPlan(ctx);
    await ctx.db
      .updateTable('bind_requests')
      .set({ status: 'ended', ended_at: new Date() })
      .where('coach_id', '=', ids.otherCoach)
      .execute();
    await ctx.db
      .updateTable('plans')
      .set({ status: 'paused' })
      .where('id', '=', paused.planId)
      .execute();
    await ctx.db
      .updateTable('plan_days')
      .set({ day_of_week: 5 })
      .where('id', '=', paused.dayId)
      .execute();
    await ctx.db
      .insertInto('plan_days')
      .values({ plan_id: paused.planId, week_number: 1, day_of_week: 3 })
      .execute();
    const log = { ...result, exercise_id: ids.exercise, student_id: ids.trainee };
    await ctx.db
      .insertInto('set_logs')
      .values([
        {
          ...log,
          plan_exercise_id: old.planExerciseId,
          plan_day_id: null,
          adhoc: false,
          set_index: 1,
        },
        {
          ...log,
          plan_exercise_id: paused.planExerciseId,
          plan_day_id: null,
          adhoc: false,
          set_index: 2,
        },
        { ...log, plan_exercise_id: null, plan_day_id: paused.dayId, adhoc: true, set_index: 3 },
        { ...log, plan_exercise_id: null, plan_day_id: null, adhoc: true, set_index: 4 },
        { ...log, plan_exercise_id: null, plan_day_id: null, adhoc: false, set_index: 5 },
      ])
      .execute();

    const res = await supertestApp(ctx.app)
      .get(path + '&scope=all')
      .set(auth(ctx.traineeToken));
    expect(res.status).toBe(200);
    expect(res.body.logs).toHaveLength(5);
    expect(res.body.logs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          set_index: 1,
          plan_week_number: 1,
          plan_day_number: 1,
          plan_session_id: old.dayId,
        }),
        expect.objectContaining({
          set_index: 2,
          plan_week_number: 1,
          plan_day_number: 2,
          plan_session_id: paused.dayId,
        }),
        expect.objectContaining({
          set_index: 3,
          plan_week_number: 1,
          plan_day_number: 2,
          plan_session_id: paused.dayId,
        }),
        expect.objectContaining({
          set_index: 4,
          plan_week_number: null,
          plan_day_number: null,
          plan_session_id: null,
        }),
        expect.objectContaining({ set_index: 5, plan_week_number: null, plan_day_number: null }),
      ]),
    );
  });

  it('adds only the day number and day id to the student’s own all-scope response', async () => {
    const api = supertestApp(ctx.app);
    const { planExerciseId, dayId } = await createPublishedPlan(ctx);
    const saved = await api
      .post('/sets/log')
      .set(auth(ctx.traineeToken))
      .send({ ...result, plan_exercise_id: planExerciseId });
    expect(saved.status).toBe(201);
    expect(saved.body).toEqual({ id: expect.any(String), logged_at: expect.any(String) });
    const legacy = {
      id: saved.body.id,
      student_id: ids.trainee,
      plan_exercise_id: planExerciseId,
      plan_day_id: null,
      exercise_id: ids.exercise,
      set_index: 1,
      weight_kg: '100.00',
      reps: 5,
      to_failure: false,
      rpe: null,
      actual_rir: null,
      coach_rpe: null,
      completed: true,
      failed: false,
      filled_by: null,
      assumed: false,
      adhoc: false,
      is_warmup: false,
      logged_date: result.logged_date,
      logged_at: saved.body.logged_at,
    };
    const owner = { ...legacy, ready_video_id: null };
    for (const suffix of ['', '&scope=plan']) {
      const res = await api.get(path + suffix).set(auth(ctx.traineeToken));
      expect(res.text).toBe(JSON.stringify({ logs: [owner] }));
    }
    for (const scope of ['plan', 'all']) {
      const res = await api.get(path + '&scope=' + scope).set(auth(ctx.coachToken));
      expect(res.body).toEqual({ logs: [legacy] });
    }
    const all = await api.get(path + '&scope=all').set(auth(ctx.traineeToken));
    expect(all.body).toEqual({
      logs: [{ ...owner, plan_week_number: 1, plan_day_number: 1, plan_session_id: dayId }],
    });
    const other = await api.get(path + '&scope=all').set(auth(ctx.otherStudentToken));
    expect(other.status).toBe(403);
  });

  it('keeps the original shape even if a coach reads their own records', async () => {
    await ctx.db
      .insertInto('set_logs')
      .values({
        ...result,
        student_id: ids.coach,
        exercise_id: ids.exercise,
        plan_exercise_id: null,
        adhoc: true,
      })
      .execute();
    const res = await supertestApp(ctx.app)
      .get(path.replace(ids.trainee, ids.coach) + '&scope=all')
      .set(auth(ctx.coachToken));
    expect(res.body.logs).toHaveLength(1);
    expect(res.body.logs[0]).not.toHaveProperty('plan_week_number');
    expect(res.body.logs[0]).not.toHaveProperty('plan_day_number');
  });

  it('remembers the history picker once per user alongside the existing intro', async () => {
    const api = supertestApp(ctx.app);
    const mark = (key: string) => api.put('/me/intros/' + key).set(auth(ctx.traineeToken));
    expect((await mark('student_history_picker')).status).toBe(204);
    expect((await mark('student_history_picker')).status).toBe(204);
    expect((await mark('student_week_dates')).status).toBe(204);
    expect((await mark('student_history_picker_other')).status).toBe(400);
    const read = (token: string) => api.get('/me/intros').set(auth(token));
    expect((await read(ctx.traineeToken)).body).toEqual({
      seen: ['student_history_picker', 'student_week_dates'],
    });
    expect((await read(ctx.otherStudentToken)).body).toEqual({ seen: [] });
  });

  it('remembers valid coach web intros once per coach and rejects other keys', async () => {
    const api = supertestApp(ctx.app);
    const mark = (key: string) => api.put('/me/intros/' + key).set(auth(ctx.coachToken));
    const longest = 'coach_web_' + 'a'.repeat(40);
    for (const key of ['coach_web_', 'coach_web_A', 'coach_web_a-b', longest + 'a', 'other']) {
      await mark(key).expect(400);
    }
    for (const key of ['coach_web_x', 'coach_web_x', 'coach_web_v2_new', longest]) {
      await mark(key).expect(204);
    }
    const read = (token: string) => api.get('/me/intros').set(auth(token)).expect(200);
    expect((await read(ctx.coachToken)).body.seen).toEqual([
      longest,
      'coach_web_v2_new',
      'coach_web_x',
    ]);
    expect((await read(ctx.otherCoachToken)).body.seen).toEqual([]);
  });

  it('rejects coach web intros for non-coaches and preserves their response bytes', async () => {
    const api = supertestApp(ctx.app);
    await ctx.db
      .updateTable('users')
      .set({ role: 'admin' })
      .where('id', '=', ids.otherStudent)
      .execute();
    const admin = signToken(ids.otherStudent, 'admin');
    for (const token of [ctx.traineeToken, ctx.selfTrainStudentToken, admin]) {
      await api.put('/me/intros/coach_web_new').set(auth(token)).expect(400);
      await api.get('/me/intros').set(auth(token)).expect(200, '{"seen":[]}');
      await api.put('/me/intros/student_week_dates').set(auth(token)).expect(204);
      await api.get('/me/intros').set(auth(token)).expect(200, '{"seen":["student_week_dates"]}');
    }
  });

  it('returns the coach registration timestamp even before any intro is seen', async () => {
    const registered = '2025-04-01T23:45:06.789Z';
    await ctx.db
      .updateTable('users')
      .set({ created_at: new Date(registered) })
      .where('id', '=', ids.coach)
      .execute();
    const api = supertestApp(ctx.app);
    const read = () => api.get('/me/intros').set(auth(ctx.coachToken)).expect(200);
    expect((await read()).body).toEqual({ seen: [], registered_at: registered });
    await api.put('/me/intros/coach_web_x').set(auth(ctx.coachToken)).expect(204);
    expect((await read()).body).toEqual({ seen: ['coach_web_x'], registered_at: registered });
  });

  it('limits each coach to 200 web intros while allowing retries and existing intro keys', async () => {
    await ctx.db
      .insertInto('user_intro_views')
      .values(
        Array.from({ length: 199 }, (_, i) => ({
          user_id: ids.coach,
          intro_key: 'coach_web_' + String(i),
        })),
      )
      .execute();
    const api = supertestApp(ctx.app);
    const mark = (key: string, token = ctx.coachToken) =>
      api.put('/me/intros/' + key).set(auth(token));
    await mark('coach_web_extra', ctx.otherCoachToken).expect(204);
    await mark('student_week_dates').expect(204);
    const first = 'coach_web_last';
    const second = 'coach_web_extra';
    const [a, b] = await Promise.all([mark(first), mark(second)]);
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([204, 409]);
    const [winner, rejected] = a.status === 204 ? [first, second] : [second, first];
    await mark(rejected).expect(409, { error: 'INTRO_LIMIT' });
    await mark(winner).expect(204);
    await mark('student_history_picker').expect(204);
    const { body } = await api.get('/me/intros').set(auth(ctx.coachToken)).expect(200);
    expect(body.seen).toHaveLength(202);
    expect(body.seen).toContain(winner);
    expect(body.seen).not.toContain(rejected);
  });

  it('keeps the same latest ready video in both scopes for a self-training student', async () => {
    const plan = await createPublishedPlan(ctx, ids.coach, ids.selfTrainStudent);
    const { id } = await ctx.db
      .insertInto('set_logs')
      .values({
        ...result,
        student_id: ids.selfTrainStudent,
        exercise_id: ids.exercise,
        plan_exercise_id: plan.planExerciseId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const video = {
      set_log_id: id,
      owner_id: ids.selfTrainStudent,
      kind: 'set_video',
      status: 'ready',
      content_type: 'video/mp4',
      size_bytes: 123,
      part_count: 1,
      created_at: new Date('2026-05-16T00:00:00Z'),
    } as const;
    const latest = '90000000-0000-4000-8000-000000000000';
    await ctx.db
      .insertInto('attachments')
      .values([
        { ...video, oss_key: 'first', id: '10000000-0000-4000-8000-000000000000' },
        { ...video, oss_key: 'latest', id: latest },
        {
          ...video,
          oss_key: 'old',
          id: 'a0000000-0000-4000-8000-000000000000',
          created_at: new Date('2026-05-15T00:00:00Z'),
        },
      ])
      .execute();
    const api = supertestApp(ctx.app);
    const read = (scope: string) =>
      api
        .get(path.replace(ids.trainee, ids.selfTrainStudent) + '&scope=' + scope)
        .set(auth(ctx.selfTrainStudentToken));
    const legacy = await read('plan');
    expect(legacy.body.logs).toMatchObject([{ id, ready_video_id: latest }]);
    const all = await read('all');
    expect(all.body.logs).toEqual([
      {
        ...legacy.body.logs[0],
        plan_week_number: 1,
        plan_day_number: 1,
        plan_session_id: plan.dayId,
      },
    ]);
  });
});
