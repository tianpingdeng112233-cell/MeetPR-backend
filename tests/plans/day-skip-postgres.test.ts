import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { expect, it, onTestFinished } from 'vitest';
import { createApp } from '../../src/app';
import { createDb } from '../../src/db/kysely';
import { createPool } from '../../src/db/pool';
import {
  auth,
  config,
  createPublishedPlan,
  ids,
  signToken,
  studentActionSchema,
} from '../helpers/studentActions';
import { supertestApp } from '../helpers/supertest';

// Only scripts/test-day-skip-pg.sh supplies this disposable cluster. Never use DATABASE_URL.
const socket = process.env.MPR109_TEST_SOCKET;
async function fixture() {
  if (!socket?.startsWith('/') || !/\/mpr109\.[a-zA-Z0-9]{8}$/.test(socket))
    throw new Error('Private test socket required');
  const schema = 'skip_' + randomUUID().replaceAll('-', '');
  const pool = createPool(
    'postgresql://probe@localhost:53109/postgres?host=' + encodeURIComponent(socket),
    { options: '-c search_path=' + schema },
  );
  const db = createDb(pool);
  onTestFinished(() => db.destroy());
  await pool.query('CREATE SCHEMA ' + schema);
  await pool.query(studentActionSchema);
  await pool.query(`
 CREATE TABLE plan_groups(trainee_id uuid REFERENCES users(id));
 CREATE TABLE coach_review_words(id uuid PRIMARY KEY, word text);
 ALTER TABLE plan_shift_batches ADD COLUMN kind text DEFAULT 'shift';
 ALTER TABLE plan_exercises ADD COLUMN row_key uuid DEFAULT gen_random_uuid();
 ALTER TABLE plan_sets ADD COLUMN ref_row_key uuid, ADD COLUMN pct_lift text;
 ALTER TABLE set_logs ADD COLUMN is_warmup boolean NOT NULL DEFAULT false;`);
  const migrate = (file: string) =>
    pool.query(readFileSync('db/migrations/' + file + '.sql', 'utf8'));
  await migrate('0086-add-message-exercise-ref');
  await migrate('0093-report-unbind-suspend');
  await migrate('0106-student-account-delete-fk');
  await db
    .insertInto('users')
    .values([
      { id: ids.coach, role: 'coach', password_hash: 'unused', phone: 'coach' },
      { id: ids.trainee, role: 'coached_student', password_hash: 'unused', phone: 'trainee' },
    ])
    .execute();
  await db
    .insertInto('bind_requests')
    .values({
      coach_id: ids.coach,
      student_id: ids.trainee,
      status: 'accepted',
      expired_at: new Date(),
    })
    .execute();
  await db
    .insertInto('exercises')
    .values({
      id: ids.exercise,
      name: 'Squat',
      exercise_type: 'main_lift',
      muscle_groups: [],
      equipment: [],
      movement_pattern: [],
    })
    .execute();
  const plan = await createPublishedPlan({ db });
  const api = supertestApp(
    createApp({
      db,
      config: { ...config, STUDENT_DAY_SKIP_ENABLED: true },
      logger: pino({ level: 'silent' }),
    }),
  );
  const student = auth(signToken(ids.trainee, 'coached_student'));
  const coach = auth(signToken(ids.coach, 'coach'));
  const ask = (dayId = plan.dayId) =>
    api
      .post('/plans/days/' + dayId + '/skip-request')
      .set(student)
      .send({ client_id: randomUUID(), reason: '出差' });
  const upgrade = () => migrate('0122-plan-day-skips');
  return { pool, db, api, student, coach, ask, upgrade, ...plan };
}

it.skipIf(!socket)(
  'A14 serializes decisions, logging, withdrawal and ordinary chat, rolls back failed writes',
  async () => {
    const { pool, db, api, student, coach, ask, upgrade, dayId, planExerciseId } = await fixture();
    await upgrade();
    await pool.query(
      "ALTER TABLE plan_day_skips ADD CONSTRAINT force_failure CHECK (reason <> '出差')",
    );
    await ask().expect(500);
    expect(await db.selectFrom('messages').selectAll().execute()).toHaveLength(0);
    expect(await db.selectFrom('conversations').selectAll().execute()).toHaveLength(0);
    await pool.query('ALTER TABLE plan_day_skips DROP CONSTRAINT force_failure');
    const [a, b] = await Promise.all([ask(), ask()]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body).toEqual(b.body);
    const { id } = await db.selectFrom('conversations').select('id').executeTakeFirstOrThrow();
    const decide = (request_id: string, day = dayId) =>
      api
        .post('/plans/days/' + day + '/skip-decision')
        .set(coach)
        .send({ request_id, decision: 'approve' });
    const record = (exercise: string) =>
      api.post('/sets/log').set(student).send({
        plan_exercise_id: exercise,
        set_index: 0,
        weight_kg: '60.00',
        reps: 5,
        completed: true,
      });
    const [decision] = await Promise.all([
      decide(a.body.skip.id),
      record(planExerciseId).expect(201),
      api
        .post('/conversations/' + id + '/messages')
        .set(coach)
        .send({ kind: 'text', body: 'ok', client_id: randomUUID() })
        .expect(201),
    ]);
    expect([200, 409]).toContain(decision.status);
    if (decision.status === 409) expect(decision.body.error).toBe('SKIP_REQUEST_CHANGED');
    expect(await db.selectFrom('set_logs').select('id').execute()).toHaveLength(1);
    expect(await db.selectFrom('plan_day_skips').select('status').execute()).toEqual([]);
    const messages = await db.selectFrom('messages').select('seq').orderBy('seq').execute();
    expect(messages.map((m) => m.seq)).toEqual(decision.status === 200 ? [1, 2, 3] : [1, 2]);
    const next = await createPublishedPlan({ db });
    const request = await ask(next.dayId).expect(201);
    const [raced] = await Promise.all([
      decide(request.body.skip.id, next.dayId),
      api
        .delete('/plans/days/' + next.dayId + '/skip-request')
        .set(student)
        .expect(204),
    ]);
    expect([200, 409]).toContain(raced.status);
    expect(await db.selectFrom('plan_day_skips').selectAll().execute()).toEqual([]);
    const [logged] = await Promise.all([ask(next.dayId), record(next.planExerciseId).expect(201)]);
    expect([201, 409]).toContain(logged.status);
    if (logged.status === 409) expect(logged.body.error).toBe('DAY_HAS_RECORDS');
    const last = await createPublishedPlan({ db });
    const pending = await ask(last.dayId).expect(201);
    const [deleted] = await Promise.all([
      decide(pending.body.skip.id, last.dayId),
      api
        .delete('/plans/days/' + last.dayId)
        .set(coach)
        .expect(204),
    ]);
    // 403 if ownership could no longer be resolved, 409 if deleted during lock acquisition.
    expect([200, 403, 409]).toContain(deleted.status);
    expect(await db.selectFrom('plan_day_skips').selectAll().execute()).toEqual([]);
  },
  20000,
);

it.skipIf(!socket)(
  'A15 upgrades populated tables, accepts legacy reads and writes and cascades account deletion',
  async () => {
    const { pool, db, ask, upgrade, planId } = await fixture();
    const legacyRead = async () =>
      (
        await pool.query<Record<string, unknown>>(
          'SELECT row_to_json(p), to_jsonb(d) AS day, to_jsonb(e) AS exercise, to_jsonb(s) AS prescription FROM plans p JOIN plan_days d ON d.plan_id=p.id JOIN plan_exercises e ON e.plan_day_id=d.id JOIN plan_sets s ON s.plan_exercise_id=e.id WHERE p.id=$1',
          [planId],
        )
      ).rows;
    const before = await legacyRead();
    expect(before).toHaveLength(1);
    await upgrade();
    expect(await legacyRead()).toEqual(before);
    await createPublishedPlan({ db });
    await ask().expect(201);
    for (const reason of ['', '  ', 'x'.repeat(201)])
      await expect(
        pool.query('UPDATE plan_day_skips SET reason=$1', [reason]),
      ).rejects.toMatchObject({ code: '23514' });
    await expect(pool.query("UPDATE plan_day_skips SET status='approved'")).rejects.toMatchObject({
      code: '23514',
    });
    await pool.query('DELETE FROM messages');
    expect(await db.selectFrom('plan_day_skips').select('message_id').execute()).toEqual([
      { message_id: null },
    ]);
    await db.deleteFrom('users').where('id', '=', ids.trainee).execute();
    for (const table of [
      'plan_day_skips',
      'plans',
      'plan_days',
      'messages',
      'conversations',
    ] as const)
      expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
  },
  20000,
);

it.skipIf(!socket)(
  'R2 commits the stale request deletion before returning 409 to the coach',
  async () => {
    const { pool, api, coach, dayId, ask, upgrade } = await fixture();
    await upgrade();
    const pending = await ask().expect(201);
    // Hold a separate connection across the HTTP transaction to observe committed state.
    const observer = await pool.connect();
    try {
      await observer.query(
        "INSERT INTO plan_day_completions (plan_day_id, student_id, source) VALUES ($1, $2, 'manual')",
        [dayId, ids.trainee],
      );
      await api
        .post('/plans/days/' + dayId + '/skip-decision')
        .set(coach)
        .send({ request_id: pending.body.skip.id, decision: 'approve' })
        .expect(409, { error: 'SKIP_REQUEST_CHANGED' });
      expect((await observer.query('SELECT id FROM plan_day_skips')).rows).toEqual([]);
      expect((await observer.query('SELECT id FROM messages')).rows).toHaveLength(1);
    } finally {
      observer.release();
    }
  },
  20000,
);
