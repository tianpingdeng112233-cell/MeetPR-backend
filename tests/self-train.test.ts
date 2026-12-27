import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import pino from 'pino';
import * as coachingFixture from './helpers/studentActions';
import { expect, it, onTestFinished, vi } from 'vitest';
import samples from '../specs/100-self-train/contract-samples.json';
import { createApp } from '../src/app';
import { createDb } from '../src/db/kysely';
import { auth, config, ids, signToken } from './helpers/bindEval';
import { makeMigrationDb } from './helpers/migrations';
import { beforeMigration, afterMigration, migration, custom, squat } from './helpers/self-train';
import { supertestApp } from './helpers/supertest';

const student = auth(signToken(ids.freeStudent, 'coached_student'));
const bound = auth(signToken(ids.boundStudent, 'coached_student'));
const old = auth(signToken(ids.selfTrainStudent, 'self_train_student'));
function setup() {
  const mem = makeMigrationDb();
  mem.public.none(beforeMigration);
  mem.public.none(migration());
  mem.public.none(afterMigration);
  // pg-mem lacks MVCC. Assert the transaction boundary here and interleave
  // a real commit between the reads in self-train-postgres.test.ts.
  const statements: string[] = [];
  mem.public.interceptQueries((query) => {
    statements.push(query);
    return /^start transaction isolation level repeatable read(?: read only)?;?$/i.test(query)
      ? []
      : null;
  });
  const { Pool } = mem.adapters.createPg();
  const db = createDb(new Pool());
  onTestFinished(() => db.destroy());
  const logs: string[] = [];
  const logger = pino({ level: 'warn' }, { write: (line) => logs.push(line) });
  const api = supertestApp(createApp({ db, config: { ...config, PUSH_ENABLED: true }, logger }));
  return { mem, db, api, logs, statements };
}

it('backfills both student roles only, keeps old students coached and asks only unbound new students', async () => {
  const { api, mem, db } = setup();
  expect(
    await db.selectFrom('self_train_profiles').select('user_id').orderBy('user_id').execute(),
  ).toEqual([{ user_id: ids.boundStudent }, { user_id: ids.selfTrainStudent }]);
  const path = samples.newStudent.path;
  await api.get(path).set(old).expect(200, samples.oldStudent.response);
  await api.get(path).set(student).expect(200, samples.newStudent.response);
  mem.public.none(
    `insert into bind_requests values ('${ids.freeStudent}','${ids.coach}','pending')`,
  );
  await api.get(path).set(student).expect(200, samples.oldStudent.response);
  mem.public.none("update bind_requests set status='accepted'");
  await api.get(path).set(student).expect(200, samples.oldStudent.response);
  mem.public.none(
    `update bind_requests set status='rejected'; insert into plans values ('${ids.exercise}','${ids.freeStudent}','draft')`,
  );
  await api.get(path).set(student).expect(200, samples.newStudent.response);
  mem.public.none("update plans set status='published'");
  await api.get(path).set(student).expect(200, samples.oldStudent.response);
  await api.get(path).set(bound).expect(200, samples.oldStudent.response);
  await api.get(path).expect(401);
  for (const h of [auth(signToken(ids.coach, 'coach')), auth(signToken(ids.otherCoach, 'admin'))]) {
    await api.get(path).set(h).expect(403);
    await api.put('/self-train/mode').set(h).send({ training_mode: 'self' }).expect(403);
  }
});

it.each([
  ['zh-Hans', '深蹲卧推日', '硬拉日'],
  ['zh-Hant', '深蹲臥推日', '硬拉日'],
  ['en', 'Squat & Bench Day', 'Deadlift Day'],
])('persists default day names in the initial %s locale', async (locale, first, second) => {
  const { api } = setup();
  const { mode, newStudent } = samples;
  const seeded = await api
    .put(mode.path)
    .set(student)
    .set('X-MeetPR-Locale', locale)
    .send(mode.request)
    .expect(200);
  expect(seeded.body.days).toMatchObject([{ name: first }, { name: second }]);
  const state = await api.get(newStudent.path).set(student).expect(200);
  expect(state.body.days).toEqual(seeded.body.days);
});

it('seeds ordered defaults once even after deletion and skips individual missing system lifts', async () => {
  const { api, mem, logs } = setup();
  const { mode } = samples;
  const change = (training_mode: string, headers = student) =>
    api.put(mode.path).set(headers).send({ training_mode }).expect(200);
  const result = await change('self');
  const days = result.body.days as { id: string }[];
  expect(result.body).toEqual({
    ...mode.response,
    days: mode.response.days.map((day) => ({ ...day, id: expect.any(String) })),
  });
  for (const { id } of days)
    await api
      .delete('/self-train/days/' + id)
      .set(student)
      .expect(204);
  await change('coached');
  await change('self').expect({ ...mode.response, days: [] });
  mem.public.none("delete from exercises where name='竞技卧推'");
  const partial = await change('self', old);
  expect(partial.body.days).toMatchObject([{ name: '硬拉日' }]);
  expect(logs.join('')).toContain('竞技卧推');
  await api
    .put(mode.path)
    .set(student)
    .send({ ...mode.request, user_id: ids.coach })
    .expect(400);
});

it('does not seed over checked set logs, even if history is later removed', async () => {
  const { api, mem } = setup();
  mem.public.none(
    `insert into set_logs(student_id,exercise_id,completed) values ('${ids.boundStudent}','${ids.exercise}',true)`,
  );
  const { mode } = samples;
  await api
    .put(mode.path)
    .set(bound)
    .send(mode.request)
    .expect(200, { ...mode.response, days: [] });
  mem.public.none('delete from set_logs');
  await api.put(mode.path).set(bound).send({ training_mode: 'coached' }).expect(200);
  await api
    .put(mode.path)
    .set(bound)
    .send(mode.request)
    .expect(200, { ...mode.response, days: [] });
});

it('replaces days and PR entries by owner, preserves order, supports zero and day undo', async () => {
  const { api } = setup();
  const { day, pr, editedState, deleteDay, mode } = samples;
  for (const sample of [day, pr]) {
    for (let n = 0; n < 2; n++)
      await api
        .put(sample.path)
        .set(student)
        .send(sample.request)
        .expect(sample.status, sample.response);
    await api.put(sample.path).set(bound).send(sample.request).expect(404);
    await api
      .put(sample.path)
      .set(student)
      .send({ ...sample.request, user_id: ids.coach })
      .expect(400);
  }
  await api.get(editedState.path).set(student).expect(200, editedState.response);
  await api.get(editedState.path).set(bound).expect(200, samples.oldStudent.response);
  await api
    .put(mode.path)
    .set(student)
    .send(mode.request)
    .expect(200, { ...editedState.response, training_mode: 'self', needs_choice: false });
  await api.delete(deleteDay.path).set(bound).expect(404);
  for (let n = 0; n < 2; n++)
    await api.delete(deleteDay.path).set(student).expect(deleteDay.status);
  await api.put(day.path).set(student).send(day.request).expect(200, day.response);
  await api
    .put(day.path)
    .set(student)
    .send({ ...day.request, name: '  拉日  ', exercise_ids: [squat] })
    .expect(200, { ...day.response, name: '拉日', exercise_ids: [squat] });
  await api
    .put(pr.path)
    .set(student)
    .send({ ...pr.request, weight_kg: 0 })
    .expect(200, { ...pr.response, weight_kg: 0 });
  for (const patch of [
    { weight_kg: 1000 },
    { weight_kg: -1 },
    { entry_date: '2026-02-30' },
    { lift: 'press' },
  ])
    await api
      .put(pr.path)
      .set(student)
      .send({ ...pr.request, ...patch })
      .expect(400);
  const result = await api.get(editedState.path).set(student).expect(200);
  expect(result.body.pr_entries).toEqual([{ ...pr.response, weight_kg: 0 }]);
});

it.each([samples.morning, samples.day])('accepts 24 trimmed characters', async (sample) => {
  const { api } = setup();
  const name = '🏋'.repeat(24);
  const result = await api
    .put(sample.path)
    .set(student)
    .send({ ...sample.request, name: ` ${name} ` })
    .expect(200);
  expect(result.body.name).toBe(name);
});

it('enforces 50 days on creation only and validates names and distinct exercises', async () => {
  const { api, mem } = setup();
  const { day } = samples;
  for (const patch of [
    { name: ' ' },
    { name: '蹲'.repeat(25) },
    { exercise_ids: [] },
    { exercise_ids: [squat, squat] },
  ])
    await api
      .put(day.path)
      .set(student)
      .send({ ...day.request, ...patch })
      .expect(400);
  const rows = Array.from(
    { length: 49 },
    (_, i) =>
      `(gen_random_uuid(),'${ids.freeStudent}','日',ARRAY['${squat}']::uuid[],${String(i)})`,
  );
  mem.public.none(
    'insert into self_train_days (id,user_id,name,exercise_ids,position) values ' + rows.join(','),
  );
  await api.put(day.path).set(student).send(day.request).expect(200);
  await api
    .put(day.path)
    .set(student)
    .send({ ...day.request, name: '上肢' })
    .expect(200);
  await api
    .put('/self-train/days/' + ids.exercise)
    .set(student)
    .send(day.request)
    .expect(409, { error: 'SELF_DAY_LIMIT' });
});

it('allows only own history or published custom exercises and returns hidden catalog details', async () => {
  const { api, mem } = setup();
  const { badExercise, oldStudent } = samples;
  const put = () => api.put(badExercise.path).set(student).send(badExercise.request);
  mem.public
    .none(`insert into set_logs(student_id,exercise_id,completed) values ('${ids.boundStudent}','${custom}',true);
 insert into plans values ('${ids.exercise}','${ids.freeStudent}','draft');
 insert into plan_days values ('${ids.coach}','${ids.exercise}');
 insert into plan_exercises values ('${ids.coach}','${custom}');
 update exercises set canonical_exercise_id='${squat}' where id='${custom}';
 update exercises set main_lift_family='squat' where id='${squat}';`);
  await put().expect(badExercise.status, badExercise.response);
  mem.public.none("update plans set status='published'");
  await put().expect(200);
  const catalog = await api.get('/exercises').set(student).expect(200);
  const visible = catalog.body.exercises.find((item: { id: string }) => item.id === custom);
  expect(visible).toMatchObject({ name: '教练动作', adopted: true, main_lift_family: 'squat' });
  const state = () => api.get(oldStudent.path).set(student).expect(200);
  expect((await state()).body.exercises).toEqual([]);
  mem.public.none("update plans set status='draft'");
  await put().expect(400);
  mem.public.none(
    `insert into set_logs(student_id,exercise_id,completed) values ('${ids.freeStudent}','${custom}',true)`,
  );
  await put().expect(200);
  expect((await state()).body.exercises).toEqual([visible]);
});

it('syncs two same-day workouts, retries and stale revisions without changing coaching data', async () => {
  const { api, mem } = setup();
  const { morning, evening, twoWorkouts, stale, mode } = samples;
  mem.public.none(`insert into plans values ('${ids.exercise}','${ids.boundStudent}','published');
 insert into set_logs(student_id,exercise_id,completed) values ('${ids.boundStudent}','${squat}',true)`);
  const coaching = () =>
    [
      'users',
      'bind_requests',
      'plans',
      'set_logs',
      'student_signals',
      'student_events',
      'training_sessions',
      'notification_outbox',
    ].map((table) => mem.public.many('select * from ' + table) as unknown[]);
  const before = coaching();
  for (const sample of [morning, morning, evening, stale])
    await api
      .put(sample.path)
      .set(bound)
      .send(sample.request)
      .expect(sample.status, sample.response);
  await api
    .put(morning.path)
    .set(bound)
    .send({ ...morning.request, name: '有改动' })
    .expect(409, stale.response);
  await api
    .put(morning.path)
    .set(bound)
    .send({ ...morning.request, started_at: '2026-01-02T16:00:00+08:00' })
    .expect(200, morning.response);
  for (const training_mode of ['self', 'coached', 'self'])
    await api
      .put(mode.path)
      .set(bound)
      .send({ training_mode })
      .expect(200, { ...mode.response, training_mode, days: [] });
  expect(coaching()).toEqual(before);
  await api.get(twoWorkouts.path).set(bound).expect(200, twoWorkouts.response);
  await api
    .get('/self-train/workouts?limit=1')
    .set(bound)
    .expect(200, { workouts: [morning.response], next: 1, has_more: true });
  await api
    .get('/self-train/workouts?after=1')
    .set(bound)
    .expect(200, { workouts: [evening.response], next: 2, has_more: false });
  await api
    .get(twoWorkouts.path)
    .set(student)
    .expect(200, { workouts: [], next: 0, has_more: false });
  await api
    .put(morning.path)
    .set(student)
    .send({ ...morning.request, revision: 10 })
    .expect(404);
});

it('replaces exercises and sets atomically, allows an empty draft and rejects an empty finish', async () => {
  const { api } = setup();
  const { morning, evening, empty, mode } = samples;
  await api.put(empty.path).set(student).send(empty.request).expect(empty.status, empty.response);
  await api.put(morning.path).set(student).send(morning.request).expect(200);
  await api
    .put(mode.path)
    .set(student)
    .send(mode.request)
    .expect(200, { ...mode.response, days: [] });
  const next = { ...evening.request, exercises: [], revision: 9 };
  await api
    .put(morning.path)
    .set(student)
    .send(next)
    .expect(200, { ...next, id: morning.response.id, sync_seq: 2 });
  await api
    .get('/self-train/workouts')
    .set(student)
    .expect(200, {
      workouts: [{ ...next, id: morning.response.id, sync_seq: 2 }],
      next: 2,
      has_more: false,
    });
});

it('rejects invalid workouts, unknown keys, duplicate lifts and inaccessible exercises', async () => {
  const { api } = setup();
  const { morning } = samples;
  const [exercise] = morning.request.exercises;
  if (!exercise) throw new Error('Expected an exercise');
  const [set] = exercise.sets;
  const put = (patch: object) =>
    api
      .put(morning.path)
      .set(student)
      .send({ ...morning.request, ...patch });
  for (const patch of [
    { revision: 0 },
    { revision: 2147483648 },
    { workout_date: '2999-01-01' },
    { workout_date: '2026-02-30' },
    { name: '  ' },
    { name: '字'.repeat(25) },
    { reflection: { goal: null, achieved: null, improve: '好'.repeat(201) } },
    { paused_seconds: -1 },
    { started_at: 'yesterday' },
    { ended_at: null },
    { user_id: ids.coach },
    { exercises: [exercise, exercise] },
    { exercises: Array(31).fill(exercise) },
  ])
    await put(patch).expect(400);
  for (const patch of [
    { note: '长'.repeat(201) },
    { extra: true },
    { sets: [] },
    { sets: Array(51).fill(set) },
  ])
    await put({ exercises: [{ ...exercise, ...patch }] }).expect(400);
  for (const patch of [
    { weight_kg: -1 },
    { weight_kg: 1000 },
    { rpe: 5.5 },
    { rpe: 10.5 },
    { rpe: 8.1 },
    { reps: 0 },
    { reps: 1000 },
    { failed: true },
    { extra: true },
    { completed_at: 'invalid' },
  ])
    await put({ exercises: [{ ...exercise, sets: [{ ...set, ...patch }] }] }).expect(400);
  await put({ exercises: [{ ...exercise, exercise_id: custom }] }).expect(
    400,
    samples.badExercise.response,
  );
  for (const query of ['limit=0', 'limit=501', 'after=-1', 'after=1.5', 'after=12&after=3'])
    await api
      .get('/self-train/workouts?' + query)
      .set(student)
      .expect(400);
});

it('syncs scrubbed tombstones once, rejects stale deletes and restores on a higher revision', async () => {
  const { api, db } = setup();
  const { morning, evening, deleteWorkout, tombstone, stale } = samples;
  const path = morning.path;
  for (const invalid of ['', '?revision=0', '?revision=2.5', '?revision=2147483648'])
    await api
      .delete(path + invalid)
      .set(student)
      .expect(400);
  for (const sample of [morning, evening])
    await api.put(sample.path).set(student).send(sample.request).expect(200, sample.response);
  await api.delete(deleteWorkout.path).set(bound).expect(404);
  await api
    .delete(path + '?revision=7')
    .set(student)
    .expect(409, stale.response);
  for (let i = 0; i < 2; i++)
    await api.delete(deleteWorkout.path).set(student).expect(deleteWorkout.status);
  await api.get(tombstone.path).set(student).expect(tombstone.status, tombstone.response);
  await api
    .put(path)
    .set(student)
    .send({ ...morning.request, revision: 8 })
    .expect(409, { error: 'SELF_WORKOUT_STALE', current: tombstone.response.workouts[0] });
  const stored = await db
    .selectFrom('self_workouts')
    .selectAll()
    .where('id', '=', morning.response.id)
    .executeTakeFirstOrThrow();
  expect(stored).toMatchObject({ name: null, reflection: null });
  expect(
    await db
      .selectFrom('self_workout_exercises')
      .select(['exercise_id', 'note'])
      .where('workout_id', '=', stored.id)
      .execute(),
  ).toEqual([]);
  expect(await db.selectFrom('self_workout_sets').select('id').execute()).toHaveLength(1);
  await api
    .put(path)
    .set(student)
    .send({ ...morning.request, revision: 10 })
    .expect(200, { ...morning.response, revision: 10, sync_seq: 4 });
  await api
    .get('/self-train/workouts?after=4')
    .set(student)
    .expect(200, { workouts: [], next: 4, has_more: false });
});

it('cascades account deletion through all seven tables', async () => {
  const { api, mem } = setup();
  mem.public.none(
    `insert into set_logs(student_id,exercise_id,completed) values ('${ids.freeStudent}','${custom}',true)`,
  );
  const { evening } = samples;
  await api
    .put(evening.path)
    .set(student)
    .send({
      ...evening.request,
      exercises: [
        { ...evening.request.exercises[0], exercise_id: custom },
        ...evening.request.exercises,
      ],
    })
    .expect(200);
  for (const sample of [samples.day, samples.pr])
    await api.put(sample.path).set(student).send(sample.request).expect(200);
  const tables = [
    'self_train_profiles',
    'self_train_exercises',
    'self_workouts',
    'self_workout_exercises',
    'self_workout_sets',
    'self_train_days',
    'self_pr_entries',
  ];
  const counts = () => tables.map((table) => mem.public.many('select * from ' + table).length);
  expect(counts()).toEqual([3, 1, 1, 2, 2, 1, 1]);
  await api.delete('/me').set(student).expect(204);
  expect(counts()).toEqual([2, 0, 0, 0, 0, 0, 0]);
});

it('keeps a bound student’s personal best out of coach signals, overview, sets, events and push', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-02T10:00:00Z') });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const ctx = await coachingFixture.makeContext(undefined, { config: { PUSH_ENABLED: true } });
  onTestFinished(() => ctx.db.destroy());
  await coachingFixture.createPublishedPlan(ctx);
  await sql
    .raw(readFileSync('db/migrations/0079-coach-student-plan-views.sql', 'utf8'))
    .execute(ctx.db);
  await sql.raw(migration()).execute(ctx.db);
  const api = supertestApp(ctx.app);
  const { trainee, exercise } = coachingFixture.ids;
  const feed = async () => {
    const responses: unknown[] = [];
    for (const path of [
      '/coach/signals',
      '/coach/overview-alerts',
      '/students/' + trainee + '/sets?from=2026-01-02&to=2026-01-03',
      '/coach/students/' + trainee + '/events?from=2026-01-02&to=2026-01-03',
    ]) {
      responses.push((await api.get(path).set(auth(ctx.coachToken)).expect(200)).body);
    }
    return responses;
  };
  const { morning } = samples;
  const log = (logged_date: string, weight_kg: string) =>
    api
      .post('/sets/log')
      .set(auth(ctx.traineeToken))
      .send({
        exercise_id: exercise,
        logged_date,
        set_index: 0,
        weight_kg,
        reps: 1,
        rpe: '9.5',
        completed: true,
      })
      .expect(201);
  const coachingTables = () =>
    Promise.all([
      ctx.db.selectFrom('set_logs').selectAll().execute(),
      ctx.db.selectFrom('training_sessions').selectAll().execute(),
      ctx.db.selectFrom('student_events').selectAll().execute(),
      ctx.db.selectFrom('student_signals').selectAll().execute(),
      ctx.db.selectFrom('notification_outbox').selectAll().execute(),
    ]);
  await log('2026-01-01', '180.00');
  const before = await feed();
  const tables = await coachingTables();
  expect(tables[3]).toEqual([]);
  expect(tables[4]).toEqual([]);
  await api
    .put(morning.path)
    .set(auth(ctx.traineeToken))
    .send({
      ...morning.request,
      exercises: morning.request.exercises.map((item) => ({ ...item, exercise_id: exercise })),
    })
    .expect(200);
  expect(await feed()).toEqual(before);
  expect(await coachingTables()).toEqual(tables);

  // Positive control: the identical successful single via legacy adhoc logging.
  const best = morning.request.exercises[0]?.sets.find((s) => !s.is_warmup && !s.failed);
  if (!best?.weight_kg) throw new Error('Expected a successful working set');
  await log(morning.request.workout_date, String(best.weight_kg));
  const signal = await ctx.db
    .selectFrom('student_signals')
    .select(['id', 'coach_id'])
    .where('signal_type', '=', 'pr_congrats')
    .where('student_id', '=', trainee)
    .executeTakeFirstOrThrow();
  expect(signal.coach_id).toBe(coachingFixture.ids.coach);
  expect(
    await ctx.db
      .selectFrom('notification_outbox')
      .select(['recipient_id', 'aggregate_id'])
      .where('event_type', '=', 'pr_congrats')
      .execute(),
  ).toEqual([{ recipient_id: signal.coach_id, aggregate_id: signal.id }]);
});

it('allows today in UTC+14 at midnight regardless of the account timezone', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T09:59:59Z') });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { api, mem } = setup();
  const { morning } = samples;
  const send = () =>
    api
      .put(morning.path)
      .set(auth(signToken(ids.freeStudent, 'coached_student')))
      .send(morning.request);
  mem.public.none("update users set timezone='America/New_York'");
  await send().expect(400);
  vi.setSystemTime(new Date('2026-01-01T10:00:00Z'));
  await send().expect(200);
});

it('ignores unchecked and system-filled sets when seeding the first two days', async () => {
  const { api, mem } = setup();
  mem.public.none(
    `insert into set_logs(student_id,exercise_id,completed,assumed) values ('${ids.freeStudent}','${squat}',false,false),('${ids.freeStudent}','${squat}',true,true)`,
  );
  const response = await api
    .put(samples.mode.path)
    .set(student)
    .send(samples.mode.request)
    .expect(200);
  expect(response.body.days).toHaveLength(2);
});

it('replays 0117 without overriding a chosen mode or cursor', () => {
  expect(migration()).toMatch(
    /BEGIN;\s+SET LOCAL lock_timeout = '5s';\s+SET LOCAL search_path TO public;/,
  );
  // pg-mem skips the column AST for an already-existing CREATE TABLE IF NOT EXISTS.
  const mem = makeMigrationDb({ noAstCoverageCheck: true });
  mem.public.none(beforeMigration);
  mem.public.none(migration());
  mem.public.none(
    `update self_train_profiles set training_mode='self',sync_seq=9 where user_id='${ids.boundStudent}'`,
  );
  const rows = () =>
    mem.public.many('select * from self_train_profiles order by user_id') as unknown[];
  const first = rows();
  mem.public.none(migration());
  expect(rows()).toEqual(first);
});

it('keeps ordered custom lifts visible from self workout history alone', async () => {
  const { api, mem } = setup();
  const { morning, badExercise } = samples;
  mem.public.none(`insert into plans values ('${ids.exercise}','${ids.freeStudent}','published');
 insert into plan_days values ('${ids.coach}','${ids.exercise}');
 insert into plan_exercises values ('${ids.coach}','${custom}');`);
  const input = {
    ...morning.request,
    exercises: [
      { ...morning.request.exercises[0], exercise_id: custom },
      ...morning.request.exercises,
    ],
  };
  await api.put(morning.path).set(student).send(input).expect(200);
  mem.public.none("update plans set status='draft'");
  await api.put(badExercise.path).set(student).send(badExercise.request).expect(200);
  await api
    .get('/self-train/workouts')
    .set(student)
    .expect(200, {
      workouts: [{ ...morning.response, exercises: input.exercises }],
      next: 1,
      has_more: false,
    });
  expect(
    (await api.get(samples.newStudent.path).set(student).expect(200)).body.exercises,
  ).toMatchObject([{ id: custom }]);
  await api.put(badExercise.path).set(bound).send(badExercise.request).expect(404);
  await api
    .put(morning.path)
    .set(student)
    .send({ ...input, revision: 8, exercises: [...input.exercises].reverse() })
    .expect(200);
  const page = await api.get('/self-train/workouts?after=1').set(student).expect(200);
  expect(page.body.workouts[0].exercises).toEqual([...input.exercises].reverse());
});

it('rejects unpersistable text and extra body fields on deletes', async () => {
  const { api } = setup();
  const { day, deleteDay, deleteWorkout, morning } = samples;
  await api
    .put(day.path)
    .set(student)
    .send({ ...day.request, name: 'test\0' })
    .expect(400);
  await api
    .put(morning.path)
    .set(student)
    .send({ ...morning.request, reflection: { goal: '\0', achieved: null, improve: null } })
    .expect(400);
  for (const path of [deleteDay.path, deleteWorkout.path])
    await api.delete(path).set(student).send({ user_id: ids.coach }).expect(400);
});

it('keeps the last submitted name after coach deletion, unchecking the last set and repeating', async () => {
  const { api, mem } = setup();
  const { morning, evening, newStudent, badExercise } = samples;
  mem.public.none(`insert into plans values ('${ids.exercise}','${ids.freeStudent}','published');
    insert into plan_days values ('${ids.coach}','${ids.exercise}');
    insert into plan_exercises values ('${ids.coach}','${custom}');`);
  const input = {
    ...evening.request,
    exercises: [{ ...evening.request.exercises[0], exercise_id: custom }],
  };
  const save = (revision: number, exercises = input.exercises) =>
    api
      .put(evening.path)
      .set(student)
      .send({ ...input, revision, exercises })
      .expect(200);
  await save(1);
  mem.public.none(`update exercises set name='改名动作' where id='${custom}'`);
  await save(2);
  const catalog = await api.get('/exercises').set(student).expect(200);
  const visible = catalog.body.exercises.find((item: { id: string }) => item.id === custom);
  expect(visible).toMatchObject({ name: '改名动作' });
  const resendDay = () =>
    api.put(badExercise.path).set(student).send(badExercise.request).expect(200);
  await resendDay();
  mem.public.none('delete from plan_exercises');
  await api
    .delete('/exercises/' + custom)
    .set(auth(signToken(ids.coach, 'coach')))
    .expect(204);
  const history = async () => {
    const response = await api.get(newStudent.path).set(student).expect(200);
    return (response.body as { exercises: unknown[] }).exercises;
  };
  expect(await history()).toEqual([visible]);
  await save(3, []);
  expect(await history()).toEqual([visible]);
  await save(4);
  await api
    .delete(evening.path + '?revision=5')
    .set(student)
    .expect(204);
  expect(await history()).toEqual([visible]);
  await save(6);
  await api.put(morning.path).set(student).send(input).expect(200);
  await resendDay();
  expect(await history()).toEqual([visible]);
  await api
    .put('/self-train/workouts/' + custom)
    .set(bound)
    .send(input)
    .expect(400, badExercise.response);
  expect((await api.get(newStudent.path).set(bound).expect(200)).body.exercises).toEqual([]);
});

it.each([true, false])(
  'keeps the highest tombstone revision against late saves (saved first: %s)',
  async (saved) => {
    const { api } = setup();
    const { morning } = samples;
    const put = (revision: number) =>
      api
        .put(morning.path)
        .set(student)
        .send({ ...morning.request, revision });
    const remove = (revision: number) =>
      api
        .delete(morning.path + '?revision=' + String(revision))
        .set(student)
        .expect(204);
    if (saved) {
      await put(7).expect(200);
      await remove(8);
    }
    await remove(10);
    const sync_seq = saved ? 3 : 1;
    const current = { id: morning.response.id, deleted: true, revision: 10, sync_seq };
    await put(saved ? 9 : 7).expect(409, { error: 'SELF_WORKOUT_STALE', current });
    await remove(9);
    await remove(10);
    await put(10).expect(409, { error: 'SELF_WORKOUT_STALE', current });
    await api
      .get('/self-train/workouts?after=' + String(sync_seq - 1))
      .set(student)
      .expect(200, { workouts: [current], next: sync_seq, has_more: false });
    await api
      .delete(morning.path + '?revision=11')
      .set(bound)
      .expect(404, { error: 'SELF_NOT_FOUND' });
    await put(11).expect(200, { ...morning.response, revision: 11, sync_seq: sync_seq + 1 });
  },
);

it.each([
  ['unchecked', false, false],
  ['system-filled', true, true],
] as const)('rejects a custom lift with only one %s set log', async (_, completed, assumed) => {
  const { api, mem } = setup();
  const { morning, badExercise, newStudent } = samples;
  mem.public.none(`insert into set_logs(student_id,exercise_id,completed,assumed) values
   ('${ids.freeStudent}','${custom}',${String(completed)},${String(assumed)})`);
  if (assumed) mem.public.none("update set_logs set filled_by='silent'");
  const save = () =>
    api
      .put(morning.path)
      .set(student)
      .send({
        ...morning.request,
        exercises: [{ ...morning.request.exercises[0], exercise_id: custom }],
      });
  await save().expect(400, badExercise.response);
  await api
    .put(badExercise.path)
    .set(student)
    .send(badExercise.request)
    .expect(400, badExercise.response);
  expect((await api.get(newStudent.path).set(student).expect(200)).body.exercises).toEqual([]);
  mem.public.none('update set_logs set completed=false,failed=true,assumed=false,filled_by=null');
  await save().expect(200);
});

it('locks the user before the profile and rejects writes after account deletion', async () => {
  const { api, statements } = setup();
  const { morning, evening } = samples;
  await api.put(morning.path).set(bound).send(morning.request).expect(200);
  const user = statements.findIndex((q) => /from "users".*for key share/i.test(q));
  expect(user).toBeGreaterThan(-1);
  expect(statements.findIndex((q) => q.includes('self_train_profiles'))).toBeGreaterThan(user);
  await api.delete('/me').set(bound).expect(204);
  await api
    .put(evening.path)
    .set(bound)
    .send(evening.request)
    .expect(404, { error: 'SELF_NOT_FOUND' });
});

it('returns each lift once when a coach deletes it during PUT mode', async () => {
  const { api, mem } = setup();
  const { evening, mode, newStudent } = samples;
  mem.public.none(
    `insert into set_logs(student_id,exercise_id,completed) values ('${ids.freeStudent}','${custom}',true)`,
  );
  await api
    .put(evening.path)
    .set(student)
    .send({
      ...evening.request,
      exercises: [{ ...evening.request.exercises[0], exercise_id: custom }],
    })
    .expect(200);
  mem.public.none(`update exercises set name='新名字' where id='${custom}'`);
  const before = await api.get(newStudent.path).set(student).expect(200);
  expect(before.body.exercises).toMatchObject([{ id: custom, name: '新名字' }]);
  mem.public.none('delete from set_logs');

  // Delete just after the catalog read. The next state should use the older snapshot.
  let deleted = false;
  mem.on('query', (query) => {
    if (!deleted && /^select .*"exercises"/i.test(query)) {
      deleted = true;
      queueMicrotask(() => {
        mem.public.none(`delete from exercises where id='${custom}'`);
      });
    }
  });
  const result = await api.put(mode.path).set(student).send(mode.request).expect(200);
  expect(deleted).toBe(true);
  expect(result.body).toEqual({ ...before.body, training_mode: 'self', needs_choice: false });
  const after = await api.get(newStudent.path).set(student).expect(200);
  expect(after.body.exercises).toMatchObject([{ id: custom, name: '教练动作' }]);
});

it('reads the whole state in one repeatable read snapshot', async () => {
  const { api, statements } = setup();
  await api.get(samples.newStudent.path).set(student).expect(200, samples.newStudent.response);
  const start = statements.findIndex((q) =>
    /start transaction isolation level repeatable read/i.test(q),
  );
  expect(start).toBeGreaterThan(-1);
  const end = statements.findIndex((q) => /^commit/i.test(q));
  for (const table of [
    'self_train_profiles',
    'bind_requests',
    'plans',
    'self_train_days',
    'self_pr_entries',
    'exercises',
  ]) {
    const index = statements.findIndex((q) => q.includes('"' + table + '"'));
    expect(index).toBeGreaterThan(start);
    expect(index).toBeLessThan(end);
  }
});
