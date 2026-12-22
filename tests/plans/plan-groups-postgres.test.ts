import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { createDb } from '../../src/db/kysely';
import { createPool } from '../../src/db/pool';
import { request } from '../helpers/inMemoryRequest';
import { auth, config, ids, signToken } from '../helpers/studentActions';

// Opt in with SPEC082_TEST_POSTGRES=1 and the local worktree's DATABASE_URL.
it.skipIf(process.env.SPEC082_TEST_POSTGRES !== '1')(
  'commits all drafts together and rolls back earlier inserts when the last write fails on PostgreSQL',
  async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search)
      throw new Error('Expected a local PostgreSQL test URL without connection overrides');
    const schema = 'plan_groups_' + randomUUID().replaceAll('-', '');
    const admin = createPool(url.href);
    const pool = createPool(url.href, { options: '-c search_path=' + schema });
    const db = createDb(pool);
    try {
      await admin.query('CREATE SCHEMA ' + schema);
      for (const file of [
        '0001-init-users',
        '0002-init-exercises',
        '0003-init-plans',
        '0003.6-init-bind-requests',
        '0010-add-plan-kind',
        '0037-add-plan-day-shifts',
      ]) {
        await pool.query(readFileSync('db/migrations/' + file + '.sql', 'utf8'));
      }
      await pool.query(`ALTER TABLE users ADD COLUMN suspended_at timestamptz;
      ALTER TABLE plan_day_shifts ADD COLUMN batch_id UUID NOT NULL;
      ALTER TABLE plan_day_shifts ADD COLUMN seq BIGSERIAL NOT NULL;
      CREATE TABLE plan_shift_batches (
        id UUID PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'shift' CHECK (kind IN ('shift', 'student_week'))
      );
      ALTER TABLE plans ADD COLUMN anchor_weekday smallint, ADD COLUMN published_at timestamptz;
      ALTER TABLE plans ADD CHECK (name <> 'simulate write failure');`);
      await db
        .insertInto('users')
        .values([
          { id: ids.coach, role: 'coach', phone: 'coach', password_hash: 'unused' },
          { id: ids.trainee, role: 'coached_student', phone: 'student', password_hash: 'unused' },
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
        .insertInto('plans')
        .values({
          trainee_id: ids.trainee,
          coach_id: ids.coach,
          name: 'old',
          start_date: '2027-03-01',
          end_date: '2027-03-07',
          plan_weeks: 1,
          source: 'coach',
          status: 'published',
        })
        .execute();
      await pool.query(readFileSync('db/migrations/0102-plan-groups.sql', 'utf8'));
      expect((await pool.query('SELECT group_id FROM plans')).rows).toEqual([{ group_id: null }]);
      expect(
        (
          await pool.query(
            "SELECT indexdef FROM pg_indexes WHERE schemaname=$1 AND indexname='plans_group_id'",
            [schema],
          )
        ).rows,
      ).toEqual([{ indexdef: expect.stringContaining('WHERE (group_id IS NOT NULL)') }]);

      const app = createApp({ config, db, logger: pino({ level: 'silent' }) });
      const plans = ['2027-02-08', '2027-02-15', '2027-02-22'].map((start_date, i) => ({
        name: 'cycle ' + String(i + 1),
        start_date,
        plan_weeks: 1,
      }));
      const post = (members: typeof plans) =>
        request(app)
          .post('/plan-groups')
          .set(auth(signToken(ids.coach, 'coach')))
          .send({ trainee_id: ids.trainee, name: 'Spring', plans: members });
      expect(
        (await post(plans.map((p, i) => (i === 2 ? { ...p, name: 'simulate write failure' } : p))))
          .status,
      ).toBe(500);
      expect(await db.selectFrom('plans').select('name').execute()).toEqual([{ name: 'old' }]);
      expect(await db.selectFrom('plan_groups').select('id').execute()).toEqual([]);
      expect(
        (await post([...plans, { name: 'overlap', start_date: '2027-03-01', plan_weeks: 1 }]))
          .status,
      ).toBe(409);
      expect(await db.selectFrom('plan_groups').select('id').execute()).toEqual([]);
      const created = await post(plans);
      expect(created.status).toBe(201);
      expect(created.body.plans).toMatchObject(
        plans.map((p, i) => ({
          ...p,
          status: 'draft',
          group: { ...created.body.group, position: i + 1, size: 3 },
        })),
      );
    } finally {
      await db.destroy();
      try {
        await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
      } finally {
        await admin.end();
      }
    }
  },
);
