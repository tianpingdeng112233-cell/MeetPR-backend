import { request } from '../helpers/inMemoryRequest';
import { describe, expect, it } from 'vitest';

import { normalizeDateOnly } from '../../src/utils/date';
import type { TestContext } from '../helpers/studentActions';
import { auth, createPublishedPlan, ids, makeContext } from '../helpers/studentActions';

async function addPlanExercise(ctx: TestContext, dayId: string, sortOrder: number) {
  const exercise = await ctx.db
    .insertInto('plan_exercises')
    .values({
      plan_day_id: dayId,
      exercise_id: ids.exercise,
      is_main_lift: false,
      sort_order: sortOrder,
      notes: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const set = await ctx.db
    .insertInto('plan_sets')
    .values({
      plan_exercise_id: exercise.id,
      set_number: 1,
      target_reps: 8,
      target_reps_max: null,
      intensity_mode: 'weight',
      target_value: '80.00',
      set_type: 'working',
      rest_seconds: null,
      coach_note: null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return { exerciseId: exercise.id, setId: set.id };
}

async function addSetLog(
  ctx: TestContext,
  planExerciseId: string | null,
  setIndex = 0,
  assumed = false,
) {
  await ctx.db
    .insertInto('set_logs')
    .values({
      student_id: ids.trainee,
      plan_exercise_id: planExerciseId,
      exercise_id: ids.exercise,
      set_index: setIndex,
      weight_kg: '100.00',
      reps: 5,
      completed: true,
      failed: false,
      assumed,
      adhoc: planExerciseId === null,
      logged_date: '2026-05-01',
    })
    .execute();
}

async function logSet(ctx: TestContext, exerciseId: string, completed: boolean, weight = '170') {
  const response = await request(ctx.app).post('/sets/log').set(auth(ctx.traineeToken)).send({
    plan_exercise_id: exerciseId,
    logged_date: '2026-05-01',
    set_index: 0,
    weight_kg: weight,
    reps: 5,
    completed,
    failed: false,
  });
  expect(response.status).toBe(201);
  return response.body.id as string;
}

async function cancelSet(ctx: TestContext, exerciseId: string) {
  const id = await logSet(ctx, exerciseId, true);
  expect(await logSet(ctx, exerciseId, false)).toBe(id);
  return id;
}

function addAccessory(ctx: TestContext) {
  return ctx.db
    .insertInto('exercises')
    .values({
      name: 'Pull-up',
      exercise_type: 'accessory',
      muscle_groups: ['back'],
      equipment: ['bodyweight'],
    })
    .returning('id')
    .executeTakeFirstOrThrow();
}

function newSetBody(setNumber = 2) {
  return {
    set_number: setNumber,
    target_reps: 5,
    target_reps_max: null,
    intensity_mode: 'weight',
    target_value: '90',
    set_type: 'working',
    rest_seconds: null,
    coach_note: null,
  } as const;
}

function queryGate(matches: (sql: string) => boolean) {
  let resume!: () => void;
  let reached!: () => void;
  let paused = false;
  const reachedPromise = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const resumePromise = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const queries: string[] = [];
  return {
    afterQuery: async (sql: string) => {
      queries.push(sql);
      if (paused || !matches(sql)) return;
      paused = true;
      reached();
      await resumePromise;
    },
    reached: reachedPromise,
    resume,
    queries,
  };
}

function lockedTableOrder(queries: string[]): string[] {
  return queries
    .filter((sql) => sql.includes('for update'))
    .map((sql) =>
      ['plans', 'plan_days', 'plan_exercises', 'set_logs'].find((table) =>
        sql.includes(`from "${table}"`),
      ),
    )
    .filter((table): table is string => table !== undefined);
}

describe('spec 016 plan tree mutability', () => {
  it('allows calendar and metadata edits after cancellation without detaching the log', async () => {
    const ctx = await makeContext();
    const { planId, dayId, planExerciseId } = await createPublishedPlan(ctx);
    const id = await cancelSet(ctx, planExerciseId);
    const coach = auth(ctx.coachToken);
    const tree = await request(ctx.app).get(`/plans/${planId}`).set(coach);
    expect(tree.status).toBe(200);
    expect(tree.body.days[0].exercises[0].has_logs).toBe(false);

    const edit = await request(ctx.app)
      .patch(`/plans/exercises/${planExerciseId}`)
      .set(coach)
      .send({ notes: 'pause', sort_order: 3, exercise_id: ids.exercise });
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({ has_logs: false, notes: 'pause' });
    const move = await request(ctx.app)
      .patch(`/plans/days/${dayId}`)
      .set(coach)
      .send({ day_of_week: 2 });
    expect(move.status).toBe(200);
    const calendar = await request(ctx.app)
      .patch(`/plans/${planId}`)
      .set(coach)
      .send({ start_date: '2026-04-30' });
    expect(calendar.status).toBe(200);
    expect(
      await ctx.db
        .selectFrom('set_logs')
        .select('plan_exercise_id')
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ plan_exercise_id: planExerciseId });
  });

  it('shows 150 instead of the cancelled 170 and accepts a fresh log on the new prescription', async () => {
    const ctx = await makeContext();
    const { planId, planExerciseId } = await createPublishedPlan(ctx);
    const set = await ctx.db
      .updateTable('plan_sets')
      .set({ target_value: '170.00' })
      .where('plan_exercise_id', '=', planExerciseId)
      .returning('id')
      .executeTakeFirstOrThrow();
    const id = await cancelSet(ctx, planExerciseId);
    const original = () =>
      ctx.db.selectFrom('set_logs').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const before = await original();
    expect(Number(before.weight_kg)).toBe(170);
    const edit = (patch: object) =>
      request(ctx.app).patch(`/plans/sets/${set.id}`).set(auth(ctx.coachToken)).send(patch);
    expect((await edit({ coach_note: 'pause' })).status).toBe(200);
    expect((await edit({ target_value: '170' })).status).toBe(200);
    expect(await original()).toEqual(before);
    expect((await edit({ target_value: '150' })).status).toBe(200);
    const student = auth(ctx.traineeToken);
    const plan = await request(ctx.app).get(`/plans/${planId}`).set(student);
    expect(plan.status).toBe(200);
    expect(Number(plan.body.days[0].exercises[0].sets[0].target_value)).toBe(150);
    const logs = () =>
      request(ctx.app)
        .get(`/students/${ids.trainee}/sets?from=2026-05-01&to=2026-05-02`)
        .set(student);
    const cleared = await logs();
    expect(cleared.status).toBe(200);
    expect(cleared.body.logs).toEqual([]);
    expect(await original()).toEqual({ ...before, plan_exercise_id: null });
    const fresh = await logSet(ctx, planExerciseId, true, '150');
    expect(fresh).not.toBe(id);
    expect((await logs()).body.logs).toMatchObject([
      { id: fresh, plan_exercise_id: planExerciseId, weight_kg: '150.00', completed: true },
    ]);
  });

  it.each([
    'add set',
    'delete set',
    'switch exercise',
    'delete exercise',
    'delete day',
    'delete draft',
  ])('detaches cancellations on %s without losing the log', async (action) => {
    const ctx = await makeContext();
    const { planId, dayId, planExerciseId } = await createPublishedPlan(ctx);
    const id = await cancelSet(ctx, planExerciseId);
    const api = request(ctx.app);
    const coach = auth(ctx.coachToken);
    const url = `/plans/exercises/${planExerciseId}`;
    if (action === 'add set') {
      const response = await api
        .post(url + '/sets')
        .set(coach)
        .send(newSetBody());
      expect(response.status).toBe(201);
    } else if (action === 'delete set') {
      const set = await ctx.db
        .selectFrom('plan_sets')
        .select('id')
        .where('plan_exercise_id', '=', planExerciseId)
        .executeTakeFirstOrThrow();
      expect((await api.delete(`/plans/sets/${set.id}`).set(coach)).status).toBe(204);
    } else if (action === 'switch exercise') {
      const replacement = await addAccessory(ctx);
      expect((await api.patch(url).set(coach).send({ exercise_id: replacement.id })).status).toBe(
        200,
      );
    } else if (action === 'delete exercise') {
      expect((await api.delete(url).set(coach)).status).toBe(204);
    } else if (action === 'delete day') {
      expect((await api.delete(`/plans/days/${dayId}`).set(coach)).status).toBe(204);
    } else {
      await ctx.db.updateTable('plans').set({ status: 'draft' }).where('id', '=', planId).execute();
      expect((await api.delete(`/plans/${planId}`).set(coach)).status).toBe(204);
    }
    expect(
      await ctx.db
        .selectFrom('set_logs')
        .select(['plan_exercise_id', 'exercise_id'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ plan_exercise_id: null, exercise_id: ids.exercise });
  });

  it.each(['', '?allow_empty_training_days=true'])(
    'checks a whole batch together and replaces only days without real history %s',
    async (query) => {
      const gate = queryGate(() => false);
      const ctx = await makeContext(undefined, { afterQuery: gate.afterQuery });
      const { planId, dayId, planExerciseId } = await createPublishedPlan(ctx);
      const day = await ctx.db
        .insertInto('plan_days')
        .values({
          plan_id: planId,
          week_number: 1,
          day_of_week: 2,
          sort_order: 0,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const other = await addPlanExercise(ctx, day.id, 0);
      const first = await cancelSet(ctx, planExerciseId);
      const second = await logSet(ctx, other.exerciseId, true);
      const save = () =>
        request(ctx.app)
          .post(`/plans/${planId}/days/batch${query}`)
          .set(auth(ctx.coachToken))
          .send({
            delete_day_ids: [dayId, day.id],
            upsert_days: [1, 2].map((day_of_week) => ({
              week_number: 1,
              day_of_week,
              sort_order: 0,
              exercises: [{ exercise_id: ids.exercise, sort_order: 0, sets: [newSetBody(1)] }],
            })),
          });
      gate.queries.length = 0;
      const blocked = await save();
      expect(blocked.status).toBe(409);
      expect(blocked.body).toEqual({
        error: 'DAY_HISTORY_IMMUTABLE',
        details: { day_ids: [day.id] },
      });
      expect(
        gate.queries.filter((sql) => sql.includes('from "set_logs"') && sql.includes('group by')),
      ).toHaveLength(1);
      const linked = () =>
        ctx.db.selectFrom('set_logs').select(['id', 'plan_exercise_id']).execute();
      expect(await linked()).toContainEqual({ id: first, plan_exercise_id: planExerciseId });
      expect(await logSet(ctx, other.exerciseId, false)).toBe(second);
      const replaced = await save();
      expect(replaced.status).toBe(200);
      expect(replaced.body.days).toHaveLength(2);
      expect(await linked()).toEqual(
        expect.arrayContaining([
          { id: first, plan_exercise_id: null },
          { id: second, plan_exercise_id: null },
        ]),
      );
    },
  );

  it('preserves the required link for student-only warm-ups (0088)', async () => {
    const ctx = await makeContext();
    const { planExerciseId } = await createPublishedPlan(ctx);
    const saved = await request(ctx.app).post('/sets/log').set(auth(ctx.traineeToken)).send({
      plan_exercise_id: planExerciseId,
      set_index: 1,
      weight_kg: '20',
      reps: 5,
      completed: false,
      is_warmup: true,
    });
    expect(saved.status).toBe(201);
    const deleted = await request(ctx.app)
      .delete(`/plans/exercises/${planExerciseId}`)
      .set(auth(ctx.coachToken));
    expect(deleted.status).toBe(409);
    expect(deleted.body.error).toBe('EXERCISE_HISTORY_IMMUTABLE');
  });

  it.each(['completed', 'failed', 'filled', 'coach RPE', 'video', 'chat', 'mixed'])(
    'keeps the entire exercise frozen for %s history',
    async (history) => {
      const ctx = await makeContext();
      const { planId, planExerciseId } = await createPublishedPlan(ctx);
      const id = await logSet(ctx, planExerciseId, history === 'completed');
      if (history === 'mixed') await addSetLog(ctx, planExerciseId, 1);
      if (history === 'failed' || history === 'filled' || history === 'coach RPE') {
        await ctx.db
          .updateTable('set_logs')
          .where('id', '=', id)
          .set({
            failed: history === 'failed',
            filled_by: history === 'filled' ? 'hold' : null,
            coach_rpe: history === 'coach RPE' ? '0' : null,
          })
          .execute();
      }
      if (history === 'video') {
        await ctx.db
          .insertInto('attachments')
          .values({
            owner_id: ids.trainee,
            kind: 'set_video',
            oss_key: 'test/reference.mp4',
            content_type: 'video/mp4',
            size_bytes: 101,
            part_count: 1,
            set_log_id: id,
          })
          .execute();
      }
      if (history === 'chat') {
        const conversation = await ctx.db
          .insertInto('conversations')
          .values({ coach_id: ids.coach, student_id: ids.trainee })
          .returning('id')
          .executeTakeFirstOrThrow();
        await ctx.db
          .insertInto('messages')
          .values({
            conversation_id: conversation.id,
            sender_id: ids.trainee,
            seq: 1,
            client_id: 'ref',
            kind: 'text',
            body: '训练',
            set_ref: JSON.stringify({ v: 1, source: 'logged', set_log_id: id.toUpperCase() }),
          })
          .execute();
      }
      const coach = auth(ctx.coachToken);
      const tree = await request(ctx.app).get(`/plans/${planId}`).set(coach);
      expect(tree.status).toBe(200);
      expect(tree.body.days[0].exercises[0].has_logs).toBe(true);
      const edit = await request(ctx.app)
        .patch(`/plans/exercises/${planExerciseId}`)
        .set(coach)
        .send({ notes: 'blocked' });
      expect(edit.status).toBe(409);
      expect(edit.body.error).toBe('EXERCISE_HISTORY_IMMUTABLE');
    },
  );

  it('allows every mutation class on a published exercise with no logs', async () => {
    const ctx = await makeContext();
    const plan = await createPublishedPlan(ctx);
    const originalSet = await ctx.db
      .selectFrom('plan_sets')
      .select('id')
      .where('plan_exercise_id', '=', plan.planExerciseId)
      .executeTakeFirstOrThrow();

    const patchDay = await request(ctx.app)
      .patch(`/plans/days/${plan.dayId}`)
      .set(auth(ctx.coachToken))
      .send({ sort_order: 4 });
    const patchExercise = await request(ctx.app)
      .patch(`/plans/exercises/${plan.planExerciseId}`)
      .set(auth(ctx.coachToken))
      .send({ notes: 'still editable' });
    const patchSet = await request(ctx.app)
      .patch(`/plans/sets/${originalSet.id}`)
      .set(auth(ctx.coachToken))
      .send({ target_reps: 6 });
    const createSet = await request(ctx.app)
      .post(`/plans/exercises/${plan.planExerciseId}/sets`)
      .set(auth(ctx.coachToken))
      .send(newSetBody());
    const deleteSet = await request(ctx.app)
      .delete(`/plans/sets/${String(createSet.body.id)}`)
      .set(auth(ctx.coachToken));
    const deleteExercise = await request(ctx.app)
      .delete(`/plans/exercises/${plan.planExerciseId}`)
      .set(auth(ctx.coachToken));
    const deleteDay = await request(ctx.app)
      .delete(`/plans/days/${plan.dayId}`)
      .set(auth(ctx.coachToken));

    expect(patchDay.status).toBe(200);
    expect(patchExercise.status).toBe(200);
    expect(patchExercise.body).toMatchObject({ has_logs: false, notes: 'still editable' });
    expect(patchSet.status).toBe(200);
    expect(createSet.status).toBe(201);
    expect(deleteSet.status).toBe(204);
    expect(deleteExercise.status).toBe(204);
    expect(deleteDay.status).toBe(204);
  });

  it('freezes a logged exercise and all of its sets with row-level details', async () => {
    const ctx = await makeContext();
    const plan = await createPublishedPlan(ctx);
    const set = await ctx.db
      .selectFrom('plan_sets')
      .select('id')
      .where('plan_exercise_id', '=', plan.planExerciseId)
      .executeTakeFirstOrThrow();
    await addSetLog(ctx, plan.planExerciseId);
    const expected = {
      error: 'EXERCISE_HISTORY_IMMUTABLE',
      details: { exercise_ids: [plan.planExerciseId] },
    };

    const responses = await Promise.all([
      request(ctx.app)
        .patch(`/plans/exercises/${plan.planExerciseId}`)
        .set(auth(ctx.coachToken))
        .send({ notes: 'blocked' }),
      request(ctx.app).delete(`/plans/exercises/${plan.planExerciseId}`).set(auth(ctx.coachToken)),
      request(ctx.app)
        .post(`/plans/exercises/${plan.planExerciseId}/sets`)
        .set(auth(ctx.coachToken))
        .send(newSetBody()),
      request(ctx.app)
        .patch(`/plans/sets/${set.id}`)
        .set(auth(ctx.coachToken))
        .send({ target_reps: 3 }),
      request(ctx.app).delete(`/plans/sets/${set.id}`).set(auth(ctx.coachToken)),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(409);
      expect(response.body).toEqual(expected);
    }
  });

  it('keeps only the logged row frozen in a mixed day and permits additive writes', async () => {
    const ctx = await makeContext();
    const plan = await createPublishedPlan(ctx);
    const mutable = await addPlanExercise(ctx, plan.dayId, 1);
    await addSetLog(ctx, plan.planExerciseId);

    const patchMutable = await request(ctx.app)
      .patch(`/plans/exercises/${mutable.exerciseId}`)
      .set(auth(ctx.coachToken))
      .send({ notes: 'future prescription' });
    const patchMutableSet = await request(ctx.app)
      .patch(`/plans/sets/${mutable.setId}`)
      .set(auth(ctx.coachToken))
      .send({ target_reps: 10 });
    const addExercise = await request(ctx.app)
      .post(`/plans/days/${plan.dayId}/exercises`)
      .set(auth(ctx.coachToken))
      .send({ exercise_id: ids.exercise, is_main_lift: false, sort_order: 2, notes: null });
    const addDay = await request(ctx.app)
      .post(`/plans/${plan.planId}/days`)
      .set(auth(ctx.coachToken))
      .send({ day_of_week: 2, week_number: 1, sort_order: 1 });
    const patchDay = await request(ctx.app)
      .patch(`/plans/days/${plan.dayId}`)
      .set(auth(ctx.coachToken))
      .send({ sort_order: 9 });
    const deleteDay = await request(ctx.app)
      .delete(`/plans/days/${plan.dayId}`)
      .set(auth(ctx.coachToken));

    expect(patchMutable.status).toBe(200);
    expect(patchMutableSet.status).toBe(200);
    expect(addExercise.status).toBe(201);
    expect(addExercise.body.has_logs).toBe(false);
    expect(addDay.status).toBe(201);
    const expectedDayError = {
      error: 'DAY_HISTORY_IMMUTABLE',
      details: { day_id: plan.dayId, exercise_ids: [plan.planExerciseId] },
    };
    expect(patchDay.status).toBe(409);
    expect(patchDay.body).toEqual(expectedDayError);
    expect(deleteDay.status).toBe(409);
    expect(deleteDay.body).toEqual(expectedDayError);

    const deleteMutable = await request(ctx.app)
      .delete(`/plans/exercises/${mutable.exerciseId}`)
      .set(auth(ctx.coachToken));
    expect(deleteMutable.status).toBe(204);
  });

  it('applies the same freeze to draft imported history', async () => {
    const ctx = await makeContext();
    const plan = await createPublishedPlan(ctx);
    const mutable = await addPlanExercise(ctx, plan.dayId, 1);
    await ctx.db
      .updateTable('plans')
      .set({ status: 'draft' })
      .where('id', '=', plan.planId)
      .execute();
    await addSetLog(ctx, plan.planExerciseId, 0, true);

    const frozen = await request(ctx.app)
      .patch(`/plans/exercises/${plan.planExerciseId}`)
      .set(auth(ctx.coachToken))
      .send({ notes: 'blocked' });
    const editable = await request(ctx.app)
      .patch(`/plans/exercises/${mutable.exerciseId}`)
      .set(auth(ctx.coachToken))
      .send({ notes: 'allowed' });

    expect(frozen.status).toBe(409);
    expect(frozen.body.error).toBe('EXERCISE_HISTORY_IMMUTABLE');
    expect(editable.status).toBe(200);
  });

  it('locks non-extension plan metadata and permits pure extension and name changes', async () => {
    const ctx = await makeContext();
    const plan = await createPublishedPlan(ctx);
    await addSetLog(ctx, plan.planExerciseId);

    const rename = await request(ctx.app)
      .patch(`/plans/${plan.planId}`)
      .set(auth(ctx.coachToken))
      .send({ name: 'Renamed despite history' });
    expect(rename.status).toBe(200);
    expect(rename.body.name).toBe('Renamed despite history');

    for (const patch of [
      { start_date: '2026-04-30' },
      { end_date: '2026-05-27' },
      { plan_weeks: 3 },
      { source_template_id: null },
    ]) {
      const response = await request(ctx.app)
        .patch(`/plans/${plan.planId}`)
        .set(auth(ctx.coachToken))
        .send(patch);
      expect(response.status).toBe(409);
      expect(response.body).toEqual({ error: 'PLAN_HISTORY_IMMUTABLE' });
    }

    for (const patch of [{ end_date: '2026-05-29' }, { plan_weeks: 5 }]) {
      const response = await request(ctx.app)
        .patch(`/plans/${plan.planId}`)
        .set(auth(ctx.coachToken))
        .send(patch);
      expect(response.status).toBe(200);
    }
  });

  it('serializes has_logs with one linked aggregation and ignores orphan logs', async () => {
    const ctx = await makeContext();
    const plan = await createPublishedPlan(ctx);
    const other = await addPlanExercise(ctx, plan.dayId, 1);
    await addSetLog(ctx, null);

    const withoutLinkedLogs = await request(ctx.app)
      .get(`/plans/${plan.planId}`)
      .set(auth(ctx.coachToken));
    expect(withoutLinkedLogs.status).toBe(200);
    expect(
      (withoutLinkedLogs.body.days[0].exercises as { id: string; has_logs: boolean }[]).map(
        (exercise) => [exercise.id, exercise.has_logs],
      ),
    ).toEqual([
      [plan.planExerciseId, false],
      [other.exerciseId, false],
    ]);

    await addSetLog(ctx, plan.planExerciseId, 1);
    const withLinkedLog = await request(ctx.app)
      .get(`/plans/${plan.planId}`)
      .set(auth(ctx.coachToken));
    expect(
      (withLinkedLog.body.days[0].exercises as { id: string; has_logs: boolean }[]).map(
        (exercise) => [exercise.id, exercise.has_logs],
      ),
    ).toEqual([
      [plan.planExerciseId, true],
      [other.exerciseId, false],
    ]);

    const emptyPlan = await ctx.db
      .insertInto('plans')
      .values({
        coach_id: ids.coach,
        trainee_id: ids.trainee,
        name: 'Empty tree',
        start_date: '2026-06-01',
        end_date: '2026-06-07',
        plan_weeks: 1,
        source: 'coach',
        source_template_id: null,
        status: 'draft',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const emptyTree = await request(ctx.app)
      .get(`/plans/${emptyPlan.id}`)
      .set(auth(ctx.coachToken));
    expect(emptyTree.status).toBe(200);
    expect(emptyTree.body.days).toEqual([]);
  });

  // The race tests below verify statement ORDER (FOR UPDATE taken before the
  // set_logs check, inside the write transaction) by pausing the handler at the lock
  // query and injecting a log mid-window. pg-mem implements no row locking, so real
  // mutual exclusion (FK KEY SHARE blocked by FOR UPDATE) is not exercised here —
  // that part is Postgres semantics; what the suite pins is the order that makes it apply.
  it('uses the new exercise when the coach switches it before the re-tick takes the plan lock', async () => {
    let racing = false;
    const gate = queryGate(
      (sql) =>
        racing &&
        sql.includes('from "plan_exercises" as "pe"') &&
        sql.includes('"student"."timezone"'),
    );
    const ctx = await makeContext(undefined, { afterQuery: gate.afterQuery });
    const { planExerciseId } = await createPublishedPlan(ctx);
    const old = await cancelSet(ctx, planExerciseId);
    const replacement = await addAccessory(ctx);
    racing = true;
    const recheck = logSet(ctx, planExerciseId, true);
    await gate.reached;
    try {
      const changed = await request(ctx.app)
        .patch(`/plans/exercises/${planExerciseId}`)
        .set(auth(ctx.coachToken))
        .send({ exercise_id: replacement.id });
      expect(changed.status).toBe(200);
    } finally {
      gate.resume();
    }
    const id = await recheck;
    expect(id).not.toBe(old);
    expect(
      await ctx.db
        .selectFrom('set_logs')
        .select(['exercise_id', 'plan_exercise_id', 'completed'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ exercise_id: replacement.id, plan_exercise_id: planExerciseId, completed: true });
  });

  it('locks existing logs before checking a re-tick racing a prescription change', async () => {
    const gate = queryGate(
      (sql) => sql.includes('from "plan_exercises"') && sql.includes('for update'),
    );
    const ctx = await makeContext(undefined, { afterQuery: gate.afterQuery });
    const { planExerciseId } = await createPublishedPlan(ctx);
    const id = await cancelSet(ctx, planExerciseId);
    const set = await ctx.db
      .selectFrom('plan_sets')
      .select('id')
      .where('plan_exercise_id', '=', planExerciseId)
      .executeTakeFirstOrThrow();
    gate.queries.length = 0;
    const mutation = request(ctx.app)
      .patch(`/plans/sets/${set.id}`)
      .set(auth(ctx.coachToken))
      .send({ target_value: '150' })
      .then((response) => response);
    await gate.reached;
    const split = gate.queries.length;
    try {
      expect(await logSet(ctx, planExerciseId, true)).toBe(id);
    } finally {
      gate.resume();
    }
    const afterTick = gate.queries.length;
    const response = await mutation;
    expect(response.status).toBe(409);
    expect(response.body.error).toBe('EXERCISE_HISTORY_IMMUTABLE');
    const student = gate.queries.slice(split, afterTick);
    expect(lockedTableOrder(student)).toEqual(['plans', 'plan_days']);
    const share = student.findIndex(
      (sql) => sql.includes('from "plan_exercises"') && sql.includes('for key share'),
    );
    expect(share).toBeGreaterThan(
      student.findIndex((sql) => sql.includes('from "plan_days"') && sql.includes('for update')),
    );
    expect(share).toBeLessThan(
      student.findIndex((sql) => sql.startsWith('insert into "set_logs"')),
    );
    const coach = [...gate.queries.slice(0, split), ...gate.queries.slice(afterTick)];
    expect(lockedTableOrder(coach)).toEqual(['plans', 'plan_exercises', 'set_logs']);
    const logReads = coach.filter((sql) => sql.includes('from "set_logs"'));
    expect(logReads[0]).toContain('for update');
    expect(logReads[1]).toContain('group by');
    expect(
      await ctx.db
        .selectFrom('set_logs')
        .select(['plan_exercise_id', 'completed'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ plan_exercise_id: planExerciseId, completed: true });
  });

  it('exercise lock closes the check/write race with a concurrent set log', async () => {
    const gate = queryGate(
      (sql) =>
        sql.includes('from "plan_exercises"') &&
        sql.includes('where "id" = $1') &&
        sql.includes('for update'),
    );
    const ctx = await makeContext(undefined, { afterQuery: gate.afterQuery });
    const plan = await createPublishedPlan(ctx);

    const mutation = request(ctx.app)
      .patch(`/plans/exercises/${plan.planExerciseId}`)
      .set(auth(ctx.coachToken))
      .send({ notes: 'racing edit' })
      .then((response) => response);
    await gate.reached;
    await addSetLog(ctx, plan.planExerciseId);
    gate.resume();
    const response = await mutation;

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('EXERCISE_HISTORY_IMMUTABLE');
    expect(lockedTableOrder(gate.queries)).toEqual(['plans', 'plan_exercises', 'set_logs']);
    const exercise = await ctx.db
      .selectFrom('plan_exercises')
      .select('notes')
      .where('id', '=', plan.planExerciseId)
      .executeTakeFirstOrThrow();
    expect(exercise.notes).toBeNull();
  });

  it('day lock ladder closes the child/log race before changing the day', async () => {
    const gate = queryGate(
      (sql) =>
        sql.includes('from "plan_exercises"') &&
        sql.includes('where "plan_day_id" in') &&
        sql.includes('for update'),
    );
    const ctx = await makeContext(undefined, { afterQuery: gate.afterQuery });
    const plan = await createPublishedPlan(ctx);

    const mutation = request(ctx.app)
      .patch(`/plans/days/${plan.dayId}`)
      .set(auth(ctx.coachToken))
      .send({ sort_order: 7 })
      .then((response) => response);
    await gate.reached;
    await addSetLog(ctx, plan.planExerciseId);
    gate.resume();
    const response = await mutation;

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('DAY_HISTORY_IMMUTABLE');
    // 067 locks the student scope and plan before changing a day's calendar.
    // Descendants must still be locked before the history check; the scope lock
    // uses NO KEY UPDATE so log writers' student FK KEY SHARE stays compatible.
    expect(lockedTableOrder(gate.queries)).toEqual([
      'plans',
      'plan_days',
      'plan_exercises',
      'set_logs',
    ]);
    const day = await ctx.db
      .selectFrom('plan_days')
      .select('sort_order')
      .where('id', '=', plan.dayId)
      .executeTakeFirstOrThrow();
    expect(day.sort_order).toBe(0);
  });

  it('plan lock ladder closes the descendant/log race before changing calendar metadata', async () => {
    const gate = queryGate(
      (sql) =>
        sql.includes('from "plan_exercises"') &&
        sql.includes('where "plan_day_id" in') &&
        sql.includes('for update'),
    );
    const ctx = await makeContext(undefined, { afterQuery: gate.afterQuery });
    const plan = await createPublishedPlan(ctx);

    const mutation = request(ctx.app)
      .patch(`/plans/${plan.planId}`)
      .set(auth(ctx.coachToken))
      .send({ start_date: '2026-04-30' })
      .then((response) => response);
    await gate.reached;
    await addSetLog(ctx, plan.planExerciseId);
    gate.resume();
    const response = await mutation;

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ error: 'PLAN_HISTORY_IMMUTABLE' });
    expect(lockedTableOrder(gate.queries)).toEqual([
      'plans',
      'plan_days',
      'plan_exercises',
      'set_logs',
    ]);
    const lockedPlan = await ctx.db
      .selectFrom('plans')
      .select('start_date')
      .where('id', '=', plan.planId)
      .executeTakeFirstOrThrow();
    expect(normalizeDateOnly(lockedPlan.start_date as string | Date)).toBe('2026-05-01');
  });

  it('locks days before exercises and log writes when backfilling imported history', async () => {
    const queries: string[] = [];
    const ctx = await makeContext(undefined, {
      afterQuery: (sql) => {
        queries.push(sql);
        return Promise.resolve();
      },
    });
    const plan = await createPublishedPlan(ctx);
    const start = new Date();
    start.setUTCDate(start.getUTCDate() - 14);
    await ctx.db
      .updateTable('plans')
      .set({ start_date: start.toISOString().slice(0, 10) })
      .where('id', '=', plan.planId)
      .execute();
    queries.length = 0;
    const response = await request(ctx.app)
      .post(`/plans/${plan.planId}/imported-history`)
      .set(auth(ctx.coachToken))
      .send({ confirm: true });
    expect(response.status).toBe(200);
    expect(response.body.created_set_logs).toBeGreaterThan(0);
    const firstLogWrite = queries.findIndex((sql) => sql.startsWith('insert into "set_logs"'));
    expect(firstLogWrite).toBeGreaterThan(-1);
    // FK locks acquired by inserting logs then completions would otherwise run
    // exercise -> day, opposite to DELETE day. Lock the tree before either write.
    expect(lockedTableOrder(queries.slice(0, firstLogWrite))).toEqual([
      'plans',
      'plan_days',
      'plan_exercises',
    ]);
    expect(queries.some((sql) => sql.startsWith('insert into "plan_day_completions"'))).toBe(true);
  });
});
