import { afterEach, beforeEach, expect, it } from 'vitest';
import { request } from '../helpers/inMemoryRequest';
import pino from 'pino';
import { createApp } from '../../src/app';
import {
  auth,
  config,
  createPublishedPlan,
  ids,
  makeContext,
  signToken,
  type TestContext,
} from '../helpers/studentActions';

let ctx: TestContext;
beforeEach(async () => {
  ctx = await makeContext(undefined, {
    config: { STUDENT_WEEK_DATES_ENABLED: true, COACH_PLAN_SHIFT_ENABLED: true },
  });
});
afterEach(async () => {
  await ctx.db.destroy();
});

function readIntros(token: string) {
  return request(ctx.app).get('/me/intros').set(auth(token));
}
function markIntro(key: string) {
  return request(ctx.app)
    .put('/me/intros/' + key)
    .set(auth(ctx.traineeToken));
}

it('remembers only whitelisted intros across sessions for the same user', async () => {
  expect((await readIntros(ctx.traineeToken)).body).toEqual({ seen: [] });
  expect((await markIntro('other')).status).toBe(400);
  expect((await markIntro('student_week_dates')).status).toBe(204);
  expect((await markIntro('student_week_dates')).status).toBe(204);
  expect((await readIntros(signToken(ids.trainee, 'coached_student'))).body).toEqual({
    seen: ['student_week_dates'],
  });
  expect((await readIntros(ctx.otherStudentToken)).body).toEqual({ seen: [] });
});

it('remembers any numbered app update without a backend release', async () => {
  for (const key of ['student_update_1', 'student_update_1', 'student_update_9999'])
    expect((await markIntro(key)).status).toBe(204);
  for (const suffix of ['0', '01', '10000', '1a', '-1', '1.5', ''])
    expect((await markIntro('student_update_' + suffix)).status, suffix).toBe(400);
  expect((await markIntro('Student_update_1')).status).toBe(400);
  expect((await markIntro('student_week_dates')).status).toBe(204);
  expect((await readIntros(ctx.traineeToken)).body).toEqual({
    seen: ['student_update_1', 'student_update_9999', 'student_week_dates'],
  });
  expect((await readIntros(ctx.otherStudentToken)).body).toEqual({ seen: [] });
});

it('tracks the calendar intro independently of the week dates and history picker intros', async () => {
  expect((await markIntro('student_week_dates')).status).toBe(204);
  expect((await readIntros(ctx.traineeToken)).body).toEqual({ seen: ['student_week_dates'] });

  expect((await markIntro('student_date_calendar')).status).toBe(204);
  expect((await markIntro('student_date_calendar')).status).toBe(204);
  expect((await markIntro('student_date_calendars')).status).toBe(400);
  expect((await readIntros(ctx.traineeToken)).body).toEqual({
    seen: ['student_date_calendar', 'student_week_dates'],
  });

  expect((await markIntro('student_history_picker')).status).toBe(204);
  expect((await readIntros(ctx.traineeToken)).body).toEqual({
    seen: ['student_date_calendar', 'student_history_picker', 'student_week_dates'],
  });
  expect((await readIntros(ctx.otherStudentToken)).body).toEqual({ seen: [] });
});

function detail(planId: string, token = ctx.traineeToken) {
  return request(ctx.app)
    .get('/plans/' + planId)
    .set(auth(token));
}
function move(day_id: string, from_date: string, to_date: string) {
  return { day_id, from_date, to_date };
}
function put(planId: string, days: ReturnType<typeof move>[], token = ctx.traineeToken, week = 1) {
  return request(ctx.app)
    .put(`/plans/${planId}/weeks/${String(week)}/dates`)
    .set(auth(token))
    .send({ days });
}
it('limits options to student training weeks and avoids newly overlapping another published plan', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const next = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plans')
    .set({ start_date: '2026-05-04' })
    .where('id', '=', next.planId)
    .execute();
  await ctx.db
    .insertInto('plan_days')
    .values([
      { plan_id: planId, week_number: 2, day_of_week: 1, is_placeholder: true, is_rest: false },
      { plan_id: planId, week_number: 3, day_of_week: 1, is_placeholder: false, is_rest: true },
    ])
    .execute();
  expect((await detail(planId)).body).toMatchObject({
    week_date_options: [{ week_number: 1, dates: ['2026-05-01', '2026-05-02', '2026-05-03'] }],
    days: [{ id: dayId, coach_date: null, shifted_to_date: null }],
  });
  expect((await detail(planId, ctx.coachToken)).body).not.toHaveProperty('week_date_options');
  await ctx.db
    .insertInto('plan_day_completions')
    .values({ plan_day_id: dayId, student_id: ids.trainee, source: 'manual' })
    .execute();
  expect((await detail(planId)).body.week_date_options).toEqual([]);
});

it('moves past unfinished days, retries without writing, and removes the last move on return', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const days = [move(dayId, '2026-05-01', '2026-05-04')];
  const first = await put(planId, days);
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  expect(first.body).toEqual({
    week_number: 1,
    days: [{ day_id: dayId, date: '2026-05-04', coach_date: '2026-05-01' }],
    week_date_options: (await detail(planId)).body.week_date_options,
  });
  const batches = () => ctx.db.selectFrom('plan_shift_batches').selectAll().execute();
  const stored = await batches();
  expect(stored).toMatchObject([
    { kind: 'student_week', actor_role: 'coached_student', offset_days: 1 },
  ]);
  expect((await put(planId, days)).body).toEqual(first.body);
  expect(await batches()).toEqual(stored);
  for (const token of [ctx.traineeToken, ctx.coachToken]) {
    expect((await detail(planId, token)).body).toMatchObject({
      days: [{ shifted_to_date: '2026-05-04', coach_date: '2026-05-01' }],
      total_shift_days: 0,
      latest_shift: null,
      latest_shift_created_at: null,
    });
  }
  expect((await put(planId, [move(dayId, '2026-05-04', '2026-05-01')])).body.days).toEqual([
    { day_id: dayId, date: '2026-05-01', coach_date: null },
  ]);
  expect(await batches()).toEqual([]);
  expect(await ctx.db.selectFrom('plan_day_shifts').selectAll().execute()).toEqual([]);
});

it('preserves D order only among unfinished days and rejects collisions with completed days', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plans')
    .set({ start_date: '2026-05-04' })
    .where('id', '=', planId)
    .execute();
  const add = (day_of_week: number) =>
    ctx.db
      .insertInto('plan_days')
      .values({ plan_id: planId, week_number: 1, day_of_week })
      .returning('id')
      .executeTakeFirstOrThrow();
  const { id: d2 } = await add(3);
  const { id: d3 } = await add(5);
  await ctx.db
    .insertInto('plan_day_completions')
    .values({ plan_day_id: dayId, student_id: ids.trainee, source: 'manual' })
    .execute();
  expect((await put(planId, [move(dayId, '2026-05-04', '2026-05-05')])).body.error).toBe(
    'DAY_COMPLETED',
  );
  for (const target of ['2026-05-09', '2026-05-04', '2026-05-08', '2026-05-11']) {
    expect((await put(planId, [move(d2, '2026-05-06', target)])).body.error).toBe(
      'DATE_NOT_ALLOWED',
    );
  }
  expect((await put(planId, [move(d2, '2026-05-06', '2026-05-07')])).body.days[1]).toEqual({
    day_id: d2,
    date: '2026-05-07',
    coach_date: '2026-05-06',
  });
  const both = await put(planId, [
    move(d3, '2026-05-08', '2026-05-09'),
    move(d2, '2026-05-07', '2026-05-08'),
  ]);
  expect(both.body.days).toEqual([
    { day_id: dayId, date: '2026-05-04', coach_date: null },
    { day_id: d2, date: '2026-05-08', coach_date: '2026-05-06' },
    { day_id: d3, date: '2026-05-09', coach_date: '2026-05-08' },
  ]);
  const back = await put(planId, [move(d2, '2026-05-08', '2026-05-06')]);
  expect(back.body.days[2]).toEqual(both.body.days[2]);
  expect((await detail(planId)).body.days[2].coach_date).toBe('2026-05-08');
});

function shift(planId: string, anchor_date: string, offset_days = 1) {
  return request(ctx.app)
    .post('/plans/' + planId + '/shift')
    .set(auth(ctx.coachToken))
    .send({ anchor_date, offset_days });
}
function undo(planId: string) {
  return request(ctx.app)
    .delete('/plans/' + planId + '/shift')
    .set(auth(ctx.coachToken));
}
it('keeps moves on rejected coach actions and calculates successful shifts from coach dates', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const check = async (
    shifted_to_date: string | null,
    coach_date: string | null,
    total_shift_days: number,
  ) => {
    const response = await detail(planId);
    expect(response.body).toMatchObject({
      days: [{ shifted_to_date, coach_date }],
      total_shift_days,
    });
    return {
      latest_shift: response.body.latest_shift,
      latest_shift_created_at: response.body.latest_shift_created_at,
    };
  };
  expect((await put(planId, [move(dayId, '2026-05-01', '2026-05-03')])).status).toBe(200);
  expect((await undo(planId)).body.error).toBe('NO_ACTIVE_SHIFT');
  await check('2026-05-03', '2026-05-01', 0);
  expect((await shift(planId, '2026-05-02')).body.error).toBe('SHIFT_NO_TARGET_DAYS');
  await check('2026-05-03', '2026-05-01', 0);
  expect((await shift(planId, '2026-05-01')).body.shifted_days).toEqual([
    { day_id: dayId, shifted_to_date: '2026-05-02' },
  ]);
  const before = await check('2026-05-02', null, 1);
  expect((await put(planId, [move(dayId, '2026-05-03', '2026-05-04')])).body.error).toBe(
    'WEEK_DATES_CHANGED',
  );
  expect((await put(planId, [move(dayId, '2026-05-02', '2026-05-04')])).status).toBe(200);
  const after = await check('2026-05-04', '2026-05-02', 1);
  expect(after.latest_shift).toEqual(before.latest_shift);
  expect(after.latest_shift_created_at).toEqual(before.latest_shift_created_at);
  expect((await shift(planId, '2026-05-02')).status).toBe(201);
  await check('2026-05-03', null, 2);
  expect((await undo(planId)).status).toBe(204);
  await check('2026-05-02', null, 1);
  expect((await put(planId, [move(dayId, '2026-05-02', '2026-05-04')])).status).toBe(200);
  expect((await undo(planId)).status).toBe(204);
  await check(null, null, 0);
  expect(await ctx.db.selectFrom('plan_shift_batches').selectAll().execute()).toEqual([]);
});

it.each(['position', 'start', 'batch start', 'anchor'])(
  'keeps content edits and clears the plan on %s changes',
  async (kind) => {
    const { planId, dayId, planExerciseId } = await createPublishedPlan(ctx);
    const later = await ctx.db
      .insertInto('plan_days')
      .values({ plan_id: planId, week_number: 2, day_of_week: 1 })
      .returning('id')
      .executeTakeFirstOrThrow();
    const last = await ctx.db
      .insertInto('plan_days')
      .values({ plan_id: planId, week_number: 2, day_of_week: 4 })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect((await put(planId, [move(dayId, '2026-05-01', '2026-05-02')])).status).toBe(200);
    expect(
      (
        await put(
          planId,
          [move(later.id, '2026-05-08', '2026-05-09'), move(last.id, '2026-05-11', '2026-05-12')],
          ctx.traineeToken,
          2,
        )
      ).status,
    ).toBe(200);
    await ctx.db
      .insertInto('plan_day_completions')
      .values({ plan_day_id: last.id, student_id: ids.trainee, source: 'manual' })
      .execute();
    const patch = (path: string, body: object) =>
      request(ctx.app)
        .patch('/plans/' + path)
        .set(auth(ctx.coachToken))
        .send(body);
    expect((await patch('exercises/' + planExerciseId, { notes: 'New note' })).status).toBe(200);
    expect((await patch('days/' + dayId, { day_of_week: 1, sort_order: 3 })).status).toBe(200);
    const dates = async () => {
      const days: { shifted_to_date: string | null }[] = (await detail(planId)).body.days;
      return days.map((day) => day.shifted_to_date);
    };
    expect(await dates()).toEqual(['2026-05-02', '2026-05-09', '2026-05-12']);
    const start = { start_date: '2026-05-02' };
    const result =
      kind === 'position'
        ? await patch('days/' + dayId, { day_of_week: 3 })
        : kind === 'batch start'
          ? await request(ctx.app)
              .post('/plans/' + planId + '/days/batch')
              .set(auth(ctx.coachToken))
              .send({ plan_patch: start })
          : await patch(planId, kind === 'anchor' ? { anchor_weekday: 4 } : start);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(await dates()).toEqual([null, null, kind === 'position' ? '2026-05-12' : null]);
    expect(await ctx.db.selectFrom('plan_shift_batches').selectAll().execute()).toHaveLength(
      kind === 'position' ? 1 : 0,
    );
  },
);

it('rejects foreign, inactive, malformed and wrong-week requests', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const day = move(dayId, '2026-05-01', '2026-05-03');
  expect(await put(planId, [day], ctx.otherStudentToken)).toMatchObject({
    status: 403,
    body: { error: 'NOT_PLAN_STUDENT' },
  });
  expect((await put(planId, [day], ctx.coachToken)).status).toBe(403);
  expect((await put(planId, [day], ctx.traineeToken, 2)).body.error).toBe('DATE_NOT_ALLOWED');
  for (const days of [
    [],
    [day, { ...day, day_id: dayId.toUpperCase() }],
    [{ ...day, to_date: '2026-02-30' }],
    [{ ...day, to_date: day.from_date }],
  ]) {
    expect((await put(planId, days)).status).toBe(400);
  }
  await ctx.db.updateTable('plans').set({ status: 'paused' }).where('id', '=', planId).execute();
  expect(await put(planId, [day])).toMatchObject({
    status: 409,
    body: { error: 'PLAN_NOT_ACTIVE' },
  });
});

it('disables options and new writes by default but preserves existing dates', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const days = [move(dayId, '2026-05-01', '2026-05-03')];
  expect((await put(planId, days)).status).toBe(200);
  const off = createApp({ db: ctx.db, config, logger: pino({ level: 'silent' }) });
  const detail = await request(off)
    .get('/plans/' + planId)
    .set(auth(ctx.traineeToken));
  expect(detail.body).not.toHaveProperty('week_date_options');
  expect(detail.body.days).toMatchObject([
    { coach_date: '2026-05-01', shifted_to_date: '2026-05-03' },
  ]);
  const refused = await request(off)
    .put('/plans/' + planId + '/weeks/1/dates')
    .set(auth(ctx.traineeToken))
    .send({ days });
  expect(refused).toMatchObject({ status: 409, body: { error: 'STUDENT_WEEK_DATES_DISABLED' } });
});

it('keeps a move when another plan blocks the student or coach, including a position change', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const next = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plans')
    .set({ start_date: '2026-05-05' })
    .where('id', '=', next.planId)
    .execute();
  expect((await put(planId, [move(dayId, '2026-05-01', '2026-05-02')])).status).toBe(200);
  expect((await put(planId, [move(dayId, '2026-05-02', '2026-05-05')])).body.error).toBe(
    'PLAN_DATES_OVERLAP',
  );
  expect((await shift(planId, '2026-05-01', 4)).body.error).toBe('PLAN_DATES_OVERLAP');
  const blocked = await request(ctx.app)
    .patch('/plans/days/' + dayId)
    .set(auth(ctx.coachToken))
    .send({ day_of_week: 5 });
  expect(blocked.body.error).toBe('PLAN_DATES_OVERLAP');
  expect((await detail(planId)).body.days).toMatchObject([
    { coach_date: '2026-05-01', shifted_to_date: '2026-05-02' },
  ]);
});

it.each([1, 3])(
  'distinguishes batch replacement from relocation to slot %i',
  async (day_of_week) => {
    const { planId, dayId } = await createPublishedPlan(ctx);
    const later = await ctx.db
      .insertInto('plan_days')
      .values({ plan_id: planId, week_number: 2, day_of_week: 1 })
      .returning('id')
      .executeTakeFirstOrThrow();
    expect(
      (await put(planId, [move(later.id, '2026-05-08', '2026-05-09')], ctx.traineeToken, 2)).status,
    ).toBe(200);
    const batch = await request(ctx.app)
      .post('/plans/' + planId + '/days/batch')
      .set(auth(ctx.coachToken))
      .send({
        delete_day_ids: [dayId],
        upsert_days: [{ week_number: 1, day_of_week, sort_order: 0, exercises: [] }],
      });
    expect(batch.status, JSON.stringify(batch.body)).toBe(200);
    expect((await detail(planId)).body.days[1].coach_date).toBe(
      day_of_week === 1 ? '2026-05-08' : null,
    );
  },
);

it('removes a student batch only when its last day is deleted', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const second = await ctx.db
    .insertInto('plan_days')
    .values({ plan_id: planId, week_number: 1, day_of_week: 4 })
    .returning('id')
    .executeTakeFirstOrThrow();
  expect(
    (
      await put(planId, [
        move(dayId, '2026-05-01', '2026-05-02'),
        move(second.id, '2026-05-04', '2026-05-05'),
      ])
    ).status,
  ).toBe(200);
  const remove = (id: string) =>
    request(ctx.app)
      .delete('/plans/days/' + id)
      .set(auth(ctx.coachToken));
  const batches = () => ctx.db.selectFrom('plan_shift_batches').selectAll().execute();
  expect((await remove(second.id)).status).toBe(204);
  expect(await batches()).toHaveLength(1);
  expect((await remove(dayId)).status).toBe(204);
  expect(await batches()).toHaveLength(0);
});

it('clears unfinished moves when a retained day moves onto an occupied position', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  await ctx.db
    .insertInto('plan_days')
    .values({ plan_id: planId, week_number: 1, day_of_week: 4 })
    .execute();
  expect((await put(planId, [move(dayId, '2026-05-01', '2026-05-02')])).status).toBe(200);
  const result = await request(ctx.app)
    .patch('/plans/days/' + dayId)
    .set(auth(ctx.coachToken))
    .send({ day_of_week: 4 });
  expect(result.status).toBe(200);
  expect((await detail(planId)).body.days).toMatchObject([
    { coach_date: null },
    { coach_date: null },
  ]);
});

function rebuildFirstDay(planId: string, dayId: string, reset_date?: boolean) {
  return request(ctx.app)
    .post('/plans/' + planId + '/days/batch')
    .set(auth(ctx.coachToken))
    .send({
      delete_day_ids: [dayId],
      upsert_days: [
        {
          week_number: 1,
          day_of_week: 1,
          sort_order: 0,
          reset_date,
          exercises: [
            {
              exercise_id: ids.exercise,
              is_main_lift: true,
              sort_order: 0,
              sets: [
                {
                  set_number: 1,
                  target_reps: 8,
                  intensity_mode: 'weight',
                  target_value: '90',
                  set_type: 'working',
                },
              ],
            },
          ],
        },
      ],
    });
}

it('same-slot rebuild retains a student move above a coach shift', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const coach = await shift(planId, '2026-05-01');
  expect(coach.status).toBe(201);
  expect((await put(planId, [move(dayId, '2026-05-02', '2026-05-04')])).status).toBe(200);
  const rows = () =>
    ctx.db.selectFrom('plan_day_shifts').select(['id', 'seq', 'batch_id']).orderBy('seq').execute();
  const before = await rows();
  const saved = await rebuildFirstDay(planId, dayId);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.days[0].id).not.toBe(dayId);
  expect((await detail(planId)).body).toMatchObject({
    days: [{ id: saved.body.days[0].id, shifted_to_date: '2026-05-04', coach_date: '2026-05-02' }],
    total_shift_days: 1,
    latest_shift: { batch_id: coach.body.batch_id },
  });
  expect(await rows()).toEqual(before);
  expect((await undo(planId)).status).toBe(204);
  expect((await detail(planId)).body).toMatchObject({
    days: [{ shifted_to_date: null, coach_date: null }],
    total_shift_days: 0,
    latest_shift: null,
  });
});

it('same-slot rebuild retains pure coach shifts and undo order', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  const first = await shift(planId, '2026-05-01', 2);
  expect(first.status).toBe(201);
  const latest = await shift(planId, '2026-05-03', 3);
  expect(latest.status).toBe(201);
  const before = await detail(planId);
  expect(before.body).toMatchObject({
    days: [{ shifted_to_date: '2026-05-06' }],
    total_shift_days: 5,
    latest_shift: { batch_id: latest.body.batch_id },
  });
  const saved = await rebuildFirstDay(planId, dayId);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.days[0].id).not.toBe(dayId);
  expect(saved.body).toMatchObject({
    days: [{ shifted_to_date: '2026-05-06' }],
    total_shift_days: 5,
    latest_shift: before.body.latest_shift,
    latest_shift_created_at: before.body.latest_shift_created_at,
  });
  expect((await undo(planId)).status).toBe(204);
  expect((await detail(planId)).body).toMatchObject({
    days: [{ shifted_to_date: '2026-05-03' }],
    total_shift_days: 2,
    latest_shift: { batch_id: first.body.batch_id },
  });
  expect((await undo(planId)).status).toBe(204);
  expect((await detail(planId)).body).toMatchObject({
    days: [{ shifted_to_date: null }],
    total_shift_days: 0,
    latest_shift: null,
    latest_shift_created_at: null,
  });
});

it('reset_date skips both shift layers and clears unfinished moves across weeks', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  expect((await shift(planId, '2026-05-01')).status).toBe(201);
  expect((await put(planId, [move(dayId, '2026-05-02', '2026-05-03')])).status).toBe(200);
  const add = (day_of_week: number) =>
    ctx.db
      .insertInto('plan_days')
      .values({ plan_id: planId, week_number: 2, day_of_week })
      .returning('id')
      .executeTakeFirstOrThrow();
  const later = await add(1);
  const done = await add(4);
  expect(
    (
      await put(
        planId,
        [move(later.id, '2026-05-08', '2026-05-09'), move(done.id, '2026-05-11', '2026-05-12')],
        ctx.traineeToken,
        2,
      )
    ).status,
  ).toBe(200);
  await ctx.db
    .insertInto('plan_day_completions')
    .values({ plan_day_id: done.id, student_id: ids.trainee, source: 'manual' })
    .execute();

  const saved = await rebuildFirstDay(planId, dayId, true);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body).toMatchObject({
    days: [
      { shifted_to_date: null, coach_date: null },
      { id: later.id, shifted_to_date: null, coach_date: null },
      { id: done.id, shifted_to_date: '2026-05-12', coach_date: '2026-05-11' },
    ],
    total_shift_days: 0,
    latest_shift: null,
    latest_shift_created_at: null,
  });
  expect((await undo(planId)).body.error).toBe('NO_ACTIVE_SHIFT');
});

it('reset_date false keeps a student-only date when rebuilding the original slot would overlap', async () => {
  const { planId, dayId } = await createPublishedPlan(ctx);
  await ctx.db
    .insertInto('plan_days')
    .values({ plan_id: planId, week_number: 1, day_of_week: 1 })
    .execute();
  await ctx.db.updateTable('plan_days').set({ day_of_week: 4 }).where('id', '=', dayId).execute();
  expect((await put(planId, [move(dayId, '2026-05-04', '2026-05-02')])).status).toBe(200);
  const next = await createPublishedPlan(ctx);
  await ctx.db
    .updateTable('plans')
    .set({ start_date: '2026-05-03' })
    .where('id', '=', next.planId)
    .execute();
  const save = (reset_date: boolean) =>
    request(ctx.app)
      .post('/plans/' + planId + '/days/batch')
      .set(auth(ctx.coachToken))
      .send({
        delete_day_ids: [dayId],
        upsert_days: [{ week_number: 1, day_of_week: 4, sort_order: 0, exercises: [], reset_date }],
      });
  expect((await save(true)).body.error).toBe('PLAN_DATES_OVERLAP');
  expect((await detail(planId)).body.days[1]).toMatchObject({
    id: dayId,
    shifted_to_date: '2026-05-02',
    coach_date: '2026-05-04',
  });
  const saved = await save(false);
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  expect(saved.body.days[1].id).not.toBe(dayId);
  expect(saved.body.days[1]).toMatchObject({
    shifted_to_date: '2026-05-02',
    coach_date: '2026-05-04',
  });
});
