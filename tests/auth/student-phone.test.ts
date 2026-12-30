import { migrateStudentPhone, studentPhonePostgres } from '../helpers/studentPhoneMigration';
import bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'node:crypto';
import pino from 'pino';
import { afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { loadConfig } from '../../src/config';
import { createDb } from '../../src/db/kysely';
import { makeMigrationDb, runMigration } from '../helpers/migrations';
import { migrateCoachSignup } from '../helpers/coachSignupMigration';
import { supertestApp } from '../helpers/supertest';

const env = {
  NODE_ENV: 'test',
  DATABASE_URL: 'unused',
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  COACH_SELF_SIGNUP_ENABLED: 'true',
  TRIAL_LEDGER_KEY: randomBytes(32).toString('hex'),
  STUDENT_PHONE_AUTH_ENABLED: 'true',
  SELF_SIGNUP_ROLES: 'coached_student,self_train_student',
};
const phone = '+8613800138000';
const code = '856721';
afterEach(() => vi.useRealTimers());

function setup(overrides: NodeJS.ProcessEnv = {}, logger = pino({ level: 'silent' })) {
  const mem = makeMigrationDb();
  for (const file of [
    '0001-init-users',
    '0003.5-init-profile-tables',
    '0039-multi-device-sessions',
    '0044-add-admin-role',
    '0064-global-identity',
    '0065-email-channel',
    '0066-add-user-timezone',
    '0107-security-assessment-hardening',
  ])
    runMigration(mem, 'db/migrations/' + file + '.sql');
  mem.public.none(
    'ALTER TABLE users ADD COLUMN suspended_at timestamptz, ADD COLUMN is_test boolean default false',
  );
  mem.public.none(
    'CREATE TABLE coach_review_words (id uuid PRIMARY KEY, word text NOT NULL UNIQUE)',
  );
  migrateCoachSignup(mem);
  migrateStudentPhone(mem);
  const { Pool } = mem.adapters.createPg();
  const db = createDb(new Pool());
  return clients(db, overrides, logger);
}
function clients(
  db: ReturnType<typeof createDb>,
  overrides: NodeJS.ProcessEnv,
  logger = pino({ level: 'silent' }),
) {
  const config = loadConfig({ ...env, ...overrides });
  const sendOtp = vi.fn((_phone: string) => Promise.resolve(code));
  const sendSmsAlert = vi.fn((_to: string, _sent: number) => Promise.resolve());
  const instance = () => supertestApp(createApp({ config, logger, db, sendOtp, sendSmsAlert }));
  return { api: instance(), db, sendOtp, sendSmsAlert, instance };
}

it('A1 hides every new route before parsing JSON and publishes explicit false', async () => {
  const { api, sendOtp } = setup({ STUDENT_PHONE_AUTH_ENABLED: 'false' });
  await api.get('/app/config').expect(200, { coachSelfSignup: true, studentPhoneAuth: false });
  for (const path of [
    '/auth/student/sms',
    '/auth/student/register',
    '/auth/student/sms-login',
    '/auth/student/reset-password',
    '/me/phone/sms',
    '/me/phone',
    '/me/password',
  ]) {
    await api
      .post(path.toUpperCase() + '/')
      .type('json')
      .send('{')
      .expect(404);
  }
  await api.put('/me/phone').type('json').send('{').expect(404);
  expect(sendOtp).not.toHaveBeenCalled();
});

type Api = ReturnType<typeof setup>['api'];
const sms = (api: Api, purpose: string, number = phone) =>
  api.post('/auth/student/sms').send({ phone: number, purpose });
const register = (api: Api, number = phone) =>
  api.post('/auth/student/register').send({ phone: number, code, agreed: true });
const me = (api: Api, token: string) => api.get('/me').auth(token, { type: 'bearer' });

it('A2 registers a passwordless student beside a coach, with independent sessions', async () => {
  const { api, sendOtp, db } = setup();
  await api.get('/app/config').expect(200, { coachSelfSignup: true, studentPhoneAuth: true });
  const password = randomBytes(16).toString('hex');
  await db
    .insertInto('users')
    .values({ phone, password_hash: await bcrypt.hash(password, 4), role: 'coach' })
    .execute();
  await sms(api, 'register').expect(204);
  await api.post('/auth/student/register').send({ phone, code, agreed: false }).expect(422);
  const { body } = await register(api).expect(201);
  expect(body.user).toMatchObject({ phone, email: null, role: 'coached_student' });
  expect((await me(api, body.accessToken).expect(200)).body.user).toMatchObject({
    id: body.user.id,
    phone,
    hasPassword: false,
  });
  await sms(api, 'register').expect(409, { error: 'STUDENT_PHONE_TAKEN' });
  await register(api).expect(409, { error: 'STUDENT_PHONE_TAKEN' });
  expect(sendOtp).toHaveBeenCalledTimes(1);
  const coach = await api.post('/auth/login').send({ phone, password, role: 'coach' }).expect(200);
  expect(coach.body.user.role).toBe('coach');
  await me(api, coach.body.accessToken).expect(200);
});

it('selects a same-number coach by role with only student phone auth enabled', async () => {
  const { api, db } = setup({ COACH_SELF_SIGNUP_ENABLED: 'false' });
  await db
    .insertInto('users')
    .values({ phone, role: 'coach', password_hash: await bcrypt.hash(password, 4) })
    .execute();
  await sms(api, 'register').expect(204);
  await register(api).expect(201);
  const coach = await api.post('/auth/login').send({ phone, password, role: 'coach' }).expect(200);
  expect(coach.body.user.role).toBe('coach');
  await api.post('/auth/login').send({ phone, password, role: 'student' }).expect(401);

  // Rolling both flags back leaves the student account in place.
  const off = clients(db, {
    COACH_SELF_SIGNUP_ENABLED: 'false',
    STUDENT_PHONE_AUTH_ENABLED: 'false',
  }).api;
  const after = await off.post('/auth/login').send({ phone, password, role: 'coach' }).expect(200);
  expect(after.body.user.role).toBe('coach');
});

function clock() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-30T04:00:00Z'));
  return (ms = 60000) => vi.setSystemTime(Date.now() + ms);
}
const login = (api: Api, number = phone, otp = code) =>
  api.post('/auth/student/sms-login').send({ phone: number, code: otp });
const reset = (api: Api, password: string) =>
  api.post('/auth/student/reset-password').send({ phone, code, password });

it('A3 never sends login or reset codes to missing or coach-only accounts and blocks suspended students', async () => {
  const { api, db, sendOtp } = setup();
  for (const purpose of ['login', 'reset']) {
    await sms(api, purpose).expect(404, { error: 'STUDENT_NOT_FOUND' });
  }
  await login(api).expect(404, { error: 'STUDENT_NOT_FOUND' });
  await db
    .insertInto('users')
    .values({ phone, role: 'coach', password_hash: 'disabled' })
    .execute();
  await sms(api, 'login').expect(404, { error: 'STUDENT_NOT_FOUND' });
  expect(sendOtp).not.toHaveBeenCalled();
  await db
    .insertInto('users')
    .values({
      phone,
      role: 'self_train_student',
      suspended_at: new Date(),
      password_hash: 'disabled',
    })
    .execute();
  await sms(api, 'login').expect(204);
  await login(api).expect(403, { error: 'ACCOUNT_SUSPENDED' });
});

it('A4 legacy self-train login and reset preserve identity, rotate password and revoke refresh', async () => {
  const tick = clock();
  const { api } = setup();
  const password = randomBytes(16).toString('hex');
  const legacy = await api
    .post('/auth/register')
    .send({ phone, password, role: 'self_train_student' })
    .expect(201);
  await sms(api, 'login').expect(204);
  const session = await login(api).expect(200);
  expect(session.body.user).toEqual(legacy.body.user);
  expect((await me(api, session.body.accessToken)).body.user.hasPassword).toBe(true);
  await login(api).expect(422, { error: 'INVALID_OTP' });
  tick();
  const replacement = randomBytes(16).toString('hex');
  await sms(api, 'reset').expect(204);
  await reset(api, replacement).expect(204);
  await api.post('/auth/refresh').send({ refreshToken: session.body.refreshToken }).expect(401);
  await api.post('/auth/login').send({ phone, password }).expect(401);
  const updated = await api.post('/auth/login').send({ phone, password: replacement }).expect(200);
  expect(updated.body.user).toEqual(legacy.body.user);
});

const other = '+8613800138001';
const password = randomBytes(16).toString('hex');
async function emailStudent(api: Api, email = 'first@example.com') {
  const { body } = await api
    .post('/auth/email/register')
    .send({ email, password, role: 'coached_student' })
    .expect(201);
  return { email, token: body.accessToken as string, id: body.user.id as string };
}
const linkSms = (api: Api, token: string, purpose: string, number?: string) =>
  api.post('/me/phone/sms').auth(token, { type: 'bearer' }).send({ purpose, phone: number });
const bind = (api: Api, token: string, number = phone) =>
  api.post('/me/phone').auth(token, { type: 'bearer' }).send({ phone: number, code });

it('invalidates only the resetting student’s unused email codes after SMS reset', async () => {
  const tick = clock();
  const { api, db } = setup();
  const owner = await emailStudent(api);
  const peer = await emailStudent(api, 'peer@example.com');
  await linkSms(api, owner.token, 'bind', phone).expect(204);
  await bind(api, owner.token).expect(200);
  tick();
  const emailCode = '123456';
  for (const user of [owner, peer]) {
    await db
      .insertInto('password_reset_codes')
      .values({
        user_id: user.id,
        code_hash: createHash('sha256').update(emailCode).digest('hex'),
        expires_at: new Date(Date.now() + 600000),
      })
      .execute();
  }
  await sms(api, 'reset').expect(204);
  await reset(api, randomBytes(16).toString('hex')).expect(204);
  const emailReset = (email: string) =>
    api.post('/auth/email/reset').send({
      email,
      code: emailCode,
      newPassword: randomBytes(16).toString('hex'),
    });
  await emailReset(owner.email).expect(401, { error: 'AUTH_INVALID_RESET_CODE' });
  await emailReset(peer.email).expect(204);
});

it('A5 binds an email student beside a coach, preserving all three login methods', async () => {
  const tick = clock();
  const { api, db, sendOtp } = setup();
  const { email, token, id } = await emailStudent(api);
  await db
    .insertInto('users')
    .values({ phone, role: 'coach', password_hash: 'disabled' })
    .execute();
  await linkSms(api, token, 'change', other).expect(409, { error: 'PHONE_NOT_BOUND' });
  await linkSms(api, token, 'current').expect(409, { error: 'PHONE_NOT_BOUND' });
  await linkSms(api, token, 'bind', phone).expect(204);
  await bind(api, token).expect(200, { phone });
  await bind(api, token).expect(409, { error: 'PHONE_ALREADY_BOUND' });
  await linkSms(api, token, 'bind', other).expect(409, { error: 'PHONE_ALREADY_BOUND' });
  const second = await emailStudent(api, 'second@example.com');
  await linkSms(api, second.token, 'bind', phone).expect(409, { error: 'STUDENT_PHONE_TAKEN' });
  await bind(api, second.token).expect(409, { error: 'STUDENT_PHONE_TAKEN' });
  expect(sendOtp).toHaveBeenCalledTimes(1);
  tick();
  await sms(api, 'login').expect(204);
  for (const response of [
    await login(api),
    await api.post('/auth/login').send({ phone, password }),
    await api.post('/auth/email/login').send({ email, password }),
  ]) {
    expect(response.status).toBe(200);
    expect(response.body.user.id).toBe(id);
  }
});

const change = (api: Api, token: string, proof: object) =>
  api
    .put('/me/phone')
    .auth(token, { type: 'bearer' })
    .send({ phone: other, code, ...proof });

it('rejects all four credential routes after reset even when the owner signs in again', async () => {
  const tick = clock();
  const { api, sendOtp } = setup();
  await sms(api, 'register').expect(204);
  const { body } = await register(api).expect(201);
  const old = body.accessToken as string;
  tick();
  await sms(api, 'reset').expect(204);
  await reset(api, password).expect(204);
  const denied = async () => {
    const error = { error: 'AUTH_INVALID_TOKEN' };
    await linkSms(api, old, 'change', other).expect(401, error);
    await bind(api, old, other).expect(401, error);
    await change(api, old, { password }).expect(401, error);
    await api
      .post('/me/password')
      .auth(old, { type: 'bearer' })
      .send({ newPassword: password })
      .expect(401, error);
    expect(sendOtp).toHaveBeenCalledTimes(2);
  };
  await denied();
  const owner = await api.post('/auth/login').send({ phone, password }).expect(200);
  await denied();
  // A revoked device must not exhaust the signed-in owner's SMS allowance.
  for (let i = 0; i < 9; i++)
    await linkSms(api, old, 'change', other).expect(401, { error: 'AUTH_INVALID_TOKEN' });
  await linkSms(api, owner.body.accessToken, 'change', other).expect(204);
});

it('allows at most five seconds of skew between access issuance and session creation', async () => {
  clock();
  const { api, db, sendOtp } = setup();
  const { id, token } = await emailStudent(api);
  const shift = (ms: number) =>
    db
      .updateTable('sessions')
      .set({ created_at: new Date(Date.now() + ms) })
      .where('user_id', '=', id)
      .execute();
  await shift(5001);
  await linkSms(api, token, 'bind', phone).expect(401, { error: 'AUTH_INVALID_TOKEN' });
  expect(sendOtp).not.toHaveBeenCalled();
  await shift(5000);
  await linkSms(api, token, 'bind', phone).expect(204);
  await bind(api, token).expect(200);
});

it.each(['before', 'after'])(
  'allows binding with the access token issued %s session refresh',
  async (when) => {
    const tick = clock();
    const { api } = setup();
    const { body } = await api
      .post('/auth/email/register')
      .send({ email: 'student@example.com', password, role: 'coached_student' })
      .expect(201);
    tick();
    const refreshed = await api
      .post('/auth/refresh')
      .send({ refreshToken: body.refreshToken })
      .expect(200);
    const token = (when === 'before' ? body : refreshed.body).accessToken as string;
    await linkSms(api, token, 'bind', phone).expect(204);
    await bind(api, token).expect(200, { phone });
  },
);

it.each([true, false])(
  'A6 changes phone with password_set=%s, preserves session and frees old number',
  async (hasPassword) => {
    const tick = clock();
    const { api, sendOtp } = setup();
    if (!hasPassword) await sms(api, 'register').expect(204);
    const { body } = await (
      hasPassword
        ? api.post('/auth/register').send({ phone, password, role: 'coached_student' })
        : register(api)
    ).expect(201);
    const token = body.accessToken as string;
    tick();
    await linkSms(api, token, 'current').expect(204);
    expect(sendOtp.mock.calls.at(-1)?.[0]).toBe(phone);
    await linkSms(api, token, 'change', other).expect(204);
    if (hasPassword) {
      await change(api, token, { currentCode: code }).expect(403, { error: 'PASSWORD_MISMATCH' });
      await change(api, token, { password: password + 'x' }).expect(403, {
        error: 'PASSWORD_MISMATCH',
      });
    } else {
      await change(api, token, { password }).expect(422, { error: 'INVALID_OTP' });
      await change(api, token, { code: '999999', currentCode: code }).expect(422, {
        error: 'INVALID_OTP',
      });
      await change(api, token, { currentCode: '999999' }).expect(422, {
        error: 'INVALID_CURRENT_OTP',
      });
    }
    await change(api, token, hasPassword ? { password } : { currentCode: code }).expect(200, {
      phone: other,
    });
    expect((await me(api, token)).body.user.phone).toBe(other);
    await api.post('/auth/refresh').send({ refreshToken: body.refreshToken }).expect(200);
    await sms(api, 'login').expect(404);
    await api.post('/auth/login').send({ phone, password }).expect(401);
    tick();
    await sms(api, 'register').expect(204);
    await register(api).expect(201);
    await sms(api, 'login', other).expect(204);
    expect((await login(api, other).expect(200)).body.user.id).toBe(body.user.id);
  },
);

it('A7 allows first password only once and keeps the session', async () => {
  const { api } = setup();
  await sms(api, 'register').expect(204);
  const { body } = await register(api).expect(201);
  const set = () =>
    api
      .post('/me/password')
      .auth(body.accessToken, { type: 'bearer' })
      .send({ newPassword: password });
  await set().expect(204);
  await set().expect(409, { error: 'PASSWORD_ALREADY_SET' });
  expect((await me(api, body.accessToken)).body.user.hasPassword).toBe(true);
  expect((await api.post('/auth/login').send({ phone, password }).expect(200)).body.user.id).toBe(
    body.user.id,
  );
});

it('A8 shares cooldown and ten daily sends with coach, isolates purposes, expires and exhausts codes', async () => {
  const tick = clock();
  const { api, sendOtp } = setup();
  const coach = () => api.post('/auth/coach/sms').send({ phone, purpose: 'bind' });
  await coach().expect(204);
  await register(api).expect(422, { error: 'INVALID_OTP' });
  tick(59999);
  await sms(api, 'register').expect(429, { error: 'SMS_RATE_LIMITED' });
  tick(1);
  await sms(api, 'register').expect(204);
  await api
    .post('/auth/coach/register')
    .send({ phone, code, password, displayName: '测试', agreed: true })
    .expect(422, { error: 'INVALID_OTP' });
  await coach().expect(429);
  tick(300000);
  await register(api).expect(422, { error: 'INVALID_OTP' });
  await sms(api, 'register').expect(204);
  for (let i = 0; i < 5; i++)
    await api
      .post('/auth/student/register')
      .send({ phone, code: '111111', agreed: true })
      .expect(422, { error: 'INVALID_OTP' });
  await register(api).expect(422, { error: 'INVALID_OTP' });
  tick();
  await sms(api, 'register').expect(204);
  await register(api).expect(201);
  tick();
  await sms(api, 'reset').expect(204);
  await login(api).expect(422, { error: 'INVALID_OTP' });
  await reset(api, password).expect(204);
  expect(
    (
      await me(
        api,
        (await api.post('/auth/login').send({ phone, password }).expect(200)).body.accessToken,
      )
    ).body.user.hasPassword,
  ).toBe(true);
  for (let i = 0; i < 5; i++) {
    tick();
    await sms(api, 'login').expect(204);
  }
  tick();
  await sms(api, 'login').expect(429, { error: 'SMS_RATE_LIMITED' });
  await coach().expect(429);
  expect(sendOtp).toHaveBeenCalledTimes(10);
  vi.setSystemTime(new Date('2026-12-30T16:00:00Z'));
  await sms(api, 'login').expect(204);
});

it('A9 limits public requests by IP and authenticated requests by account for an hour', async () => {
  const tick = clock();
  const { api } = setup({ TRUST_PROXY: '1' });
  const first = await emailStudent(api);
  const second = await emailStudent(api, 'second@example.com');
  for (let i = 0; i < 30; i++) await sms(api, 'login').expect(404);
  await sms(api, 'login').expect(429, { error: 'SMS_RATE_LIMITED' });
  await sms(api, 'login').set('X-Forwarded-For', '192.0.2.1').expect(404);
  for (let i = 0; i < 10; i++) await linkSms(api, first.token, 'current').expect(409);
  await linkSms(api, first.token, 'current')
    .set('X-Forwarded-For', '192.0.2.1')
    .expect(429, { error: 'SMS_RATE_LIMITED' });
  await linkSms(api, second.token, 'current').expect(409);
  tick(3600000);
  await sms(api, 'login').expect(404);
});

it('A9 shares daily cap across instances and purposes, not coaches, and alerts once per tier', async () => {
  clock();
  const to = 'notify@example.com';
  const { api, instance, sendSmsAlert, sendOtp } = setup({
    REPORT_NOTIFY_EMAIL: to,
    STUDENT_SMS_DAILY_CAP: '5',
  });
  const second = instance();
  const { token } = await emailStudent(api);
  sendOtp.mockRejectedValueOnce(new Error('provider failure'));
  await sms(api, 'register').expect(502, { error: 'SMS_SEND_FAILED' });
  for (let i = 0; i < 3; i++) await sms(api, 'register', '+861380013801' + String(i)).expect(204);
  expect(sendSmsAlert).not.toHaveBeenCalled();
  await linkSms(second, token, 'bind', other).expect(204);
  expect(sendSmsAlert.mock.calls).toEqual([[to, 4]]);
  sendSmsAlert.mockRejectedValueOnce(new Error('delivery failure'));
  await sms(api, 'register').expect(204);
  for (const client of [api, second])
    await sms(client, 'register', '+8613800138002').expect(429, { error: 'SMS_RATE_LIMITED' });
  expect(sendSmsAlert.mock.calls).toEqual([
    [to, 4],
    [to, 5],
  ]);
  await second
    .post('/auth/coach/sms')
    .send({ phone: '+8613800138002', purpose: 'bind' })
    .expect(204);
  vi.setSystemTime(new Date('2026-12-30T16:00:00Z'));
  await sms(second, 'register').expect(204);
  expect(sendOtp).toHaveBeenCalledTimes(8);
});

it('A10 concurrent registration or binding of the same phone succeeds once', async () => {
  const { api, instance } = setup();
  await concurrentWrites(api, instance());
});
async function concurrentWrites(api: Api, second: Api) {
  await sms(api, 'register').expect(204);
  const registrations = await Promise.all([register(api), register(second)]);
  expect(registrations.map((r) => r.status).sort()).toEqual([201, 409]);
  const { token } = await emailStudent(api);
  await linkSms(api, token, 'bind', other).expect(204);
  const rival = await emailStudent(second, 'second@example.com');
  await bind(second, rival.token, other).expect(422, { error: 'INVALID_OTP' });
  const links = await Promise.all([bind(api, token, other), bind(second, token, other)]);
  expect(links.map((r) => r.status).sort()).toEqual([200, 409]);
}

it.skipIf(process.env.SPEC108_TEST_POSTGRES !== '1')(
  'A9/A10 serializes two instances at the final slot and locks concurrent writes on PG17',
  async () => {
    const { pool, migrate } = await studentPhonePostgres();
    await migrate('0121-student-phone-auth');
    const { api, instance, sendOtp } = clients(createDb(pool), { STUDENT_SMS_DAILY_CAP: '3' });
    const second = instance();
    await concurrentWrites(api, second);
    const requests = await Promise.all([
      sms(api, 'register', '+8613800138002'),
      sms(second, 'register', '+8613800138003'),
    ]);
    expect(requests.map((r) => r.status).sort()).toEqual([204, 429]);
    expect(sendOtp).toHaveBeenCalledTimes(3);
  },
);

it('A11 redacts malformed, oversized, provider and validation errors and attributes all three auth actions', async () => {
  const tick = clock();
  let log = '';
  const logger = pino(
    { level: 'info' },
    {
      write: (chunk) => {
        log += chunk;
      },
    },
  );
  const { api, db, sendOtp } = setup({}, logger);
  const raw = JSON.stringify({ phone, code, password });
  const bad = await api
    .post('/AUTH/STUDENT/REGISTER/')
    .type('json')
    .send(raw.slice(0, -1))
    .expect(400, { error: 'VALIDATION_ERROR' });
  const huge = await api
    .put('/me/phone')
    .type('json')
    .send(raw + ' '.repeat(1024 * 1024))
    .expect(413, { error: 'payload_too_large' });
  sendOtp.mockRejectedValueOnce(new Error(raw));
  const failed = await sms(api, 'register').expect(502, { error: 'SMS_SEND_FAILED' });
  const invalid = await api
    .post('/auth/student/sms')
    .send({ phone: raw, purpose: 'login' })
    .expect(422, { error: 'VALIDATION_ERROR' });
  await sms(api, 'register').expect(204);
  const { body } = await register(api).expect(201);
  tick();
  await sms(api, 'login').expect(204);
  await login(api).expect(200);
  tick();
  await sms(api, 'reset').expect(204);
  await reset(api, password).expect(204);
  const audits = () => db.selectFrom('user_operation_logs').selectAll().execute();
  await expect
    .poll(async () =>
      (await audits())
        .filter((row) => row.user_id === body.user.id)
        .map((row) => row.op_type)
        .sort(),
    )
    .toEqual([
      'POST /auth/student/register',
      'POST /auth/student/reset-password',
      'POST /auth/student/sms-login',
    ]);
  const output = [
    log,
    JSON.stringify(await audits()),
    bad.text,
    huge.text,
    failed.text,
    invalid.text,
  ].join('\n');
  expect(log).toContain('request completed');
  for (const secret of [phone, code, password]) expect(output.includes(secret)).toBe(false);
});

it('rejects disabled registration before sending or reserving a daily slot', async () => {
  const { api, db, sendOtp } = setup({
    SELF_SIGNUP_ROLES: 'self_train_student',
    STUDENT_SMS_DAILY_CAP: '1',
  });
  await sms(api, 'register').expect(403, { error: 'AUTH_REGISTRATION_DISABLED' });
  expect(sendOtp).not.toHaveBeenCalled();
  expect(await db.selectFrom('student_sms_daily').select('sent').execute()).toEqual([]);
  await sms(clients(db, { STUDENT_SMS_DAILY_CAP: '1' }).api, 'register').expect(204);
});

it('A1/A2 enforces production prerequisites, self signup roles and student-only access', async () => {
  const production = { NODE_ENV: 'production', COACH_SELF_SIGNUP_ENABLED: 'false' };
  expect(() => setup({ ...production, SMS_PROVIDER: 'stub' })).toThrow(/SMS_PROVIDER/);
  expect(() => setup({ ...production, TRIAL_LEDGER_KEY: undefined })).toThrow(/TRIAL_LEDGER_KEY/);
  const { api, db } = setup({ SELF_SIGNUP_ROLES: 'self_train_student' });
  await register(api).expect(403, { error: 'AUTH_REGISTRATION_DISABLED' });
  await api.post('/me/phone').send({ phone, code }).expect(401);
  await db
    .insertInto('users')
    .values({ phone, role: 'admin', password_hash: await bcrypt.hash(password, 4) })
    .execute();
  const admin = await api.post('/auth/login').send({ phone, password, role: 'coach' }).expect(200);
  for (const req of [
    api.post('/me/phone/sms'),
    api.post('/me/phone'),
    api.put('/me/phone'),
    api.post('/me/password'),
  ])
    await req.auth(admin.body.accessToken, { type: 'bearer' }).send({}).expect(403);
});

it('A2/A3/A5/A6 admin numbers are taken for enrollment and absent for recovery and login', async () => {
  const { api, db } = setup({ STUDENT_PHONE_AUTH_ENABLED: 'false' });
  await db
    .insertInto('users')
    .values({ phone, role: 'admin', password_hash: 'disabled' })
    .execute();
  await api
    .post('/auth/register')
    .send({ phone, password, role: 'coached_student' })
    .expect(409, { error: 'AUTH_PHONE_TAKEN' });
  const { api: enabled, sendOtp } = clients(db, {});
  const taken = { error: 'STUDENT_PHONE_TAKEN' };
  const missing = { error: 'STUDENT_NOT_FOUND' };
  await sms(enabled, 'register').expect(409, taken);
  await register(enabled).expect(409, taken);
  await sms(enabled, 'login').expect(404, missing);
  await sms(enabled, 'reset').expect(404, missing);
  await login(enabled).expect(404, missing);
  await reset(enabled, password).expect(404, missing);
  const { token } = await emailStudent(enabled);
  await linkSms(enabled, token, 'bind', phone).expect(409, taken);
  await bind(enabled, token).expect(409, taken);
  const { body } = await enabled
    .post('/auth/register')
    .send({ phone: other, password, role: 'coached_student' })
    .expect(201);
  await linkSms(enabled, body.accessToken, 'change', phone).expect(409, taken);
  await enabled
    .put('/me/phone')
    .auth(body.accessToken, { type: 'bearer' })
    .send({ phone, code, password })
    .expect(409, taken);
  expect(sendOtp).not.toHaveBeenCalled();
});

it('A6 refuses to send current to a legacy international number', async () => {
  const { api, sendOtp } = setup();
  const { body } = await api
    .post('/auth/register')
    .send({ phone: '+12025550123', password, role: 'coached_student' })
    .expect(201);
  await linkSms(api, body.accessToken, 'current').expect(422, { error: 'VALIDATION_ERROR' });
  expect(sendOtp).not.toHaveBeenCalled();
});

it('A9 never repeats a tier when instances change the cap mid-day', async () => {
  clock();
  const REPORT_NOTIFY_EMAIL = 'notify@example.com';
  const { api, db, sendSmsAlert } = setup({ REPORT_NOTIFY_EMAIL, STUDENT_SMS_DAILY_CAP: '1' });
  await sms(api, 'register').expect(204);
  expect(sendSmsAlert).toHaveBeenCalledTimes(2);
  const raised = clients(db, { REPORT_NOTIFY_EMAIL, STUDENT_SMS_DAILY_CAP: '2' });
  await sms(raised.api, 'register', other).expect(204);
  expect(raised.sendSmsAlert).not.toHaveBeenCalled();
});

it('A1 keeps legacy student and coach responses when unset and works without coach signup', async () => {
  const { api, db } = setup({
    STUDENT_PHONE_AUTH_ENABLED: undefined,
    COACH_SELF_SIGNUP_ENABLED: 'false',
  });
  await api.get('/app/config').expect(200, { coachSelfSignup: false, studentPhoneAuth: false });
  const { token } = await emailStudent(api);
  const old = await me(api, token).expect(200);
  expect(old.body.user).not.toHaveProperty('hasPassword');
  const disabled = clients(db, {
    COACH_SELF_SIGNUP_ENABLED: 'false',
    STUDENT_PHONE_AUTH_ENABLED: 'false',
  }).api;
  expect((await me(disabled, token)).text).toBe(old.text);
  const enabled = clients(db, { COACH_SELF_SIGNUP_ENABLED: 'false' }).api;
  await enabled.post('/auth/coach/sms').type('json').send('{').expect(404);
  await sms(enabled, 'register').expect(204);
  await register(enabled).expect(201);
});

it('A8 exhausts old-number attempts independently of the new code', async () => {
  const tick = clock();
  const { api } = setup();
  await sms(api, 'register').expect(204);
  const { body } = await register(api).expect(201);
  const token = body.accessToken as string;
  tick();
  await linkSms(api, token, 'current').expect(204);
  await linkSms(api, token, 'change', other).expect(204);
  for (let i = 0; i < 5; i++)
    await change(api, token, { currentCode: '999999' }).expect(422, {
      error: 'INVALID_CURRENT_OTP',
    });
  await change(api, token, { currentCode: code }).expect(422, { error: 'INVALID_CURRENT_OTP' });
  tick();
  await linkSms(api, token, 'current').expect(204);
  await change(api, token, { currentCode: code }).expect(200, { phone: other });
});

async function slowProvider({ api, instance, sendOtp, sendSmsAlert }: ReturnType<typeof clients>) {
  const second = instance();
  const { token } = await emailStudent(api);
  let release!: () => void;
  const pending = new Promise<string>((resolve) => {
    release = () => {
      resolve(code);
    };
  });
  sendOtp.mockImplementationOnce(() => pending);
  const first = linkSms(api, token, 'bind', phone).then((r) => r.status);
  try {
    await expect.poll(() => sendOtp.mock.calls.length).toBe(1);
    await sms(second, 'register', other).timeout({ response: 2000 }).expect(204);
    await sms(second, 'register', '+8613800138002')
      .timeout({ response: 2000 })
      .expect(429, { error: 'SMS_RATE_LIMITED' });
    expect(sendOtp).toHaveBeenCalledTimes(2);
    // The pending SMS must not lock the student's account.
    await api
      .patch('/me/timezone')
      .auth(token, { type: 'bearer' })
      .send({ timezone: 'Europe/London' })
      .timeout({ response: 2000 })
      .expect(204);
  } finally {
    release();
    expect(await first).toBe(204);
  }
  expect(sendSmsAlert).toHaveBeenCalledTimes(2);
}
const smallBudget = { STUDENT_SMS_DAILY_CAP: '2', REPORT_NOTIFY_EMAIL: 'notify@example.com' };

it('A9 counts an in-flight send while another number and an account update can finish', async () => {
  await slowProvider(setup(smallBudget));
});

it.skipIf(process.env.SPEC108_TEST_POSTGRES !== '1')(
  'A9 PG17 allows a second send and user update with two available pool connections',
  async () => {
    const { pool, migrate } = await studentPhonePostgres(2);
    await migrate('0121-student-phone-auth');
    await slowProvider(clients(createDb(pool), smallBudget));
  },
);

it('A9 refunds a failed send at the cap and lets a successful retry claim both tiers', async () => {
  clock();
  const { api, sendOtp, sendSmsAlert } = setup({ ...smallBudget, STUDENT_SMS_DAILY_CAP: '1' });
  sendOtp.mockRejectedValueOnce(new Error('provider failure'));
  await sms(api, 'register').expect(502, { error: 'SMS_SEND_FAILED' });
  expect(sendSmsAlert).not.toHaveBeenCalled();
  await sms(api, 'register').expect(204);
  expect(sendSmsAlert).toHaveBeenCalledTimes(2);
  await sms(api, 'register', other).expect(429);
});

it('A7 password rotation restores the flag after a legacy writer only updated the hash', async () => {
  const { api, db } = setup();
  await sms(api, 'register').expect(204);
  const { body } = await register(api).expect(201);
  await db
    .updateTable('users')
    .set({ password_hash: await bcrypt.hash(password, 4) })
    .where('id', '=', body.user.id)
    .execute();
  expect((await me(api, body.accessToken)).body.user.hasPassword).toBe(false);
  await api
    .put('/me/password')
    .auth(body.accessToken, { type: 'bearer' })
    .send({ old_password: password, new_password: randomBytes(16).toString('hex') })
    .expect(204);
  expect((await me(api, body.accessToken)).body.user.hasPassword).toBe(true);
});

it.skipIf(process.env.SPEC108_TEST_POSTGRES !== '1')(
  'A9 PG17 one available connection can reserve, refund and send',
  async () => {
    const { pool, migrate } = await studentPhonePostgres(1);
    await migrate('0121-student-phone-auth');
    const { api, sendOtp } = clients(createDb(pool), { STUDENT_SMS_DAILY_CAP: '1' });
    sendOtp.mockRejectedValueOnce(new Error('provider failure'));
    await sms(api, 'register').expect(502);
    await sms(api, 'register').expect(204);
    await sms(api, 'register', other).expect(429);
  },
);

it('A9 refunds the original reservation even if the provider fails after Beijing midnight', async () => {
  clock();
  const { api, sendOtp } = setup({ STUDENT_SMS_DAILY_CAP: '1' });
  const beforeMidnight = new Date('2026-12-30T15:59:59Z');
  vi.setSystemTime(beforeMidnight);
  sendOtp.mockImplementationOnce(() => {
    vi.setSystemTime(new Date('2026-12-30T16:00:00Z'));
    return Promise.reject(new Error('provider failure'));
  });
  await sms(api, 'register').expect(502);
  await sms(api, 'register', other).expect(204);
  await sms(api, 'register', phone).expect(429);
  vi.setSystemTime(beforeMidnight);
  await sms(api, 'register', phone).expect(204);
});

it.skipIf(process.env.SPEC108_TEST_POSTGRES !== '1')(
  'A8/A9 PG17 serializes the same number and refunds the losing request',
  async () => {
    const { pool, migrate } = await studentPhonePostgres(2);
    await migrate('0121-student-phone-auth');
    const { api, instance, sendOtp } = clients(createDb(pool), smallBudget);
    const results = await Promise.all([sms(api, 'register'), sms(instance(), 'register')]);
    expect(results.map((r) => r.status).sort()).toEqual([204, 429]);
    expect(sendOtp).toHaveBeenCalledTimes(1);
    await sms(api, 'register', other).expect(204);
    await sms(api, 'register', '+8613800138002').expect(429);
  },
);
