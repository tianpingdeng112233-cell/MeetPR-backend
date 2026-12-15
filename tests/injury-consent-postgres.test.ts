import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { expect, it } from 'vitest';

import { createApp } from '../src/app';
import { createDb } from '../src/db/kysely';
import { createPool } from '../src/db/pool';
import { auth, config, ids, signToken } from './helpers/bindEval';
import { supertestApp } from './helpers/supertest';

// Opt in with SPEC126_TEST_POSTGRES=1 and a local DATABASE_URL.
const scenarios = [
  ['grant', 'weight'],
  ['withdraw', 'weight'],
  ['grant', 'attachment'],
  ['withdraw', 'attachment'],
];

it.skipIf(process.env.SPEC126_TEST_POSTGRES !== '1').each(scenarios)(
  '%s waits for the %s writer without deadlocking on PostgreSQL',
  async (action, scenario) => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search)
      throw new Error('Expected a local PostgreSQL test URL without connection overrides');
    const schema = 'injury_consent_' + randomUUID().replaceAll('-', '');
    const options = { max: 1, options: '-c search_path=' + schema };
    const writer = createPool(url.href, options);
    const consent = createPool(url.href, options);
    const db = createDb(consent);
    const student = ids.boundStudent;
    let created = false;
    try {
      await writer.query('CREATE SCHEMA ' + schema);
      created = true;
      for (const migration of [
        '0001-init-users',
        '0013-init-onboarding-profiles',
        '0066-add-user-timezone',
        '0105-injury-consent',
      ]) {
        await writer.query(readFileSync('db/migrations/' + migration + '.sql', 'utf8'));
      }
      await writer.query('ALTER TABLE users ADD COLUMN suspended_at timestamptz');
      await writer.query(
        "INSERT INTO users (id, role, phone, password_hash) VALUES ($1, 'coached_student', 'student', 'unused')",
        [student],
      );
      await writer.query(
        'INSERT INTO student_onboarding_profiles (user_id, injury_consent_at) VALUES ($1, $2)',
        [student, action === 'withdraw' ? new Date() : null],
      );
      // If PostgreSQL aborts B, the HTTP response hides the SQLSTATE.
      const errors: string[] = [];
      const logger = pino({ level: 'error' }, { write: (line) => errors.push(line) });
      const api = supertestApp(createApp({ config, db, logger }));
      const headers = auth(signToken(student, 'coached_student'));
      const path = '/students/me/injury-consent';
      const pid = (await consent.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]
        ?.pid;

      const attachmentId = randomUUID();
      await writer.query('BEGIN');
      if (scenario === 'weight') {
        await writer.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [student]);
      } else {
        // Without weight_kg, onboarding upserts the profile before replacing uploads.
        await writer.query(
          `INSERT INTO student_onboarding_profiles (user_id) VALUES ($1)
           ON CONFLICT (user_id) DO UPDATE SET updated_at = now()`,
          [student],
        );
        await writer.query('DELETE FROM onboarding_uploads WHERE user_id = $1', [student]);
      }
      // Wait until B is blocked by A before A takes its second lock.
      const response = (
        action === 'grant'
          ? api.put(path).set(headers).send({ notice_version: 'v2.2', platform: 'ios' })
          : api.delete(path + '?reason=withdraw').set(headers)
      ).then((res) => res.status);
      await expect
        .poll(
          async () => {
            const result = await writer.query<{ blocked: boolean }>(
              'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked',
              [pid],
            );
            return result.rows[0]?.blocked;
          },
          { timeout: 2000 },
        )
        .toBe(true);
      if (scenario === 'weight') {
        await writer.query("SET LOCAL lock_timeout = '500ms'");
        await writer.query(
          'UPDATE student_onboarding_profiles SET weight_kg = 82 WHERE user_id = $1',
          [student],
        );
      } else {
        // The FK needs KEY SHARE on users. Allow PG's default 1s deadlock check to run.
        await writer.query("SET LOCAL lock_timeout = '3s'");
        await writer.query(
          'INSERT INTO onboarding_uploads (user_id, attachment_id) VALUES ($1, $2)',
          [student, attachmentId],
        );
      }
      await writer.query('COMMIT');
      const status = await response;
      expect(errors.join('')).not.toContain('40P01');
      expect(status).toBe(204);
      expect((await writer.query('SELECT action FROM injury_consent_events')).rows).toEqual([
        { action },
      ]);
      if (scenario === 'weight') {
        expect(
          (await writer.query('SELECT weight_kg FROM student_onboarding_profiles')).rows,
        ).toEqual([{ weight_kg: '82.00' }]);
      } else {
        expect(
          (await writer.query('SELECT user_id, attachment_id FROM onboarding_uploads')).rows,
        ).toEqual([{ user_id: student, attachment_id: attachmentId }]);
      }
    } finally {
      try {
        if (created) await writer.query('ROLLBACK');
        await db.destroy();
        if (created) await writer.query('DROP SCHEMA ' + schema + ' CASCADE');
      } finally {
        await writer.end();
      }
    }
  },
);
