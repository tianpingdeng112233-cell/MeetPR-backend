import { randomUUID } from 'node:crypto';
import { expect, onTestFinished } from 'vitest';
import { createPool } from '../../src/db/pool';
import { readFileSync } from 'node:fs';
import type { IMemoryDb } from 'pg-mem';

export function migrateStudentPhone(mem: IMemoryDb) {
  // pg-mem generates a different name for 0096's unnamed CHECK.
  mem.public.none(
    readFileSync('db/migrations/0121-student-phone-auth.sql', 'utf8').replace(
      'DROP CONSTRAINT coach_signup_otps_purpose_check',
      'DROP CONSTRAINT coach_signup_otps_constraint_1',
    ),
  );
}

export async function studentPhonePostgres(availableConnections = 4) {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search)
    throw new Error('Local PostgreSQL only');
  const schema = 'phone108_' + randomUUID().replaceAll('-', '');
  const pool = createPool(url.href, {
    max: availableConnections + 1, // One connection is held by the migration fixture.
    connectionTimeoutMillis: 1500,
    options: '-c search_path=' + schema + ' -c lock_timeout=3000',
  });
  const client = await pool.connect();
  onTestFinished(async () => {
    try {
      await client.query('ROLLBACK');
      await client.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      client.release();
      await pool.end();
    }
  });
  expect((await client.query('show server_version_num')).rows[0].server_version_num).toMatch(
    /^17\d{4}$/,
  );
  await client.query('CREATE SCHEMA ' + schema);
  const migrate = (file: string) =>
    client.query(
      readFileSync('db/migrations/' + file + '.sql', 'utf8').replace(
        'SET search_path TO public;',
        'SET search_path TO ' + schema + ';',
      ),
    );
  for (const file of [
    '0001-init-users',
    '0003.5-init-profile-tables',
    '0039-multi-device-sessions',
    '0044-add-admin-role',
    '0064-global-identity',
    '0107-security-assessment-hardening',
    '0066-add-user-timezone',
    '0096-coach-self-signup',
  ])
    await migrate(file);
  await client.query(
    'ALTER TABLE users ADD COLUMN suspended_at timestamptz, ADD COLUMN is_test boolean default false',
  );
  return { client, pool, migrate };
}
