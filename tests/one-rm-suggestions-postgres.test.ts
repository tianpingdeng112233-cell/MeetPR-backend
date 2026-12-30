import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { expect, it, onTestFinished } from 'vitest';
import { createApp } from '../src/app';
import { createDb } from '../src/db/kysely';
import { createPool } from '../src/db/pool';
import { activityLedgerSchema, auth, config, ids, signToken } from './helpers/bindEval';
import { supertestApp } from './helpers/supertest';

const postgres = it.skipIf(process.env.SPEC111_TEST_POSTGRES !== '1');
const student = ids.boundStudent;
const path = '/coach/students/' + student + '/one-rm-suggestions/squat';
// Keep all three microsecond timestamps within the PR event scan and in the past.
const second = new Date(Date.now() - 60_000).toISOString().slice(0, 19);
const through = second + '.123Z';

async function fixture() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search)
    throw new Error('Expected a local PostgreSQL test URL without connection overrides');
  const schema = 'suggestions_' + randomUUID().replaceAll('-', '');
  const pool = createPool(url.href, { options: '-c search_path=' + schema });
  const db = createDb(pool);
  onTestFinished(async () => {
    try {
      await pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await db.destroy();
    }
  });
  await pool.query('CREATE SCHEMA ' + schema);
  const migration = (name: string) =>
    readFileSync('db/migrations/' + name + '.sql', 'utf8').replace(
      'SET search_path TO public;',
      'SET search_path TO ' + schema + ';',
    );
  for (const name of [
    '0001-init-users',
    '0003.6-init-bind-requests',
    '0013-init-onboarding-profiles',
    '0066-add-user-timezone',
    '0079-coach-student-plan-views',
    '0100-meet-results',
    '0119-single-lift-meet',
    '0123-training-one-rm-answers',
  ]) {
    await pool.query(migration(name));
  }
  await pool.query(activityLedgerSchema());
  await pool.query(`
    ALTER TABLE users ADD COLUMN suspended_at timestamptz;
    CREATE TABLE plans(id uuid,coach_id uuid,trainee_id uuid,name text,status text,start_date date,end_date date,imported_history boolean);
    CREATE TABLE plan_days(id uuid PRIMARY KEY,plan_id uuid,week_number int,day_of_week int,is_rest boolean,is_placeholder boolean);
    CREATE TABLE plan_day_shifts(plan_day_id uuid,shifted_to_date date);
    CREATE TABLE messages(id uuid PRIMARY KEY);
    CREATE TABLE set_logs(id uuid PRIMARY KEY,student_id uuid,weight_kg numeric,reps int,completed boolean,
      failed boolean,assumed boolean,filled_by text,is_warmup boolean,logged_date date NOT NULL,
      logged_at timestamptz NOT NULL DEFAULT now());
    INSERT INTO users(id,role,phone,password_hash) VALUES
      ('${student}','coached_student','student','unused'), ('${ids.coach}','coach','coach','unused');
    INSERT INTO bind_requests(student_id,coach_id,status,expired_at) VALUES ('${student}','${ids.coach}','accepted',now());
    INSERT INTO student_onboarding_profiles(user_id,squat_1rm_kg) VALUES ('${student}',152.5);
    INSERT INTO meet_results(student_id,name,meet_date,federation,weight_class,bodyweight_kg,entry_mode,lights_recorded,squat_best_kg,updated_at)
      VALUES ('${student}','Open','2025-01-01','IPF','76',75,'best',false,155,'${second}.123999Z');
  `);
  // 0122 names no schema, so it lands in this pool's search_path.
  await pool.query(migration('0122-plan-day-skips'));
  const errors: string[] = [];
  const logger = pino({ level: 'error' }, { write: (line) => errors.push(line) });
  const api = supertestApp(createApp({ config, db, logger }));
  const coach = auth(signToken(ids.coach, 'coach'));
  const read = async () =>
    (await api.get('/coach/overview-alerts').set(coach).expect(200)).body
      .one_rm_suggestions as unknown;
  const respond = (action: string, seen_through = through) =>
    api.post(path).set(coach).send({ action, kg: '155.00', seen_through });
  return { pool, read, respond, errors };
}

postgres('111 A11 concurrent adopts serialize and only one changes the profile', async () => {
  const { respond, pool } = await fixture();
  const responses = await Promise.all([respond('adopt'), respond('adopt')]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(responses.find((r) => r.status === 409)?.body).toEqual({
    error: 'ONE_RM_SUGGESTION_CHANGED',
  });
  expect((await pool.query('SELECT squat_1rm_kg FROM student_onboarding_profiles')).rows).toEqual([
    { squat_1rm_kg: '155.00' },
  ]);
  expect((await pool.query('SELECT answered_at FROM training_one_rm_answers')).rows).toEqual([
    { answered_at: new Date(through) },
  ]);
});

postgres(
  '111 R5 account deletion cascades while adopt waits without deadlocking',
  async () => {
    const { pool, respond, errors } = await fixture();
    const deletion = await pool.connect();
    try {
      await deletion.query('BEGIN');
      await deletion.query("SET LOCAL lock_timeout = '3s'");
      await deletion.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [student]);
      const adoption = respond('adopt').then((res) => res);
      // Force the overlap: the adopt must be waiting on this transaction before
      // DELETE tries to cascade into the binding it used to lock first.
      await expect
        .poll(
          async () => {
            const { rowCount } = await deletion.query(
              'SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))',
            );
            return rowCount;
          },
          { timeout: 2000 },
        )
        .toBeGreaterThan(0);
      const deleted = await deletion.query('DELETE FROM users WHERE id = $1', [student]);
      await deletion.query('COMMIT');
      const response = await adoption;
      // A deadlock on DELETE throws directly. HTTP masks the SQLSTATE on adopt.
      expect(errors.join('')).not.toContain('40P01');
      expect(deleted.rowCount).toBe(1);
      expect((await deletion.query('SELECT 1 FROM bind_requests')).rows).toEqual([]);
      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'AUTHORIZATION_FORBIDDEN' });
    } finally {
      // Closing this dedicated connection also aborts an unfinished transaction.
      deletion.release(true);
    }
  },
  10_000,
);

postgres(
  '111 A17 PostgreSQL microseconds in meet and session timestamps cannot revive an ignored card',
  async () => {
    const { read, respond, pool } = await fixture();
    // A SQL comparison would consider .123999 later than the echoed .123Z.
    expect(await read()).toMatchObject([{ source: 'meet', at: through, seen_through: through }]);
    await respond('ignore').expect(204);
    expect(await read()).toEqual([]);
    const id = randomUUID();
    await pool.query(`
    INSERT INTO set_logs VALUES ('${id}','${student}',155,1,true,false,false,null,false,(now() AT TIME ZONE 'Asia/Shanghai')::date,now());
    INSERT INTO training_sessions(student_id,session_date,status,started_at,last_set_at)
      VALUES ('${student}',(now() AT TIME ZONE 'Asia/Shanghai')::date,'completed',now(),now());
    INSERT INTO student_events(student_id,event_type,session_date,occurred_at,payload,dedup_key,created_at) VALUES
      ('${student}','pr_e1rm',(now() AT TIME ZONE 'Asia/Shanghai')::date,now(),'{"metric":"actual_weight","family":"squat","set_log_id":"${id}"}','pr','${second}.124111Z'),
      ('${student}','session_completed',(now() AT TIME ZONE 'Asia/Shanghai')::date,now(),'{}','completed','${second}.125999Z');
  `);
    const completed = second + '.125Z';
    expect(await read()).toMatchObject([
      { source: 'training', at: completed, seen_through: completed },
    ]);
    await respond('ignore', completed).expect(204);
    expect(await read()).toEqual([]);
  },
);
