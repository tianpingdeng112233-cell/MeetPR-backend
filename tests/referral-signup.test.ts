import { createHash, randomInt, randomUUID } from 'node:crypto';
import { DataType } from 'pg-mem';
import pino from 'pino';
import { expect, it, onTestFinished } from 'vitest';
import { createApp } from '../src/app';
import { createDb } from '../src/db/kysely';
import { config } from './helpers/studentActions';
import { makeMigrationDb, runMigration } from './helpers/migrations';
import { supertestApp } from './helpers/supertest';

const email = 'fixture@example.invalid';
const role = 'coached_student';

async function signup(mode: 'off' | 'required') {
  const mem = makeMigrationDb();
  mem.public.registerFunction({
    name: 'hashtext',
    args: [DataType.text],
    returns: DataType.integer,
    implementation: () => 1,
  });
  mem.public.registerFunction({
    name: 'pg_advisory_xact_lock',
    args: [DataType.integer],
    returns: DataType.integer,
    implementation: () => 1,
  });
  for (const migration of [
    '0001-init-users',
    '0003.5-init-profile-tables',
    '0039-multi-device-sessions',
    '0064-global-identity',
    '0065-email-channel',
    '0066-add-user-timezone',
    '0072-email-signup-codes',
    '0107-security-assessment-hardening',
  ]) {
    runMigration(mem, 'db/migrations/' + migration + '.sql');
  }
  mem.public.none(
    "ALTER TABLE users ADD COLUMN suspended_at timestamptz; CREATE TABLE coach_review_words(id uuid default gen_random_uuid(),word text); INSERT INTO coach_review_words(word) VALUES ('blocked')",
  );
  const { Pool } = mem.adapters.createPg();
  const db = createDb(new Pool());
  onTestFinished(async () => db.destroy());
  const api = supertestApp(
    createApp({
      db,
      config: { ...config, EMAIL_SIGNUP_VERIFICATION: mode, SELF_SIGNUP_ROLES: role },
      logger: pino({ level: 'silent' }),
    }),
  );
  const code = mode === 'required' ? String(randomInt(100000, 1000000)) : undefined;
  if (code)
    await db
      .insertInto('email_signup_codes')
      .values({
        email,
        code_hash: createHash('sha256').update(code).digest('hex'),
        expires_at: new Date(Date.now() + 600000),
      })
      .execute();
  const password = randomUUID();
  const register = (displayName?: string) =>
    api.post('/auth/email/register').send({ email, role, password, code, displayName });
  return { db, api, password, register };
}

it.each(['off', 'required'] as const)(
  'stores the trimmed student display name on signup with verification %s',
  async (mode) => {
    const { db, api, password, register } = await signup(mode);
    const name = '名'.repeat(100);
    const result = await register('  ' + name + '  ').expect(201);
    expect(
      await db.selectFrom('student_profiles').select(['display_name', 'user_id']).execute(),
    ).toEqual([{ display_name: name, user_id: result.body.user.id }]);
    const login = await api.post('/auth/email/login').send({ email, password }).expect(200);
    expect(login.body.user.id).toBe(result.body.user.id);
  },
);
it.each(['off', 'required'] as const)(
  'blocks an unsafe nickname without creating a user or spending a code with verification %s',
  async (mode) => {
    const { db, register } = await signup(mode);
    await register('   ').expect(400);
    await register('x'.repeat(101)).expect(400);
    await register('a\u0000b').expect(400);
    await register('  BLOCKED  ').expect(422, { error: 'CONTENT_BLOCKED' });
    expect(await db.selectFrom('users').select('id').execute()).toEqual([]);
    expect(await db.selectFrom('student_profiles').select('user_id').execute()).toEqual([]);
    expect(
      await db.selectFrom('content_filter_events').select(['location', 'event_type']).execute(),
    ).toEqual([{ location: 'nickname', event_type: 'hit' }]);
    if (mode === 'required')
      expect(
        await db.selectFrom('email_signup_codes').select(['attempts', 'used_at']).execute(),
      ).toEqual([{ attempts: 0, used_at: null }]);
    await register('示').expect(201);
  },
);
it.each(['off', 'required'] as const)(
  'keeps legacy signup fields without creating a profile with verification %s',
  async (mode) => {
    const { db, register } = await signup(mode);
    const response = await register().expect(201);
    expect(response.body).toEqual({
      user: { id: expect.any(String), phone: null, email, role, createdAt: expect.any(String) },
      accessToken: expect.any(String),
      refreshToken: expect.any(String),
    });
    expect(await db.selectFrom('student_profiles').select('user_id').execute()).toEqual([]);
  },
);
