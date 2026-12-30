import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import {
  createPublishedPlan,
  ids as users,
  makeContext as sessionContext,
} from './helpers/studentActions';

import { expect, it, onTestFinished } from 'vitest';
import { auth, ids, makeContext } from './helpers/bindEval';
import { migration as selfTrainMigration } from './helpers/self-train';
import { supertestApp } from './helpers/supertest';
import { reconcileStudentOneRm } from '../src/handlers/activity-ledger';
import { runSessionSweep } from '../src/jobs/activity-settlement';

it('12: bound coach can seed or lower, equal writes and forbidden requests leave no trace', async () => {
  const ctx = await makeContext();
  onTestFinished(() => ctx.db.destroy());
  const api = supertestApp(ctx.app);
  const put = (kg: string, token = ctx.coachToken) =>
    api
      .put('/coach/students/' + ids.boundStudent + '/one-rm')
      .set(auth(token))
      .send({ squat_1rm_kg: kg });
  await put('155').expect(200);
  await put('155.00').expect(200);
  await put('140').expect(200);
  await put('145', ctx.otherCoachToken).expect(403);
  expect(
    await ctx.db
      .selectFrom('training_one_rm_changes')
      .select(['source', 'actor_id', 'lift', 'from_kg', 'to_kg', 'history_best_kg', 'known_meets'])
      .orderBy('created_at')
      .execute(),
  ).toEqual(
    [
      { from_kg: null, to_kg: 155 },
      { from_kg: 155, to_kg: 140 },
    ].map((row) => ({
      ...row,
      source: 'coach',
      actor_id: ids.coach,
      lift: 'squat',
      history_best_kg: 0,
      known_meets: {},
    })),
  );
});

const quiet = { enabled: false, logger: { warn: () => undefined } };

interface SetupOptions {
  enabled?: boolean;
  beforeOneRmMigration?: boolean;
  afterQuery?: (text: string) => Promise<void>;
  push?: boolean;
  /** Runs before the athlete gets baselines, like data that predates the launch. */
  prepare?: (db: Awaited<ReturnType<typeof sessionContext>>['db']) => Promise<unknown>;
  /** False leaves the athlete without baselines, as if the launch step was skipped. */
  seed?: boolean;
}

async function setup({
  enabled = true,
  beforeOneRmMigration = false,
  afterQuery = () => Promise.resolve(),
  push = false,
  prepare,
  seed = true,
}: SetupOptions = {}) {
  let live = false;
  const ctx = await sessionContext(undefined, {
    beforeOneRmMigration,
    afterQuery: (text) => (live ? afterQuery(text) : Promise.resolve()),
    config: { ONE_RM_AUTO_UPDATE: enabled, PUSH_ENABLED: push },
  });
  const { db } = ctx;
  onTestFinished(() => db.destroy());
  await sql
    .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
    .execute(db);
  await db.deleteFrom('bind_requests').where('coach_id', '=', users.otherCoach).execute();
  // Coached long before any fixture day, as in production.
  await db
    .updateTable('bind_requests')
    .set({ responded_at: new Date('2025-01-01T00:00:00Z') })
    .execute();
  await db
    .insertInto('student_onboarding_profiles')
    .values({
      user_id: users.trainee,
      squat_1rm_kg: '152.50',
      deadlift_1rm_kg: '162.5',
      gender: 'male',
    })
    .execute();
  const plan = await createPublishedPlan(ctx);
  await prepare?.(db);
  // The launch step (backfill --apply) and the accept hook do this in production.
  if (enabled && seed && !beforeOneRmMigration)
    await reconcileStudentOneRm(db, users.trainee, new Date(), quiet);
  live = true;
  const api = supertestApp(ctx.app);
  const student = auth(ctx.traineeToken),
    coach = auth(ctx.coachToken);
  const log = (set_index: number, weight_kg: number, more: object = {}) =>
    api
      .post('/sets/log')
      .set(student)
      .send({
        plan_exercise_id: plan.planExerciseId,
        set_index,
        weight_kg,
        reps: 1,
        completed: true,
        ...more,
      })
      .expect(201);
  const profile = async () =>
    (
      await api
        .get('/students/' + users.trainee + '/onboarding')
        .set(student)
        .expect(200)
    ).body as Record<string, string | null>;
  const alerts = async (token = ctx.coachToken) =>
    (await api.get('/coach/overview-alerts').set(auth(token)).expect(200)).body as {
      one_rm_updates: object[];
      meet_prompts: object[];
    };
  const setOneRm = (body: object) =>
    api
      .put('/coach/students/' + users.trainee + '/one-rm')
      .set(coach)
      .send(body)
      .expect(200);
  const lower = () => setOneRm({ squat_1rm_kg: '140' });
  const sweep = () => runSessionSweep(db, new Date(), true);
  /** The planned day then needs a second set before it is finished. */
  const twoSets = () =>
    db
      .insertInto('plan_sets')
      .values({
        plan_exercise_id: plan.planExerciseId,
        set_number: 2,
        target_reps: 1,
        intensity_mode: 'weight',
        target_value: '100',
        set_type: 'working',
      })
      .execute();
  const events = (event_type: 'pr_e1rm') =>
    db.selectFrom('student_events').select('id').where('event_type', '=', event_type).execute();
  return {
    ctx,
    db,
    api,
    student,
    coach,
    plan,
    log,
    profile,
    alerts,
    setOneRm,
    lower,
    sweep,
    twoSets,
    events,
  };
}

type Db = Awaited<ReturnType<typeof setup>>['db'];
const earlier = '2025-05-01';
const today = () => new Date().toISOString().slice(0, 10);

/** A set written straight to the table: no hook runs, as with an import or a failed hook. */
function rawSet(db: Db, weight_kg: number, logged_date = earlier, set_index = 0) {
  return db
    .insertInto('set_logs')
    .values({
      student_id: users.trainee,
      exercise_id: users.exercise,
      plan_exercise_id: null,
      adhoc: true,
      logged_date,
      completed: true,
      weight_kg: String(weight_kg),
      reps: 1,
      set_index,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
}

function session(db: Db, session_date: string, status: 'completed' | 'in_progress' | 'partial') {
  const at = new Date();
  return db
    .insertInto('training_sessions')
    .values({
      student_id: users.trainee,
      session_date,
      started_at: at,
      last_set_at: at,
      status,
      ...(status === 'completed' && { completed_at: at }),
    })
    .execute();
}

/** Fails the next read of the audit trail: the reconcile aborts, the request must not. */
function failingOnce() {
  const state = { armed: false };
  const afterQuery = (text: string) => {
    if (state.armed && text.includes('from "training_one_rm_changes"')) {
      state.armed = false;
      return Promise.reject(new Error('transient ledger failure'));
    }
    return Promise.resolve();
  };
  return { state, afterQuery };
}

it.each([1, 3])(
  '2/4: waits for the last set, then records 155 x %i at actual weight',
  async (reps) => {
    const { db, log, profile, twoSets } = await setup({ prepare: (db) => rawSet(db, 150) });
    await twoSets();
    await log(0, 155, { reps });
    expect((await profile()).squat_1rm_kg).toBe('152.50');
    await log(1, 110);
    expect((await profile()).squat_1rm_kg).toBe('155.00');
    await log(2, 157.5);
    expect((await profile()).squat_1rm_kg).toBe('157.50');
    expect(
      await db
        .selectFrom('training_one_rm_changes')
        .select(['source', 'to_kg', 'history_best_kg'])
        .where('lift', '=', 'squat')
        .orderBy('revision')
        .execute(),
    ).toEqual([
      { source: 'baseline', to_kg: 152.5, history_best_kg: 150 },
      { source: 'training', to_kg: 155, history_best_kg: null },
      { source: 'training', to_kg: 157.5, history_best_kg: null },
    ]);
  },
);

it('3: a day the sweep archives counts like a finished one', async () => {
  const { db, log, profile, twoSets } = await setup();
  await twoSets();
  await log(0, 155);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  await runSessionSweep(db, new Date(Date.now() + 5 * 60 * 60 * 1000), true);
  expect((await profile()).squat_1rm_kg).toBe('155.00');
});

it('5: after a coach edit only a set heavier than everything on record counts', async () => {
  const { log, profile, lower } = await setup({ prepare: (db) => rawSet(db, 155) });
  await lower();
  await log(0, 145);
  expect((await profile()).squat_1rm_kg).toBe('140.00');
  await log(1, 155);
  expect((await profile()).squat_1rm_kg).toBe('140.00');
  await log(2, 157.5);
  expect((await profile()).squat_1rm_kg).toBe('157.50');
});

it('6/7: excludes warmups, assumed, filled, failed, wrong stance and non-competition rows and never seeds null', async () => {
  const { db, log, profile } = await setup();
  await log(1, 210, { is_warmup: true });
  await log(0, 190, { failed: true });
  const { logged_date } = await db
    .selectFrom('set_logs')
    .select('logged_date')
    .executeTakeFirstOrThrow();
  await db
    .insertInto('set_logs')
    .values(
      [true, false].map((assumed, set_index) => ({
        student_id: users.trainee,
        exercise_id: users.exercise,
        plan_exercise_id: null,
        adhoc: true,
        logged_date,
        completed: true,
        weight_kg: '200',
        reps: 1,
        set_index,
        assumed,
        filled_by: assumed ? null : ('hold' as const),
      })),
    )
    .execute();
  await log(0, 120);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  await db.updateTable('exercises').set({ is_competition_lift: false }).execute();
  await log(0, 180);
  await db.updateTable('student_onboarding_profiles').set({ squat_stance: 'low_bar' }).execute();
  await db.updateTable('exercises').set({ competition_stance: 'high_bar' }).execute();
  await log(0, 180);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  await db
    .updateTable('exercises')
    .set({ competition_stance: null, is_competition_lift: true, main_lift_family: 'bench' })
    .execute();
  await log(0, 180);
  expect((await profile()).bench_1rm_kg).toBeNull();
});

it('10: corrections, uncheck and deletion fall back, but never below or past the coach', async () => {
  const { log, profile, alerts, api, student, lower } = await setup();
  await log(0, 155);
  await log(0, 150);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  expect((await alerts()).one_rm_updates).toEqual([]);
  await log(0, 155);
  const extra = await log(1, 160);
  await api
    .delete('/sets/' + String(extra.body.id))
    .set(student)
    .expect(204);
  expect((await profile()).squat_1rm_kg).toBe('155.00');
  await log(0, 155, { completed: false });
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  await log(0, 155);
  await lower();
  await log(0, 150);
  expect((await profile()).squat_1rm_kg).toBe('140.00');
  expect((await alerts()).one_rm_updates).toEqual([]);
});

it('10: undoing the heaviest set falls back to the next heaviest, then to the baseline', async () => {
  const { log, profile, alerts, twoSets } = await setup();
  await twoSets();
  await log(0, 160);
  await log(1, 155);
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  await log(0, 135);
  expect((await profile()).squat_1rm_kg).toBe('155.00');
  expect((await alerts()).one_rm_updates).toMatchObject([{ lift: 'squat', to_kg: '155.00' }]);
  await log(1, 155, { completed: false });
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  expect((await alerts()).one_rm_updates).toEqual([]);
});

it('10: undoing day two shows day one again until the coach edits', async () => {
  const { log, alerts, lower, profile, db } = await setup();
  await session(db, earlier, 'completed');
  await log(0, 155, { logged_date: earlier });
  const before = (await alerts()).one_rm_updates;
  expect(before).toHaveLength(1);
  await session(db, '2025-05-02', 'completed');
  await log(1, 160, { logged_date: '2025-05-02' });
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  await log(1, 160, { completed: false });
  expect((await profile()).squat_1rm_kg).toBe('155.00');
  expect((await alerts()).one_rm_updates).toEqual(before);
  await lower();
  expect((await alerts()).one_rm_updates).toEqual([]);
});

it('10: moving and unchecking the winning set takes the raise back', async () => {
  const { log, profile, alerts } = await setup();
  await log(0, 155);
  await log(0, 150, { logged_date: earlier, completed: false });
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  expect((await alerts()).one_rm_updates).toEqual([]);
});

it.each(['replayed', 'corrected down', 'moved', 'moved lighter'])(
  '10a: after the coach lowers it, a %s set changes nothing; a heavier one counts',
  async (scenario) => {
    const { db, log, lower, profile } = await setup();
    await session(db, earlier, 'completed');
    await log(0, 155);
    await lower();
    const date = scenario.startsWith('moved') ? { logged_date: earlier } : {};
    await log(0, scenario === 'replayed' || scenario === 'moved' ? 155 : 150, date);
    expect((await profile()).squat_1rm_kg).toBe('140.00');
    await log(0, 157.5, date);
    expect((await profile()).squat_1rm_kg).toBe('157.50');
  },
);

it('10a: a set that only ties the heaviest one on record does not raise', async () => {
  const { log, lower, profile } = await setup({ prepare: (db) => rawSet(db, 150) });
  await lower();
  await log(0, 150);
  expect((await profile()).squat_1rm_kg).toBe('140.00');
});

it('10a: correcting a set before its day is finished keeps the corrected weight', async () => {
  const { log, lower, profile, twoSets } = await setup();
  await twoSets();
  await lower();
  await log(0, 165);
  await log(0, 160);
  await log(1, 110);
  expect((await profile()).squat_1rm_kg).toBe('160.00');
});

it('2: a heavier set entered for an earlier date counts; replaying the old winner changes nothing', async () => {
  const { log, profile, alerts } = await setup();
  await log(0, 155);
  await log(1, 160, { logged_date: earlier });
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  const shown = await alerts();
  await log(0, 155);
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  expect((await alerts()).one_rm_updates).toEqual(shown.one_rm_updates);
});

it('2: a set without a training-day record waits until its date is over', async () => {
  const { db, profile, sweep } = await setup();
  // The hook that would open today's session has not run (or failed).
  await rawSet(db, 160, today());
  await sweep();
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  await db.updateTable('set_logs').set({ logged_date: earlier }).execute();
  await sweep();
  expect((await profile()).squat_1rm_kg).toBe('160.00');
});

it.each([false, true])(
  '3: an archived day keeps counting after the athlete reopens it (first recompute failed=%s)',
  async (failed) => {
    const { state, afterQuery } = failingOnce();
    const { db, log, profile, twoSets } = await setup({ afterQuery });
    await twoSets();
    await log(0, 155);
    state.armed = failed;
    await runSessionSweep(db, new Date(Date.now() + 5 * 60 * 60 * 1000), true);
    expect(await db.selectFrom('training_sessions').select('status').execute()).toEqual([
      { status: 'partial' },
    ]);
    expect((await profile()).squat_1rm_kg).toBe(failed ? '152.50' : '155.00');
    // An extra set reopens the day. What it already earned stays earned,
    // whether or not the first recompute went through.
    await log(2, 130);
    expect(await db.selectFrom('training_sessions').select('status').execute()).toEqual([
      { status: 'in_progress' },
    ]);
    expect((await profile()).squat_1rm_kg).toBe('155.00');
    await log(3, 170);
    expect((await profile()).squat_1rm_kg).toBe('170.00');
  },
);

it('3: a winning set moved onto a day that was never finished waits for that day', async () => {
  const { log, profile, alerts, db, twoSets } = await setup();
  await twoSets();
  await log(0, 160);
  await log(1, 100);
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  await session(db, '2025-05-03', 'in_progress');
  await log(0, 160, { logged_date: '2025-05-03' });
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  expect((await alerts()).one_rm_updates).toEqual([]);
  await log(1, 100, { logged_date: '2025-05-03' });
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  expect((await alerts()).one_rm_updates).toMatchObject([{ source_date: '2025-05-03' }]);
});

it('2: a future-dated set keeps the athlete marked until its day is over', async () => {
  const { db, log, profile, sweep } = await setup();
  const later = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  await log(1, 170, { logged_date: later });
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  const marks = () => db.selectFrom('training_one_rm_pending').select('student_id').execute();
  expect(await marks()).toEqual([{ student_id: users.trainee }]);
  // Days later nothing about the set looks recent any more. The mark is enough.
  const old = new Date(Date.now() - 30 * 86400000);
  await db.updateTable('set_logs').set({ logged_at: old, logged_date: earlier }).execute();
  await db.updateTable('training_sessions').set({ updated_at: old }).execute();
  await sweep();
  expect((await profile()).squat_1rm_kg).toBe('170.00');
  expect(await marks()).toEqual([]);
});

it('2.1: a set logged with zero reps proves nothing', async () => {
  const { log, profile } = await setup();
  await log(0, 180, { reps: 0 });
  expect((await profile()).squat_1rm_kg).toBe('152.50');
});

it('10a: switching stance cannot bring back a weight the coach passed over', async () => {
  const { db, log, profile, lower, sweep } = await setup({
    prepare: async (db) => {
      await db.updateTable('exercises').set({ competition_stance: 'high_bar' }).execute();
      await db
        .updateTable('student_onboarding_profiles')
        .set({ squat_stance: 'high_bar' })
        .execute();
    },
  });
  await log(0, 180);
  expect((await profile()).squat_1rm_kg).toBe('180.00');
  await db.updateTable('student_onboarding_profiles').set({ squat_stance: 'low_bar' }).execute();
  await lower();
  await db.updateTable('student_onboarding_profiles').set({ squat_stance: 'high_bar' }).execute();
  await db.insertInto('training_one_rm_pending').values({ student_id: users.trainee }).execute();
  await sweep();
  expect((await profile()).squat_1rm_kg).toBe('140.00');
});

it.each(['raised', 'history', 'same day'])(
  '2.6: a set at the profile limit never becomes the value (%s)',
  async (scenario) => {
    const { log, profile } = await setup();
    if (scenario === 'raised') await log(0, 155);
    if (scenario === 'history') await log(1, 1000, { logged_date: earlier });
    else await log(0, 1000);
    if (scenario !== 'raised') await log(scenario === 'history' ? 0 : 1, 155);
    expect((await profile()).squat_1rm_kg).toBe(scenario === 'raised' ? '155.00' : '152.50');
  },
);

it('11: only the newest current automatic change within 14 days is visible to a bound coach', async () => {
  const { db, log, alerts, ctx } = await setup();
  await log(0, 155);
  await log(1, 160);
  await db
    .insertInto('training_one_rm_changes')
    .values({
      student_id: users.trainee,
      lift: 'deadlift',
      source: 'meet',
      from_kg: 150,
      to_kg: 162.5,
      created_at: new Date(Date.now() - 15 * 86400000),
    })
    .execute();
  expect((await alerts()).one_rm_updates).toEqual([
    {
      id: expect.any(String),
      student_id: users.trainee,
      lift: 'squat',
      source: 'training',
      from_kg: '155.00',
      to_kg: '160.00',
      source_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      created_at: expect.any(String),
    },
  ]);
  expect((await alerts(ctx.otherCoachToken)).one_rm_updates).toEqual([]);
});

const meets = '/students/me/meet-results';
const coachMeets = '/coach/students/' + users.trainee + '/meet-results';
const deadlift = (kg: number) => ({
  name: 'Test',
  event: 'deadlift',
  meet_date: '2025-12-05',
  federation: 'IPF',
  weight_class: '83',
  bodyweight_kg: 82,
  entry_mode: 'best',
  best: { deadlift: kg },
});

it('1: default off keeps prompts, legacy adoption audits the coach, and there are no automatic alerts', async () => {
  const { api, student, coach, db, log, profile, alerts } = await setup({ enabled: false });
  await log(0, 155);
  const saved = await api.post(meets).set(student).send(deadlift(170)).expect(201);
  expect(await profile()).toMatchObject({ squat_1rm_kg: '152.50', deadlift_1rm_kg: '162.50' });
  expect(await alerts()).toMatchObject({ one_rm_updates: [], one_rm_auto_update: false });
  expect((await alerts()).meet_prompts).toHaveLength(1);
  await api
    .post(coachMeets + '/' + String(saved.body.id) + '/one-rm-prompt')
    .set(coach)
    .send({ action: 'adopt', one_rm: { deadlift_1rm_kg: '169' } })
    .expect(200);
  expect(
    await db
      .selectFrom('training_one_rm_changes')
      .select(['actor_id', 'source', 'to_kg'])
      .execute(),
  ).toEqual([{ source: 'coach', actor_id: users.coach, to_kg: 169 }]);
});

it.each(['self', 'ended', 'self_train_student'])(
  '8: %s cannot trigger training or meet raises',
  async (mode) => {
    const { db, api, student, log, profile, sweep } = await setup();
    if (mode === 'self')
      await db
        .insertInto('self_train_profiles')
        .values({ user_id: users.trainee, training_mode: 'self' })
        .execute();
    else if (mode === 'ended')
      await db.updateTable('bind_requests').set({ status: 'ended' }).execute();
    else
      await db
        .updateTable('users')
        .set({ role: 'self_train_student' })
        .where('id', '=', users.trainee)
        .execute();
    await log(0, 155);
    await api.post(meets).set(student).send(deadlift(170)).expect(201);
    await sweep();
    expect(await profile()).toMatchObject({ squat_1rm_kg: '152.50', deadlift_1rm_kg: '162.50' });
  },
);

it('9/10: a single-lift meet is adopted on save and follows later corrections of that meet', async () => {
  const { api, student, coach, db, profile, alerts } = await setup();
  const saved = await api.post(meets).set(student).send(deadlift(170)).expect(201);
  expect(await profile()).toMatchObject({
    squat_1rm_kg: '152.50',
    bench_1rm_kg: null,
    deadlift_1rm_kg: '170.00',
  });
  // The automatic rule never answers the legacy prompt for the coach.
  expect(
    (
      await db
        .selectFrom('meet_results')
        .select('one_rm_prompt_resolved_at')
        .executeTakeFirstOrThrow()
    ).one_rm_prompt_resolved_at,
  ).toBeNull();
  expect((await api.get(coachMeets).set(coach).expect(200)).body.one_rm_prompt).toBeNull();
  expect(await alerts()).toMatchObject({
    one_rm_auto_update: true,
    meet_prompts: [],
    one_rm_updates: [
      { source: 'meet', lift: 'deadlift', source_date: '2025-12-05', to_kg: '170.00' },
    ],
  });
  const path = meets + '/' + String(saved.body.id);
  await api.put(path).set(student).send(deadlift(165)).expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('165.00');
  await api.put(path).set(student).send(deadlift(175)).expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('175.00');
  await api.put(path).set(student).send(deadlift(160)).expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('162.50');
  expect((await alerts()).one_rm_updates).toEqual([]);
});

it('9: each lift is attributed to its winning meet inside the window', async () => {
  const { api, student, profile, alerts, setOneRm } = await setup();
  const older = (
    await api
      .post(meets)
      .set(student)
      .send({ ...deadlift(180), name: 'Older', meet_date: '2025-12-04' })
      .expect(201)
  ).body as { id: string };
  await api
    .post(meets)
    .set(student)
    .send({
      ...deadlift(170),
      event: 'three_lift',
      best: { squat: 160, bench: null, deadlift: 170 },
    })
    .expect(201);
  expect(await profile()).toMatchObject({ squat_1rm_kg: '160.00', deadlift_1rm_kg: '180.00' });
  expect((await alerts()).one_rm_updates).toContainEqual(
    expect.objectContaining({ lift: 'deadlift', source_date: '2025-12-04' }),
  );
  await setOneRm({ deadlift_1rm_kg: '150' });
  await api
    .put(meets + '/' + older.id)
    .set(student)
    .send({ ...deadlift(140), name: 'Older', meet_date: '2025-12-04' })
    .expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('150.00');
});

it('9/10a: after the coach lowers it, meets on record stay out; a new or raised one counts', async () => {
  const { api, student, profile, setOneRm } = await setup();
  const saved = await api.post(meets).set(student).send(deadlift(170)).expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('170.00');
  await setOneRm({ deadlift_1rm_kg: '150' });
  const path = meets + '/' + String(saved.body.id);
  await api.put(path).set(student).send(deadlift(160)).expect(200);
  await api.put(path).set(student).send(deadlift(170)).expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('150.00');
  await api
    .post(meets)
    .set(student)
    .send({ ...deadlift(0), name: 'Bench only', event: 'bench', best: { bench: 100 } })
    .expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('150.00');
  // Lower than the one the coach passed over, but new: it counts.
  await api
    .post(meets)
    .set(student)
    .send({ ...deadlift(165), name: 'Later', meet_date: '2025-12-20' })
    .expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('165.00');
  await setOneRm({ deadlift_1rm_kg: '150' });
  // Corrected above what the coach saw: that is new information too.
  await api
    .put(path)
    .set(student)
    .send({ ...deadlift(172.5), meet_date: '2025-12-19' })
    .expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('172.50');
});

it('10b: a meet raise does not swallow a heavier set from the day still in progress', async () => {
  const { api, student, log, profile, twoSets } = await setup();
  await twoSets();
  await log(0, 170);
  await api
    .post(meets)
    .set(student)
    .send({
      ...deadlift(170),
      event: 'three_lift',
      best: { squat: 160, bench: null, deadlift: 170 },
    })
    .expect(201);
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  await log(1, 110);
  expect((await profile()).squat_1rm_kg).toBe('170.00');
});

it('14: upgrading an existing athlete preserves the profile, actual PR, e1RM and meet history', async () => {
  const { api, db, student, coach, log } = await setup({
    enabled: false,
    beforeOneRmMigration: true,
  });
  await log(0, 155, { reps: 3 });
  await api.post(meets).set(student).send(deadlift(170)).expect(201);
  const path = '/coach/students/' + users.trainee;
  const snapshot = async () => ({
    profile: (
      await api
        .get('/students/' + users.trainee + '/onboarding')
        .set(student)
        .expect(200)
    ).body,
    events: (
      await api
        .get(path + '/events')
        .set(coach)
        .expect(200)
    ).body.events,
    stats: (
      await api
        .get(path + '/exercise-stats')
        .set(coach)
        .expect(200)
    ).body,
    results: (await api.get(coachMeets).set(coach).expect(200)).body,
  });
  const before = await snapshot();
  expect(before.profile.squat_1rm_kg).toBe('152.50');
  expect(before.events).toContainEqual(expect.objectContaining({ event_type: 'pr_e1rm' }));
  expect(before.stats.e1rm.squat.value).toBe('170.50');
  expect(before.results.items[0].deadlift_best_kg).toBe('170.00');
  await sql.raw(readFileSync('db/migrations/0120-training-one-rm-changes.sql', 'utf8')).execute(db);
  expect(await snapshot()).toEqual(before);
});

it('14: turning the switch on adopts nothing that was already on record', async () => {
  const { db, api, student, log, profile, sweep } = await setup({
    prepare: async (db) => {
      await rawSet(db, 160);
      // One meet the coach dismissed, one whose prompt is still open.
      for (const resolved of [new Date(), null])
        await db
          .insertInto('meet_results')
          .values({
            student_id: users.trainee,
            name: 'Old',
            event: 'deadlift',
            meet_date: '2025-12-05',
            federation: 'IPF',
            weight_class: '83',
            equipment: 'raw',
            bodyweight_kg: '82',
            entry_mode: 'best',
            lights_recorded: false,
            deadlift_best_kg: '170',
            one_rm_prompt_resolved_at: resolved,
          })
          .execute();
    },
  });
  await sweep();
  // Replaying a day from months ago, or re-saving an old meet, is not news either.
  await session(db, earlier, 'completed');
  await log(0, 160, { logged_date: earlier });
  const { id } = await db.selectFrom('meet_results').select('id').executeTakeFirstOrThrow();
  await api
    .put(meets + '/' + id)
    .set(student)
    .send(deadlift(170))
    .expect(200);
  expect(await profile()).toMatchObject({ squat_1rm_kg: '152.50', deadlift_1rm_kg: '162.50' });
});

it('an athlete who never got a baseline starts from what is on record: missed, never invented', async () => {
  const { log, profile } = await setup({ seed: false });
  await log(0, 155);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  await log(1, 157.5);
  expect((await profile()).squat_1rm_kg).toBe('157.50');
});

const bindPath = async (db: Db, coach = users.coach) => {
  const { id } = await db
    .selectFrom('bind_requests')
    .select('id')
    .where('coach_id', '=', coach)
    .executeTakeFirstOrThrow();
  return '/coach/bind-requests/' + id + '/accept';
};
async function rebind(env: Awaited<ReturnType<typeof setup>>) {
  // Columns the accept route writes that this fixture's table predates.
  await sql`ALTER TABLE bind_requests ADD COLUMN skip_reason text`.execute(env.db);
  await env.db
    .updateTable('bind_requests')
    .set({ status: 'pending', expired_at: new Date(Date.now() + 86400000) })
    .execute();
  await env.api
    .post(await bindPath(env.db))
    .set(env.coach)
    .send({ skip_evaluation: true })
    .expect(200);
}

it.each([
  ['finishes light', 100, '140.00'],
  ['goes heavier', 180, '180.00'],
])(
  '8: sets uploaded while unbound are history after re-binding (%s)',
  async (_, next, expected) => {
    const env = await setup();
    const { db, log, lower, profile, twoSets } = env;
    await twoSets();
    await lower();
    await db.updateTable('bind_requests').set({ status: 'ended' }).execute();
    await log(0, 170);
    await rebind(env);
    await log(0, 170);
    expect((await profile()).squat_1rm_kg).toBe('140.00');
    await log(1, next);
    expect((await profile()).squat_1rm_kg).toBe(expected);
  },
);

it('11: a new coach is not shown raises from before their binding', async () => {
  const { db, log, alerts, ctx } = await setup();
  await log(0, 155);
  expect((await alerts()).one_rm_updates).toHaveLength(1);
  await db.updateTable('bind_requests').set({ status: 'ended' }).execute();
  await db
    .insertInto('bind_requests')
    .values({
      student_id: users.trainee,
      coach_id: users.otherCoach,
      status: 'accepted',
      responded_at: new Date(),
      expired_at: new Date(),
    })
    .execute();
  // Even before the binding's own baseline is written.
  expect((await alerts(ctx.otherCoachToken)).one_rm_updates).toEqual([]);
  expect((await alerts()).one_rm_updates).toEqual([]);
});

it('R4: a value the athlete types in before finishing onboarding becomes the baseline', async () => {
  const { api, student, log, profile, lower, twoSets, db } = await setup();
  await sql`ALTER TABLE student_onboarding_profiles ADD COLUMN completed_at timestamptz`.execute(
    db,
  );
  await twoSets();
  await lower();
  await api.put('/students/me/onboarding').set(student).send({ squat_1rm_kg: 150 }).expect(200);
  expect(
    await db
      .selectFrom('training_one_rm_changes')
      .select(['source', 'from_kg', 'to_kg'])
      .where('lift', '=', 'squat')
      .orderBy('revision', 'desc')
      .limit(1)
      .execute(),
  ).toEqual([{ source: 'baseline', from_kg: 140, to_kg: 150 }]);
  await log(0, 170);
  await log(1, 100);
  expect((await profile()).squat_1rm_kg).toBe('170.00');
  await api.post(meets).set(student).send(deadlift(170)).expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('170.00');
});

const transactions = (texts: string[]) => {
  const groups: string[][] = [];
  for (const text of texts) {
    if (text === 'begin') groups.push([]);
    const match =
      /from "(users|bind_requests|student_onboarding_profiles)".* for (?:no key update|share|update)$/.exec(
        text,
      );
    if (match?.[1])
      groups
        .at(-1)
        ?.push(
          match[1] === 'users' && !text.endsWith('for no key update')
            ? 'incompatible user lock'
            : match[1],
        );
  }
  return groups.map((group) => [...new Set(group)]).filter((group) => group.length);
};

it.each(['coach-off', 'training', 'meet', 'delete'])(
  'lock order: %s takes student, then accepted bond, then profile',
  async (path) => {
    const texts: string[] = [];
    const { log, lower, api, student } = await setup({
      enabled: path !== 'coach-off',
      afterQuery: (text) => {
        texts.push(text);
        return Promise.resolve();
      },
    });
    const extra = path === 'delete' ? await log(1, 100) : undefined;
    texts.length = 0;
    if (path === 'coach-off') await lower();
    else if (path === 'training') await log(0, 155);
    else if (path === 'meet') await api.post(meets).set(student).send(deadlift(170)).expect(201);
    else
      await api
        .delete('/sets/' + String(extra?.body.id))
        .set(student)
        .expect(204);
    const order = ['users', 'bind_requests', 'student_onboarding_profiles'];
    const seen = transactions(texts);
    // Every transaction that locks more than the student takes the student first.
    for (const locks of seen) {
      expect(locks).toEqual(order.filter((table) => locks.includes(table)));
      if (locks.length > 1 && locks.includes('bind_requests')) expect(locks[0]).toBe('users');
    }
    expect(seen).toContainEqual(order);
  },
);

it('S4: legacy PR accepts a non-assumed trigger with filled_by=hold', async () => {
  let inserted = false;
  const { log, db, events } = await setup({
    enabled: false,
    afterQuery: async (text) => {
      if (text.startsWith('insert into "set_logs"')) inserted = true;
      if (inserted && text === 'commit') {
        inserted = false;
        await db.updateTable('set_logs').set({ filled_by: 'hold', assumed: false }).execute();
      }
    },
  });
  await log(0, 155);
  expect(
    (await db.selectFrom('set_logs').select('filled_by').executeTakeFirstOrThrow()).filled_by,
  ).toBe('hold');
  expect(await events('pr_e1rm')).toHaveLength(1);
});

const prArtifacts = async (db: Db) => ({
  events: (
    await db.selectFrom('student_events').select('id').where('event_type', '=', 'pr_e1rm').execute()
  ).length,
  signals: (
    await db
      .selectFrom('student_signals')
      .select('id')
      .where('signal_type', '=', 'pr_congrats')
      .execute()
  ).length,
  pushes: (
    await db
      .selectFrom('notification_outbox')
      .select('aggregate_id')
      .where('event_type', '=', 'pr_congrats')
      .execute()
  ).length,
});

it.each([false, true])(
  'PR first: a lighter set whose hook runs first still leaves one PR, signal and push (auto=%s)',
  async (enabled) => {
    let stage = 'start';
    const { log, db, profile } = await setup({
      enabled,
      push: true,
      afterQuery: async (text) => {
        if (stage === 'start' && text.startsWith('insert into "set_logs"')) stage = 'written';
        if (stage === 'written' && text === 'commit') {
          stage = 'delayed';
          await log(1, 110);
        }
      },
    });
    await log(0, 155);
    expect(stage).toBe('delayed');
    expect((await profile()).squat_1rm_kg).toBe(enabled ? '155.00' : '152.50');
    expect(await prArtifacts(db)).toEqual({ events: 1, signals: 1, pushes: 1 });
  },
);

it.each([
  ['unrelated meet', '155.00'],
  ['same-lift meet at 160', '160.00'],
  ['same-lift meet at 155', '155.00'],
  ['delete', '155.00'],
])(
  'PR first: a %s that raises between the finished day and its PR check does not swallow the PR',
  async (entry, expected) => {
    let stage = 'idle';
    const squat = /at (\d+)/.exec(entry)?.[1];
    const env = await setup({
      push: true,
      afterQuery: async (text) => {
        if (stage === 'armed' && text.startsWith('update "training_sessions"')) stage = 'finished';
        if (stage === 'finished' && text === 'commit') {
          stage = 'interleaved';
          if (entry === 'delete')
            await env.api
              .delete('/sets/' + extra)
              .set(env.student)
              .expect(204);
          else
            await env.api
              .post(meets)
              .set(env.student)
              .send(
                squat
                  ? {
                      ...deadlift(0),
                      event: 'three_lift',
                      meet_date: '2020-01-01',
                      best: { squat: Number(squat), bench: null, deadlift: 100 },
                    }
                  : { ...deadlift(0), name: 'Bench only', event: 'bench', best: { bench: 100 } },
              )
              .expect(201);
        }
      },
    });
    await env.twoSets();
    const extra = String((await env.log(2, 100)).body.id);
    await env.log(0, 155);
    stage = 'armed';
    await env.log(1, 100);
    expect(stage).toBe('interleaved');
    expect((await env.profile()).squat_1rm_kg).toBe(expected);
    expect(await prArtifacts(env.db)).toEqual({ events: 1, signals: 1, pushes: 1 });
  },
);

it.each(['set', 'meet', 'delete'])(
  '10c: a %s whose reconcile fails still succeeds and is repaired by the sweep',
  async (entry) => {
    const { state, afterQuery } = failingOnce();
    const { api, student, log, profile, sweep } = await setup({ afterQuery });
    if (entry === 'set') {
      state.armed = true;
      await log(0, 155);
      expect((await profile()).squat_1rm_kg).toBe('152.50');
      await sweep();
      expect((await profile()).squat_1rm_kg).toBe('155.00');
    } else if (entry === 'meet') {
      state.armed = true;
      await api.post(meets).set(student).send(deadlift(170)).expect(201);
      expect((await profile()).deadlift_1rm_kg).toBe('162.50');
      await sweep();
      expect((await profile()).deadlift_1rm_kg).toBe('170.00');
    } else {
      await log(0, 155);
      const extra = await log(1, 160);
      state.armed = true;
      await api
        .delete('/sets/' + String(extra.body.id))
        .set(student)
        .expect(204);
      expect((await profile()).squat_1rm_kg).toBe('160.00');
      await sweep();
      expect((await profile()).squat_1rm_kg).toBe('155.00');
    }
    expect(state.armed).toBe(false);
  },
);

it('10c: the first raise does not depend on which request reconciles first', async () => {
  const { state, afterQuery } = failingOnce();
  const { api, student, log, profile } = await setup({ afterQuery });
  state.armed = true;
  await log(0, 155);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  // An unrelated request is the first to reconcile this athlete.
  await api
    .post(meets)
    .set(student)
    .send({ ...deadlift(0), name: 'Bench only', event: 'bench', best: { bench: 100 } })
    .expect(201);
  expect((await profile()).squat_1rm_kg).toBe('155.00');
});

it('10c: a failed take-back of an old raise is still found by the sweep', async () => {
  const { state, afterQuery } = failingOnce();
  const { db, log, profile, sweep } = await setup({ afterQuery });
  await log(0, 155);
  const old = new Date(Date.now() - 30 * 86400000);
  await db.updateTable('training_one_rm_changes').set({ created_at: old }).execute();
  await db.updateTable('set_logs').set({ logged_at: old }).execute();
  await db.updateTable('training_sessions').set({ updated_at: old }).execute();
  state.armed = true;
  await log(0, 155, { logged_date: earlier, completed: false });
  await db.updateTable('set_logs').set({ logged_at: old }).execute();
  await db.updateTable('training_sessions').set({ updated_at: old }).execute();
  expect((await profile()).squat_1rm_kg).toBe('155.00');
  await sweep();
  expect((await profile()).squat_1rm_kg).toBe('152.50');
});

it('10c: deleting an old set that was holding the value back is not lost when its recompute fails', async () => {
  const { state, afterQuery } = failingOnce();
  const { db, api, student, log, profile, sweep } = await setup({ afterQuery });
  const blocker = await log(1, 1000);
  await log(0, 155);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  const old = new Date(Date.now() - 30 * 86400000);
  await db.updateTable('set_logs').set({ logged_at: old }).execute();
  await db.updateTable('training_sessions').set({ updated_at: old }).execute();
  state.armed = true;
  await api
    .delete('/sets/' + String(blocker.body.id))
    .set(student)
    .expect(204);
  expect(state.armed).toBe(false);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  await sweep();
  expect((await profile()).squat_1rm_kg).toBe('155.00');
});

it('9: a meet the coach dismissed before it was adopted stays out; an adopted one stays in', async () => {
  const { state, afterQuery } = failingOnce();
  const { api, student, coach, profile, sweep } = await setup({ afterQuery });
  const prompt = (id: string) =>
    api
      .post(coachMeets + '/' + id + '/one-rm-prompt')
      .set(coach)
      .send({ action: 'dismiss' })
      .expect(200);
  state.armed = true;
  const pending = await api.post(meets).set(student).send(deadlift(170)).expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('162.50');
  await prompt(String(pending.body.id));
  await sweep();
  expect((await profile()).deadlift_1rm_kg).toBe('162.50');
  // Adopted first, then swept up when the coach answers a later meet's prompt.
  await api
    .post(meets)
    .set(student)
    .send({ ...deadlift(175), name: 'Adopted', meet_date: '2025-12-06' })
    .expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('175.00');
  const later = await api
    .post(meets)
    .set(student)
    .send({
      ...deadlift(0),
      name: 'Bench',
      event: 'bench',
      meet_date: '2025-12-07',
      best: { bench: 100 },
    })
    .expect(201);
  await prompt(String(later.body.id));
  expect((await profile()).deadlift_1rm_kg).toBe('175.00');
});

it('8: back from training alone, what was entered meanwhile is history', async () => {
  const { db, api, student, profile } = await setup();
  // The fixture only stubs this table. The mode route needs the real columns.
  for (const column of [
    'defaults_seeded_at timestamptz',
    'sync_seq bigint DEFAULT 0',
    'updated_at timestamptz',
  ])
    await sql.raw('ALTER TABLE self_train_profiles ADD COLUMN ' + column).execute(db);
  await sql
    .raw(selfTrainMigration().replace(/CREATE TABLE IF NOT EXISTS self_train_profiles[^;]*;/, ''))
    .execute(db);
  const mode = (training_mode: 'self' | 'coached') =>
    api.put('/self-train/mode').set(student).send({ training_mode }).expect(200);
  await mode('self');
  await api.post(meets).set(student).send(deadlift(170)).expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('162.50');
  await mode('coached');
  expect((await profile()).deadlift_1rm_kg).toBe('162.50');
  expect(
    await db
      .selectFrom('training_one_rm_changes')
      .select(['source', 'to_kg'])
      .where('lift', '=', 'deadlift')
      .orderBy('revision', 'desc')
      .limit(1)
      .execute(),
  ).toEqual([{ source: 'baseline', to_kg: 162.5 }]);
  await api
    .post(meets)
    .set(student)
    .send({ ...deadlift(172.5), name: 'Later', meet_date: '2025-12-06' })
    .expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('172.50');
});
