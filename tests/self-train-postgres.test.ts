import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { it, expect, onTestFinished } from 'vitest';
import { createApp } from '../src/app';
import { createPool } from '../src/db/pool';
import { createDb } from '../src/db/kysely';
import { ids, auth, signToken, config } from './helpers/bindEval';
import { beforeMigration, afterMigration, migration } from './helpers/self-train';
import { supertestApp } from './helpers/supertest';
import samples from '../specs/100-self-train/contract-samples.json';

const postgres = it.skipIf(process.env.SPEC100_TEST_POSTGRES !== '1');
const bound = auth(signToken(ids.boundStudent, 'coached_student'));
const fresh = auth(signToken(ids.freeStudent, 'coached_student'));

async function setup() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search)
    throw new Error('Local PostgreSQL only, without overrides');
  const schema = 'self100_' + randomUUID().replaceAll('-', '');
  const pool = createPool(url.href, {
    options: '-c search_path=' + schema + ' -c lock_timeout=3000',
    application_name: schema,
    max: 4,
  });
  const db = createDb(pool);
  const client = await pool.connect();
  let created = false;
  onTestFinished(async () => {
    try {
      await client.query('ROLLBACK');
      if (created) await client.query('DROP SCHEMA ' + schema + ' CASCADE');
    } finally {
      client.release();
      await db.destroy();
    }
  });
  await client.query('CREATE SCHEMA ' + schema);
  created = true;
  await client.query(beforeMigration);
  const ddl = migration().replace(
    'SET LOCAL search_path TO public;',
    'SET LOCAL search_path TO ' + schema + ';',
  );
  if (!ddl.includes('SET LOCAL search_path TO ' + schema + ';') || /\bpublic\b/i.test(ddl))
    throw new Error('0117 must only run inside the test schema');
  await client.query(ddl);

  const api = supertestApp(createApp({ config, db, logger: pino({ level: 'silent' }) }));
  // Use server-observed waits instead of sleeping and hoping requests overlap.
  async function waitForBlocked(count: number) {
    await expect
      .poll(
        async () => {
          await client.query('select pg_stat_clear_snapshot()');
          const result = await client.query<{ waiting: number }>(
            `
          select count(*)::int as waiting from pg_stat_activity
          where application_name=$1 and cardinality(pg_blocking_pids(pid)) > 0
        `,
            [schema],
          );
          return result.rows[0]?.waiting;
        },
        { timeout: 2000, interval: 20 },
      )
      .toBe(count);
  }
  return { client, api, waitForBlocked, ddl };
}

postgres('replays 0117 safely and pages both concurrent commits for a new student', async () => {
  const { client, api, ddl } = await setup();
  const profiles = async () =>
    (
      await client.query<Record<string, unknown>>(
        'select * from self_train_profiles order by user_id',
      )
    ).rows;
  expect(await profiles()).toMatchObject([
    { user_id: ids.boundStudent, training_mode: 'coached' },
    { user_id: ids.selfTrainStudent, training_mode: 'coached' },
  ]);
  await client.query("update self_train_profiles set training_mode='self' where user_id=$1", [
    ids.selfTrainStudent,
  ]);
  const first = await profiles();
  await client.query(ddl);
  expect(await profiles()).toEqual(first);
  await client.query(afterMigration);

  await api.get(samples.newStudent.path).set(fresh).expect(200, samples.newStudent.response);
  await concurrentPages(api, fresh);
});

async function concurrentPages(api: ReturnType<typeof supertestApp>, headers: typeof bound) {
  const { morning, evening } = samples;
  const updates = await Promise.all(
    [morning, evening].map((sample) =>
      api.put(sample.path).set(headers).send(sample.request).expect(200),
    ),
  );
  const firstPage = await api.get('/self-train/workouts?after=0&limit=1').set(headers).expect(200);
  expect(firstPage.body).toMatchObject({ next: 1, has_more: true });
  const secondPage = await api.get('/self-train/workouts?after=1&limit=1').set(headers).expect(200);
  expect(secondPage.body).toMatchObject({ next: 2, has_more: false });
  expect([...firstPage.body.workouts, ...secondPage.body.workouts]).toEqual(
    updates.map((r) => r.body as { sync_seq: number }).sort((a, b) => a.sync_seq - b.sync_seq),
  );
  await api.put(morning.path).set(headers).send(morning.request).expect(200, updates[0]?.body);
}

postgres('pages both writes queued on an existing profile', async () => {
  const { client, api, waitForBlocked } = await setup();
  await client.query('BEGIN');
  await client.query('SELECT user_id FROM self_train_profiles WHERE user_id=$1 FOR UPDATE', [
    ids.boundStudent,
  ]);
  const pages = concurrentPages(api, bound);
  await waitForBlocked(2);
  await client.query('COMMIT');
  await pages;
});

postgres('one of two students claiming the same UUID gets a bare 404', async () => {
  const { client, api, waitForBlocked } = await setup();
  const { morning } = samples;
  await client.query('BEGIN');
  // Allow both ownership checks to finish before either insert can win.
  await client.query('LOCK TABLE self_workouts IN SHARE MODE');
  const users = [bound, auth(signToken(ids.selfTrainStudent, 'self_train_student'))];
  const requests = Promise.all(
    users.map((headers, i) =>
      api
        .put(morning.path)
        .set(headers)
        .send({ ...morning.request, name: '私密' + String(i) }),
    ),
  );
  await waitForBlocked(2);
  await client.query('COMMIT');
  const results = await requests;
  expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
  for (const [i, r] of results.entries()) {
    if (r.status === 404) expect(r.body).toEqual({ error: 'SELF_NOT_FOUND' });
    else expect(r.body).toEqual({ ...morning.response, name: '私密' + String(i) });
  }
});

postgres(
  'account deletion waits for a new workout without deadlocking and cascades it',
  async () => {
    const { client, api, waitForBlocked } = await setup();
    const { morning } = samples;
    await client.query('BEGIN');
    // Pause PUT after the profile lock, before the FK check on users.
    await client.query('LOCK TABLE self_workouts IN SHARE MODE');
    const put = api
      .put(morning.path)
      .set(bound)
      .send(morning.request)
      .then((r) => r.status);
    await waitForBlocked(1);
    const remove = api
      .delete('/me')
      .set(bound)
      .then((r) => r.status);
    await waitForBlocked(2);
    await client.query('COMMIT');
    expect(await Promise.all([put, remove])).toEqual([200, 204]);
    expect(
      (await client.query('select id from users where id=$1', [ids.boundStudent])).rows,
    ).toEqual([]);
    expect((await client.query('select id from self_workouts')).rows).toEqual([]);
  },
);

postgres('a mode switch committed mid-state cannot mix old mode with new days', async () => {
  const { client, api, waitForBlocked } = await setup();
  await client.query('BEGIN');
  await client.query('LOCK TABLE self_train_days IN ACCESS EXCLUSIVE MODE');
  const read = api
    .get(samples.oldStudent.path)
    .set(bound)
    .then((r) => r.body as unknown);
  await waitForBlocked(1);
  await client.query("update self_train_profiles set training_mode='self' where user_id=$1", [
    ids.boundStudent,
  ]);
  const { day } = samples;
  await client.query(
    'insert into self_train_days(id,user_id,name,position,exercise_ids) values ($1,$2,$3,$4,$5)',
    [
      day.response.id,
      ids.boundStudent,
      day.request.name,
      day.request.position,
      day.request.exercise_ids,
    ],
  );
  await client.query('COMMIT');
  expect(await read).toEqual(samples.oldStudent.response);
  await api
    .get(samples.oldStudent.path)
    .set(bound)
    .expect(200, { ...samples.oldStudent.response, training_mode: 'self', days: [day.response] });
});
