import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import {
  createPublishedPlan,
  ids as users,
  makeContext as sessionContext,
} from './helpers/studentActions';

import { expect, it, onTestFinished } from 'vitest';
import { auth, ids, makeContext } from './helpers/bindEval';
import { supertestApp } from './helpers/supertest';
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
      .select(['source', 'actor_id', 'lift', 'from_kg', 'to_kg'])
      .orderBy('created_at')
      .execute(),
  ).toEqual([
    { source: 'coach', actor_id: ids.coach, lift: 'squat', from_kg: null, to_kg: 155 },
    { source: 'coach', actor_id: ids.coach, lift: 'squat', from_kg: 155, to_kg: 140 },
  ]);
});

async function setup(
  enabled = true,
  beforeOneRmMigration = false,
  afterQuery: (text: string) => Promise<void> = () => Promise.resolve(),
  push = false,
) {
  const ctx = await sessionContext(undefined, {
    beforeOneRmMigration,
    afterQuery,
    config: { ONE_RM_AUTO_UPDATE: enabled, PUSH_ENABLED: push },
  });
  const { db } = ctx;
  onTestFinished(() => db.destroy());
  await sql
    .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
    .execute(db);
  await db.deleteFrom('bind_requests').where('coach_id', '=', users.otherCoach).execute();
  // Coached long before any fixture day, as in production. Evidence must settle after this.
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
  const lower = () =>
    api
      .put('/coach/students/' + users.trainee + '/one-rm')
      .set(coach)
      .send({ squat_1rm_kg: '140' })
      .expect(200);
  return { ctx, db, api, student, coach, plan, log, profile, alerts, lower };
}

it.each([1, 3])(
  '2/4: waits for the last set, then records 155 x %i at actual weight',
  async (reps) => {
    const { db, plan, log, profile } = await setup();
    await db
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
    await db
      .insertInto('set_logs')
      .values({
        student_id: users.trainee,
        exercise_id: users.exercise,
        plan_exercise_id: null,
        adhoc: true,
        logged_date: '2025-01-01',
        completed: true,
        weight_kg: '150',
        reps: 1,
        set_index: 0,
      })
      .execute();
    await log(0, 155, { reps });
    expect((await profile()).squat_1rm_kg).toBe('152.50');
    await log(1, 110);
    expect((await profile()).squat_1rm_kg).toBe('155.00');
    await log(2, 157.5);
    expect((await profile()).squat_1rm_kg).toBe('157.50');
  },
);

it('5: coach decrease stands until a new day beats the historical max', async () => {
  const { db, log, profile, lower } = await setup();
  await db
    .insertInto('set_logs')
    .values({
      student_id: users.trainee,
      exercise_id: users.exercise,
      plan_exercise_id: null,
      adhoc: true,
      logged_date: '2025-01-01',
      completed: true,
      weight_kg: '155',
      reps: 1,
      set_index: 0,
    })
    .execute();
  await lower();
  await log(0, 145);
  expect((await profile()).squat_1rm_kg).toBe('140.00');
  await log(1, 157.5);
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

it('10: corrections, uncheck and deletion restore the original baseline, but never overwrite the coach', async () => {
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
  const { api, student, coach, db, log, profile, alerts } = await setup(false);
  await log(0, 155);
  const saved = await api.post(meets).set(student).send(deadlift(170)).expect(201);
  expect(await profile()).toMatchObject({ squat_1rm_kg: '152.50', deadlift_1rm_kg: '162.50' });
  expect((await alerts()).one_rm_updates).toEqual([]);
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
    const { db, api, student, log, profile } = await setup();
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
    expect(await profile()).toMatchObject({ squat_1rm_kg: '152.50', deadlift_1rm_kg: '162.50' });
  },
);

it('9/10: single lift is resolved on save and reverts when PUT lowers it below baseline', async () => {
  const { api, student, coach, db, profile, alerts } = await setup();
  const saved = await api.post(meets).set(student).send(deadlift(170)).expect(201);
  expect(await profile()).toMatchObject({
    squat_1rm_kg: '152.50',
    bench_1rm_kg: null,
    deadlift_1rm_kg: '170.00',
  });
  expect(
    (
      await db
        .selectFrom('meet_results')
        .select('one_rm_prompt_resolved_at')
        .executeTakeFirstOrThrow()
    ).one_rm_prompt_resolved_at,
  ).not.toBeNull();
  expect((await api.get(coachMeets).set(coach).expect(200)).body.one_rm_prompt).toBeNull();
  expect(await alerts()).toMatchObject({
    meet_prompts: [],
    one_rm_updates: [
      { source: 'meet', lift: 'deadlift', source_date: '2025-12-05', to_kg: '170.00' },
    ],
  });
  const path = meets + '/' + String(saved.body.id);
  await api.put(path).set(student).send(deadlift(165)).expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('165.00');
  await api.put(path).set(student).send(deadlift(175)).expect(200);
  // The meet was created after the anchor, so its corrected result still counts.
  expect((await profile()).deadlift_1rm_kg).toBe('175.00');
  await api.put(path).set(student).send(deadlift(160)).expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('162.50');
  expect((await alerts()).one_rm_updates).toEqual([]);
});

it('10: moving and unchecking the winning set reconciles its original day', async () => {
  const { log, profile, alerts } = await setup();
  await log(0, 155);
  await log(0, 150, { logged_date: '2025-05-01', completed: false });
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  expect((await alerts()).one_rm_updates).toEqual([]);
});

it('keeps out-of-range logs from breaking settlement or exceeding the profile limit', async () => {
  const { log, profile } = await setup();
  await log(0, 1000);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
});

it('14: upgrading an existing athlete preserves the profile, actual PR, e1RM and meet history', async () => {
  const { api, db, student, coach, log } = await setup(false, true);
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

it('9: each lift is attributed to its winning meet inside the window', async () => {
  const { api, db, student, coach, profile, alerts } = await setup();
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
  expect(
    await db
      .selectFrom('meet_results')
      .select('id')
      .where('one_rm_prompt_resolved_at', 'is', null)
      .execute(),
  ).toEqual([]);
  await api
    .put('/coach/students/' + users.trainee + '/one-rm')
    .set(coach)
    .send({ deadlift_1rm_kg: '150' })
    .expect(200);
  await api
    .put(meets + '/' + older.id)
    .set(student)
    .send({ ...deadlift(140), name: 'Older', meet_date: '2025-12-04' })
    .expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('150.00');
});

it.each(['coach-off', 'training', 'meet'])(
  'S1/S3 %s locks student before accepted bond before profile',
  async (path) => {
    const locks: string[] = [];
    const { log, lower, api, student } = await setup(path !== 'coach-off', false, (text) => {
      const match =
        /from "(users|bind_requests|student_onboarding_profiles)".* for (?:no key update|share|update)$/.exec(
          text,
        );
      if (match?.[1])
        locks.push(
          match[1] === 'users' && !text.endsWith('for no key update')
            ? 'incompatible user lock'
            : match[1],
        );
      return Promise.resolve();
    });
    locks.length = 0;
    if (path === 'coach-off') await lower();
    else if (path === 'training') await log(0, 155);
    else await api.post(meets).set(student).send(deadlift(170)).expect(201);
    expect([...new Set(locks)]).toEqual(['users', 'bind_requests', 'student_onboarding_profiles']);
  },
);

it('S4: legacy PR accepts a non-assumed trigger with filled_by=hold', async () => {
  let inserted = false;
  const { log, db } = await setup(false, false, async (text) => {
    if (text.startsWith('insert into "set_logs"')) inserted = true;
    if (inserted && text === 'commit') {
      inserted = false;
      await db.updateTable('set_logs').set({ filled_by: 'hold', assumed: false }).execute();
    }
  });
  await log(0, 155);
  expect(
    (await db.selectFrom('set_logs').select('filled_by').executeTakeFirstOrThrow()).filled_by,
  ).toBe('hold');
  expect(
    await db
      .selectFrom('student_events')
      .select('id')
      .where('event_type', '=', 'pr_e1rm')
      .execute(),
  ).toHaveLength(1);
});

it.each([false, true])(
  'S2: lighter hook first still emits one PR, signal and push (auto=%s)',
  async (enabled) => {
    let stage = 'start';
    const { log, db, profile } = await setup(
      enabled,
      false,
      async (text) => {
        if (stage === 'start' && text.startsWith('insert into "set_logs"')) stage = 'written';
        if (stage === 'written' && text === 'commit') {
          stage = 'delayed';
          await log(1, 110);
        }
      },
      true,
    );
    await log(0, 155);
    expect(stage).toBe('delayed');
    expect((await profile()).squat_1rm_kg).toBe(enabled ? '155.00' : '152.50');
    expect(
      await db
        .selectFrom('student_events')
        .select('id')
        .where('event_type', '=', 'pr_e1rm')
        .execute(),
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom('student_signals')
        .select('id')
        .where('signal_type', '=', 'pr_congrats')
        .execute(),
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom('notification_outbox')
        .select('aggregate_id')
        .where('event_type', '=', 'pr_congrats')
        .execute(),
    ).toHaveLength(1);
  },
);

const earlier = '2025-05-01';
async function settled(
  db: Awaited<ReturnType<typeof setup>>['db'],
  session_date = earlier,
  started_at = new Date(session_date + 'T09:00:00Z'),
) {
  await db
    .insertInto('training_sessions')
    .values({
      student_id: users.trainee,
      session_date,
      started_at,
      last_set_at: started_at,
      status: 'completed',
      completed_at: started_at,
    })
    .execute();
}
it.each(['below', 'reverted', 'moved', 'backfilled', 'date only'])(
  'F1: coach decrease survives %s set replay or correction',
  async (scenario) => {
    const { db, log, lower, profile } = await setup();
    await settled(db);
    if (scenario === 'backfilled') {
      const { id } = await db
        .insertInto('set_logs')
        .values({
          student_id: users.trainee,
          exercise_id: users.exercise,
          plan_exercise_id: (
            await db.selectFrom('plan_exercises').select('id').executeTakeFirstOrThrow()
          ).id,
          logged_date: earlier,
          set_index: 0,
          reps: 1,
          weight_kg: '155',
          completed: true,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db.updateTable('student_onboarding_profiles').set({ squat_1rm_kg: '155' }).execute();
      await db
        .insertInto('training_one_rm_changes')
        .values({
          student_id: users.trainee,
          lift: 'squat',
          source: 'backfill',
          set_log_id: id,
          source_date: earlier,
          from_kg: 152.5,
          to_kg: 155,
        })
        .execute();
    } else {
      await log(0, scenario === 'below' ? 150 : 155);
      if (scenario === 'reverted') await log(0, 150);
    }
    await lower();
    await log(
      0,
      scenario === 'date only' ? 155 : 150,
      scenario === 'moved' || scenario === 'date only' ? { logged_date: earlier } : {},
    );
    expect((await profile()).squat_1rm_kg).toBe('140.00');
    // Heavier on a day that settled before the coach edit still does not count.
    await log(0, 157.5);
    expect((await profile()).squat_1rm_kg).toBe('140.00');
    // The next training day does.
    await settled(db, '2025-05-03', new Date());
    await log(0, 157.5, { logged_date: '2025-05-03' });
    expect((await profile()).squat_1rm_kg).toBe('157.50');
  },
);

it('F2: older 160 without a session cannot invalidate the unchanged 155 source', async () => {
  const { log, profile, alerts } = await setup();
  await log(0, 155);
  const before = await alerts();
  await log(1, 160, { logged_date: earlier });
  await log(0, 155);
  expect((await profile()).squat_1rm_kg).toBe('155.00');
  expect((await alerts()).one_rm_updates).toEqual(before.one_rm_updates);
});

it.each(['retry', 'unrelated', 'new winner', 'new 154'])(
  'F3: failed move reconciliation recovers on %s sync',
  async (next) => {
    let fail = false;
    const { log, profile, alerts, db } = await setup(true, false, (text) => {
      if (fail && text.includes('from "training_one_rm_changes"')) {
        fail = false;
        return Promise.reject(new Error('transient ledger failure'));
      }
      return Promise.resolve();
    });
    await log(0, 155);
    // A second day that also settled after the first baseline.
    await settled(db, earlier, new Date());
    fail = true;
    const move = () => log(0, 150, { logged_date: earlier, completed: false });
    await move();
    expect(fail).toBe(false);
    expect((await profile()).squat_1rm_kg).toBe('155.00');
    if (next === 'new winner' || next === 'new 154') {
      const kg = next === 'new winner' ? 160 : 154;
      await log(1, kg, { logged_date: earlier });
      expect((await profile()).squat_1rm_kg).toBe(kg.toFixed(2));
      return;
    }
    if (next === 'retry') await move();
    else await log(1, 110, { logged_date: '2024-04-02' });
    expect((await profile()).squat_1rm_kg).toBe('152.50');
    expect((await alerts()).one_rm_updates).toEqual([]);
  },
);

it('F6: undoing day two reveals day one until a coach edit', async () => {
  const { log, alerts, lower, profile, db } = await setup();
  await settled(db);
  await log(0, 155, { logged_date: earlier });
  const before = (await alerts()).one_rm_updates;
  expect(before).toHaveLength(1);
  await settled(db, '2025-05-02');
  await log(1, 160, { logged_date: '2025-05-02' });
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  await log(1, 160, { completed: false });
  expect((await profile()).squat_1rm_kg).toBe('155.00');
  expect((await alerts()).one_rm_updates).toEqual(before);
  await lower();
  expect((await alerts()).one_rm_updates).toEqual([]);
});

it.each(['raised', 'history', 'same day'])(
  'F5: real 1000 kg maximum prevents a false change (%s)',
  async (scenario) => {
    const { log, profile } = await setup();
    if (scenario === 'raised') await log(0, 155);
    if (scenario === 'history') await log(1, 1000, { logged_date: earlier });
    else await log(0, 1000);
    if (scenario !== 'raised') await log(scenario === 'history' ? 0 : 1, 155);
    expect((await profile()).squat_1rm_kg).toBe(scenario === 'raised' ? '155.00' : '152.50');
  },
);

it('F1: a new set that only ties the heaviest earlier set does not raise', async () => {
  const { log, lower, profile, db, plan } = await setup();
  await settled(db);
  await db
    .insertInto('set_logs')
    .values({
      id: '00000000-0000-4000-8000-000000000001',
      student_id: users.trainee,
      exercise_id: users.exercise,
      plan_exercise_id: plan.planExerciseId,
      set_index: 0,
      logged_date: earlier,
      reps: 1,
      completed: true,
      weight_kg: '150',
    })
    .execute();
  await lower();
  await log(1, 150, { logged_date: earlier });
  // Equal to the heaviest earlier set is not a breakthrough (spec R2.2).
  expect((await profile()).squat_1rm_kg).toBe('140.00');
});
it('F1: correcting a new pending set before settlement keeps its evidence', async () => {
  const { log, lower, db, plan, profile } = await setup();
  await db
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
  await lower();
  await log(0, 165);
  await log(0, 160);
  await log(1, 110);
  expect((await profile()).squat_1rm_kg).toBe('160.00');
});

it('S3: an unbound upload does not become new evidence on replay after rebinding', async () => {
  const { log, db, lower, profile } = await setup();
  await lower();
  await db.updateTable('bind_requests').set({ status: 'ended' }).execute();
  await log(0, 160);
  // A re-bind is a new accepted request, answered after the unbound upload.
  await db
    .updateTable('bind_requests')
    .set({ status: 'accepted', responded_at: new Date() })
    .execute();
  await log(0, 160);
  expect((await profile()).squat_1rm_kg).toBe('140.00');
});

const secondSet = (db: Awaited<ReturnType<typeof setup>>['db'], plan_exercise_id: string) =>
  db
    .insertInto('plan_sets')
    .values({
      plan_exercise_id,
      set_number: 2,
      target_reps: 1,
      intensity_mode: 'weight',
      target_value: '100',
      set_type: 'working',
    })
    .execute();

it('F8: undoing the heaviest set falls back to the next heaviest of the day', async () => {
  const { log, profile, alerts, db, plan } = await setup();
  await secondSet(db, plan.planExerciseId);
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

it('F9: a meet raise does not swallow a heavier set from the day still in progress', async () => {
  const { api, student, log, profile, db, plan } = await setup();
  await secondSet(db, plan.planExerciseId);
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

it('F10: a source set moved to a day in progress waits for that day to settle', async () => {
  const { log, profile, alerts, db, plan } = await setup();
  await secondSet(db, plan.planExerciseId);
  await log(0, 160);
  await log(1, 100);
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  const started_at = new Date();
  await db
    .insertInto('training_sessions')
    .values({
      student_id: users.trainee,
      session_date: '2025-05-03',
      started_at,
      last_set_at: started_at,
      status: 'in_progress',
    })
    .execute();
  await log(0, 160, { logged_date: '2025-05-03' });
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  expect((await alerts()).one_rm_updates).toEqual([]);
  await log(1, 100, { logged_date: '2025-05-03' });
  expect((await profile()).squat_1rm_kg).toBe('160.00');
  expect((await alerts()).one_rm_updates).toMatchObject([{ source_date: '2025-05-03' }]);
});

it('F7: after the coach lowers it, old meets cannot raise it again', async () => {
  const { api, student, coach, profile } = await setup();
  const saved = await api.post(meets).set(student).send(deadlift(170)).expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('170.00');
  await api
    .put('/coach/students/' + users.trainee + '/one-rm')
    .set(coach)
    .send({ deadlift_1rm_kg: '150' })
    .expect(200);
  await api
    .put(meets + '/' + String(saved.body.id))
    .set(student)
    .send(deadlift(160))
    .expect(200);
  expect((await profile()).deadlift_1rm_kg).toBe('150.00');
  await api
    .post(meets)
    .set(student)
    .send({ ...deadlift(0), name: 'Bench only', event: 'bench', best: { bench: 100 } })
    .expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('150.00');
  // A meet entered after the coach edit is new evidence.
  await api
    .post(meets)
    .set(student)
    .send({ ...deadlift(172.5), name: 'Later', meet_date: '2025-12-06' })
    .expect(201);
  expect((await profile()).deadlift_1rm_kg).toBe('172.50');
});

it('S6: a raise whose hook failed is repaired by the next sweep', async () => {
  let fail = true;
  const { log, profile, db } = await setup(true, false, (text) => {
    if (fail && text.includes('from "training_one_rm_changes"')) {
      fail = false;
      return Promise.reject(new Error('transient ledger failure'));
    }
    return Promise.resolve();
  });
  await log(0, 155);
  expect(fail).toBe(false);
  expect((await profile()).squat_1rm_kg).toBe('152.50');
  await runSessionSweep(db, new Date(), true);
  expect((await profile()).squat_1rm_kg).toBe('155.00');
});
