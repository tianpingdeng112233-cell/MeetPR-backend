// pg-mem returns the existing row for INSERT ... DO NOTHING RETURNING.
// Verify both duplicate counts and the mobile encoders on a real, isolated PG.
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { Pool } from 'pg';
import pino from 'pino';
import request from 'supertest';
import { expect, it } from 'vitest';
import { createApp } from '../src/app';
import { createDb } from '../src/db/kysely';
import { markAttachmentReady } from '../src/handlers/attachments';
import { config, auth, ids, signToken } from './helpers/studentActions';

it.skipIf(!process.env.MPR085_TEST_SOCKET)(
  'replays encoder fixtures against an isolated local PostgreSQL schema',
  async () => {
    const host = process.env.MPR085_TEST_SOCKET ?? '';
    if (!/^\/tmp\/mpr085\.[a-zA-Z0-9]+$/.test(host)) throw Error('local test socket only');
    const schema = 'test_' + randomUUID().replaceAll('-', '');
    const pool = new Pool({
      host,
      user: 'probe',
      database: 'postgres',
      port: 53791,
      options: '-c search_path=' + schema,
    });
    const db = createDb(pool);
    try {
      await pool.query('create schema ' + schema);
      await pool.query(readFileSync('db/migrations/0001-init-users.sql', 'utf8'));
      await pool.query(
        'alter table users add column suspended_at timestamptz; create table attachments(id uuid primary key,status text,actual_size_bytes bigint,updated_at timestamptz)',
      );
      await pool.query(readFileSync('db/migrations/0029-init-events.sql', 'utf8'));
      // Mirror the CN release order. Injury consent was deployed independently first.
      await pool.query('create table student_onboarding_profiles (user_id uuid primary key)');
      await pool.query(readFileSync('db/migrations/0105-injury-consent.sql', 'utf8'));
      const historical = randomUUID();
      await pool.query("insert into attachments(id,status) values ($1,'ready')", [historical]);
      await pool.query(readFileSync('db/migrations/0104-analytics.sql', 'utf8'));
      expect(
        (await pool.query('select ready_at from attachments where id=$1', [historical])).rows,
      ).toEqual([{ ready_at: null }]);
      expect((await pool.query('select * from site_daily_counts')).rowCount).toBe(0);
      expect((await pool.query('select notice_version from injury_consent_events')).rowCount).toBe(
        0,
      );
      expect(
        (await pool.query('select injury_consent_at from student_onboarding_profiles')).rowCount,
      ).toBe(0);
      for (const [id, role] of [
        [ids.trainee, 'coached_student'],
        [ids.coach, 'coach'],
      ]) {
        await pool.query(
          "insert into users(id,phone,password_hash,role) values($1::uuid,$1::uuid::text,'unused',$2)",
          [id, role],
        );
      }
      const id = randomUUID();
      await pool.query("insert into attachments(id,status) values ($1,'completing')", [id]);
      const ready = await markAttachmentReady(db, id, 123);
      expect(ready?.ready_at).toBeInstanceOf(Date);
      expect(await markAttachmentReady(db, id, 999)).toBeUndefined();
      const logs: string[] = [];
      const app = createApp({
        db,
        config,
        logger: pino({ level: 'info' }, { write: (line) => logs.push(line) }),
      });
      const dir = 'tests/fixtures/analytics085/';
      for (const file of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
        const body = JSON.parse(readFileSync(dir + file, 'utf8')) as {
          events: { event_id: string }[];
          platform: string;
        };
        const coach = body.platform === 'web';
        const token = coach
          ? signToken(ids.coach, 'coach')
          : signToken(ids.trainee, 'coached_student');
        const send = () => request(app).post('/events').set(auth(token)).send(body);
        await send().expect(204);
        await send().expect(204);
        const counts = logs
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .filter((l) => l.msg === 'events_ingest')
          .slice(-2);
        const size = body.events.length;
        expect(counts, file).toMatchObject([
          { accepted: size, inserted: size, skipped: 0, duplicates: 0 },
          { accepted: size, inserted: 0, duplicates: size, skipped: 0 },
        ]);
        const result = await pool.query(
          'select user_id,platform from events where event_id=any($1::uuid[])',
          [body.events.map((e) => e.event_id)],
        );
        expect(result.rowCount).toBe(size);
        for (const row of result.rows)
          expect(row).toEqual({
            user_id: coach ? ids.coach : ids.trainee,
            platform: body.platform,
          });
        console.info(file, size, 'inserted then deduplicated');
      }
      // v1 clients omit the new auth-mode header. Retry the identical event IDs.
      for (const release of [
        { platform: 'ios', app_version: '1.0', build: '50' },
        { platform: 'android', app_version: '1.0.0', build: '25' },
        {},
      ]) {
        const legacy = !release.platform;
        const event = {
          event_id: randomUUID(),
          session_id: randomUUID(),
          seq: 1,
          ts_client: new Date().toISOString(),
          ...(!legacy && { schema_version: 1 }),
          ...(release.platform === 'ios'
            ? { name: 'onboarding_step', props: { step_index: 1, step_name: 'goal' } }
            : { name: 'app_open', props: { cold: true } }),
        };
        const body = { ...release, anon_id: randomUUID(), events: [event] };
        for (let attempt = 0; attempt < 2; attempt++) {
          const req = request(app).post('/events');
          if (!legacy) req.set(auth(signToken(ids.trainee, 'coached_student')));
          await req.send(body).expect(204);
        }
        const { rows } = await pool.query(
          'select user_id, platform, app_version, build, schema_version, name from events where event_id=$1',
          [event.event_id],
        );
        expect(rows).toEqual([
          {
            user_id: legacy ? null : ids.trainee,
            platform: release.platform ?? 'ios',
            app_version: release.app_version ?? null,
            build: release.build ?? null,
            schema_version: 1,
            name: event.name,
          },
        ]);
      }
      const site = () =>
        request(app)
          .post('/events/site')
          .set('Origin', 'https://meetpr.cn')
          .set(auth(signToken(ids.coach, 'coach')))
          .send({ name: 'trial', build: 'cn-003' });
      await Promise.all([site().expect(204), site().expect(204)]);
      expect((await pool.query('select name,total from site_daily_counts')).rows).toEqual([
        { name: 'trial', total: '2' },
      ]);
    } finally {
      await db.destroy();
    }
  },
);
