import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { createDb } from '../../src/db/kysely';
import { createPool } from '../../src/db/pool';
import { request } from '../helpers/inMemoryRequest';
import { auth, config, ids, signToken } from '../helpers/studentActions';

it.skipIf(process.env.SPEC083_TEST_POSTGRES !== '1')(
  'round-trips JSONB and serializes competing admissions and autosaves on PostgreSQL',
  async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search)
      throw new Error('Expected a local test PostgreSQL URL without connection overrides');

    const schema = 'plan_templates_' + randomUUID().replaceAll('-', '');
    const admin = createPool(url.href);
    const pool = createPool(url.href, { options: '-c search_path=' + schema });
    const db = createDb(pool);
    let createdSchema = false;
    try {
      await admin.query('CREATE SCHEMA ' + schema);
      createdSchema = true;
      for (const migration of ['0001-init-users', '0103-plan-templates']) {
        await pool.query(readFileSync('db/migrations/' + migration + '.sql', 'utf8'));
      }
      await pool.query('ALTER TABLE users ADD COLUMN suspended_at timestamptz');
      await db
        .insertInto('users')
        .values({
          id: ids.coach,
          role: 'coach',
          phone: 'coach',
          password_hash: 'unused',
        })
        .execute();

      const content = { weeks: [{ days: [{ day_of_week: 4, exercises: [] }] }] };
      await pool.query(
        `INSERT INTO plan_templates (coach_id, name, weeks_count, content)
         SELECT $1, 'seed', 1, $2::jsonb FROM generate_series(1,199)`,
        [ids.coach, JSON.stringify(content)],
      );
      const path = '/coach/plan-templates';
      const http = request(createApp({ config, db, logger: pino({ level: 'silent' }) }));
      const headers = auth(signToken(ids.coach, 'coach'));
      const post = () => http.post(path).set(headers).send({ name: 'Spring', content });
      const admissions = await Promise.all([post(), post()]);
      expect(admissions.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(admissions.find((r) => r.status === 409)?.body).toEqual({ error: 'template_limit' });
      const winner = admissions.find((r) => r.status === 201);
      const urlPath = path + '/' + String(winner?.body.id);
      const detail = await http.get(urlPath).set(headers);
      expect(detail.status).toBe(200);
      expect(detail.body.content).toEqual(content);
      const put = (name: string) =>
        http.put(urlPath).set(headers).send({
          name,
          content,
          expected_updated_at: detail.body.updated_at,
        });
      const saves = await Promise.all([put('First'), put('Second')]);
      expect(saves.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(saves.find((r) => r.status === 409)?.body).toEqual({ error: 'template_conflict' });
      expect((await http.get(urlPath).set(headers)).body).toEqual(
        saves.find((r) => r.status === 200)?.body,
      );
    } finally {
      await db.destroy();
      try {
        if (createdSchema) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
      } finally {
        await admin.end();
      }
    }
  },
);
