import { randomBytes, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { migrateCoachSignup } from '../helpers/coachSignupMigration';
import { createPlanSchema, runMigration } from '../helpers/migrations';
import bcrypt from 'bcrypt';
import { provisionCoach } from '../../scripts/provision-coach-global';
import { signTokenPair } from '../../src/routes/auth';
import pino from 'pino';
import supertest from 'supertest';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { ConfigSchema, loadConfig } from '../../src/config';
import { createDb } from '../../src/db/kysely';
import { makeMigrationDb } from '../helpers/migrations';
import { request } from '../helpers/inMemoryRequest';

const env = {
  NODE_ENV: 'test',
  DATABASE_URL: 'unused',
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
};
afterEach(() => vi.useRealTimers());
const ledgerKey = randomBytes(32).toString('hex');
let canListen = true;
beforeAll(async () => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') {
        reject(error);
        return;
      }
      canListen = false;
      resolve();
    });
    server.listen(0, '127.0.0.1', () =>
      server.close(() => {
        resolve();
      }),
    );
  });
});
const phone = '+8613800011111';
const code = '835209';
function setup(
  enabled = true,
  sendOtp = vi.fn((_phone: string) => Promise.resolve(code)),
  logger = pino({ level: 'silent' }),
  seedLegacy?: (mem: ReturnType<typeof makeMigrationDb>) => void,
) {
  const mem = makeMigrationDb();
  for (const file of [
    '0001-init-users',
    '0003.5-init-profile-tables',
    '0008-init-invite-codes',
    '0003.6-init-bind-requests',
    '0039-multi-device-sessions',
    '0044-add-admin-role',
    '0064-global-identity',
    '0066-add-user-timezone',
    '0095-coach-entitlements',
  ])
    runMigration(mem, 'db/migrations/' + file + '.sql');
  mem.public.none(
    'ALTER TABLE users ADD COLUMN suspended_at timestamptz, ADD COLUMN suspended_by uuid',
  );
  seedLegacy?.(mem);
  migrateCoachSignup(mem);
  mem.public.none('ALTER TABLE users ADD COLUMN password_set boolean NOT NULL DEFAULT true');
  mem.public.none(
    'CREATE TABLE coach_review_words (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), word text NOT NULL UNIQUE)',
  );
  runMigration(mem, 'db/migrations/0107-security-assessment-hardening.sql');
  const { Pool } = mem.adapters.createPg();
  const db = createDb(new Pool());
  const config = loadConfig({
    ...env,
    COACH_SELF_SIGNUP_ENABLED: String(enabled),
    TRIAL_LEDGER_KEY: ledgerKey,
  });
  const app = createApp({ config, logger, db, sendOtp });
  const api = canListen ? supertest(app) : request(app);
  return { mem, db, api, sendOtp, config };
}

it('requires a trial ledger key on enable and defaults coach self signup to off', () => {
  expect(loadConfig(env)).toHaveProperty('COACH_SELF_SIGNUP_ENABLED', false);
  expect(ConfigSchema.safeParse({ ...env, COACH_SELF_SIGNUP_ENABLED: 'true' }).success).toBe(false);
  const production = {
    ...env,
    NODE_ENV: 'production',
    TRIAL_LEDGER_KEY: ledgerKey,
    SMS_PROVIDER: 'stub',
  };
  expect(ConfigSchema.safeParse(production).success).toBe(true);
  expect(ConfigSchema.safeParse({ ...production, COACH_SELF_SIGNUP_ENABLED: 'true' }).success).toBe(
    false,
  );
});

it.each([false, true])(
  'publishes coachSelfSignup=%s and gates applications and new routes',
  async (enabled) => {
    const { api } = setup(enabled);
    expect((await api.get('/app/config')).body).toEqual({
      coachSelfSignup: enabled,
      studentPhoneAuth: false,
    });
    if (enabled) {
      const closed = await api.post('/coach-applications').send({});
      expect([closed.status, closed.body.error]).toEqual([410, 'APPLICATIONS_CLOSED']);
    } else {
      for (const path of [
        '/auth/coach/sms',
        '/auth/coach/register',
        '/auth/coach/sms-login',
        '/auth/coach/reset-password',
        '/coach/phone',
        '/coach/tour/complete',
      ]) {
        expect((await api.post(path).send({})).status).toBe(404);
      }
    }
  },
);

it('sends a register OTP once, shares cooldown with bind and stores only digests', async () => {
  const { api, mem, sendOtp } = setup();
  const send = (purpose: string) => api.post('/auth/coach/sms').send({ phone, purpose });
  const first = await send('register');
  expect([first.status, first.body]).toEqual([200, { trialAvailable: true }]);
  expect(sendOtp).toHaveBeenCalledTimes(1);
  const again = await send('bind');
  expect([again.status, again.body.error]).toEqual([429, 'SMS_RATE_LIMITED']);
  const stored = JSON.stringify(mem.public.many('select * from coach_signup_otps'));
  expect(stored).not.toContain(phone);
  expect(stored).not.toContain(code);
});

const password = 'signup-fixture-pass';
const form = { phone, code, password, displayName: '测试教练', agreed: true };
it('registers a coach, creates a default invite, awards one calendar month and returns a usable session', async () => {
  const { api, mem, db, config } = setup();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2028-01-30T16:00:00Z'));
  await api.post('/auth/coach/sms').send({ phone, purpose: 'register' });
  const signup = await api.post('/auth/coach/register').send(form);
  expect(signup.status).toBe(201);
  expect(signup.body.user).toMatchObject({ role: 'coach', phone });
  expect(signup.body.needsPhone).toBe(false);
  expect(
    (await api.post('/auth/refresh').send({ refreshToken: signup.body.refreshToken })).status,
  ).toBe(200);
  expect(mem.public.one('select display_name from coach_profiles').display_name).toBe(
    form.displayName,
  );
  expect(mem.public.one('select type from invite_codes').type).toBe('personal_permanent');
  expect(mem.public.one('select kind from coach_entitlement_events').kind).toBe('trial_started');
  expect(mem.public.many('select * from coach_trial_ledger')).toHaveLength(1);
  const admin = await db
    .insertInto('users')
    .values({ role: 'admin', password_hash: 'disabled' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const adminToken = signTokenPair(config, admin.id, 'admin', randomUUID()).accessToken;
  const details = await api
    .get('/admin/coaches/' + String(signup.body.user.id) + '/entitlement')
    .set('Authorization', 'Bearer ' + adminToken);
  expect(details.body.entitlement).toMatchObject({
    trial_started_on: '2028-01-31',
    trial_until: '2028-02-29',
  });
  const replay = await api.post('/auth/coach/register').send(form);
  expect([replay.status, replay.body.error]).toEqual([409, 'COACH_PHONE_TAKEN']);
});

it('keeps a shared phone in two independent accounts and defaults app login to the student', async () => {
  const { api } = setup();
  await api.post('/auth/coach/sms').send({ phone, purpose: 'register' });
  const coach = await api.post('/auth/coach/register').send(form);
  const student = await api
    .post('/auth/register')
    .send({ phone, password: 'student-fixture-pass', role: 'coached_student' });
  expect(student.status).toBe(201);
  const login = (password: string, role?: string) =>
    api.post('/auth/login').send({ phone, password, role });
  for (const role of [undefined, 'student'])
    expect((await login('student-fixture-pass', role)).body.user.id).toBe(student.body.user.id);
  expect((await login(password, 'coach')).body.user.id).toBe(coach.body.user.id);
  expect((await login(password)).status).toBe(401);
  expect((await login('student-fixture-pass', 'coach')).status).toBe(401);
  expect((await login(password, 'admin')).status).toBe(400);
});

it('logs an admin into the web account by phone and email password, preserving role-less login', async () => {
  const { api, db } = setup();
  const email = 'admin@example.invalid';
  const admin = await db
    .insertInto('users')
    .values({ phone, email, role: 'admin', password_hash: await bcrypt.hash(password, 4) })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db
    .insertInto('user_identities')
    .values({ user_id: admin.id, provider: 'email', provider_uid: email })
    .execute();
  for (const role of [undefined, 'coach']) {
    const result = await api.post('/auth/login').send({ phone, password, role });
    expect([result.status, result.body.user?.id, result.body.user?.role]).toEqual([
      200,
      admin.id,
      'admin',
    ]);
  }
  const byEmail = await api.post('/auth/email/login').send({ email, password, role: 'coach' });
  expect([byEmail.status, byEmail.body.user?.role]).toEqual([200, 'admin']);
  expect((await api.post('/auth/login').send({ phone, password, role: 'student' })).status).toBe(
    401,
  );
});

it('issues an admin session through coach SMS login', async () => {
  const { api, db } = setup();
  const admin = await db
    .insertInto('users')
    .values({ phone, role: 'admin', password_hash: 'disabled' })
    .returning('id')
    .executeTakeFirstOrThrow();
  expect((await api.post('/auth/coach/sms').send({ phone, purpose: 'login' })).status).toBe(204);
  const result = await api.post('/auth/coach/sms-login').send({ phone, code });
  expect([result.status, result.body.user?.id, result.body.user?.role]).toEqual([
    200,
    admin.id,
    'admin',
  ]);
});

it('keeps explicit web login on the coach when an admin shares the phone', async () => {
  const { api, db } = setup();
  const hash = await bcrypt.hash(password, 4);
  await db
    .insertInto('users')
    .values([
      { phone, role: 'admin', password_hash: hash },
      { phone, role: 'coach', password_hash: hash },
    ])
    .execute();
  const login = (role?: string) => api.post('/auth/login').send({ phone, password, role });
  expect((await login()).body.user?.role).toBe('admin');
  expect((await login('coach')).body.user?.role).toBe('coach');
  expect((await api.post('/auth/coach/sms').send({ phone, purpose: 'login' })).status).toBe(204);
  expect((await api.post('/auth/coach/sms-login').send({ phone, code })).body.user?.role).toBe(
    'coach',
  );
});

it('preserves legacy login and rejects cross-role registration with the flag off after migration', async () => {
  const { api, db } = setup(false);
  const coach = await api.post('/auth/register').send({ phone, password, role: 'coach' });
  expect(coach.status).toBe(201);
  const old = await api.post('/auth/login').send({ phone, password, role: 'ignored-before-075' });
  expect(old.status).toBe(200);
  expect(old.body).not.toHaveProperty('needsPhone');
  const email = 'legacy@example.invalid';
  await provisionCoach(db, email, await bcrypt.hash(password, 4), 'Asia/Shanghai');
  const emailLogin = await api.post('/auth/email/login').send({ email, password });
  expect(emailLogin.status).toBe(200);
  expect(emailLogin.body).not.toHaveProperty('needsPhone');
  const refreshed = await api
    .post('/auth/refresh')
    .send({ refreshToken: emailLogin.body.refreshToken });
  expect(Object.keys(refreshed.body as object).sort()).toEqual(['accessToken', 'refreshToken']);
  const profile = await api
    .get('/me')
    .set('Authorization', 'Bearer ' + String(old.body.accessToken));
  expect(profile.body.user).not.toHaveProperty('tourPending');
  const duplicate = await api
    .post('/auth/register')
    .send({ phone, password, role: 'coached_student' });
  expect([duplicate.status, duplicate.body.error]).toEqual([409, 'AUTH_PHONE_TAKEN']);
});

it('signs in by SMS and resets only coach credentials, invalidating all old refresh tokens', async () => {
  const { api, mem } = setup();
  const send = async (purpose: string) => {
    mem.public.none("update coach_signup_otps set last_sent_at='2000-01-01'");
    return api.post('/auth/coach/sms').send({ phone, purpose });
  };
  const student = await api
    .post('/auth/register')
    .send({ phone, password: password + 's', role: 'coached_student' });
  await send('register');
  const signup = await api.post('/auth/coach/register').send(form);
  expect((await send('login')).status).toBe(204);
  const sms = await api.post('/auth/coach/sms-login').send({ phone, code });
  expect([sms.status, sms.body.user?.id, sms.body.needsPhone]).toEqual([
    200,
    signup.body.user.id,
    false,
  ]);
  expect((await api.post('/auth/coach/sms-login').send({ phone, code })).status).toBe(422);
  expect((await send('reset')).status).toBe(204);
  const newPassword = password + '2';
  const reset = await api
    .post('/auth/coach/reset-password')
    .send({ phone, code, password: newPassword });
  expect(reset.status).toBe(204);
  const studentRefresh = await api
    .post('/auth/refresh')
    .send({ refreshToken: student.body.refreshToken });
  expect(studentRefresh.status).toBe(200);
  for (const refreshToken of [signup.body.refreshToken, sms.body.refreshToken])
    expect((await api.post('/auth/refresh').send({ refreshToken })).status).toBe(401);
  expect((await api.post('/auth/login').send({ phone, password, role: 'coach' })).status).toBe(401);
  expect(
    (await api.post('/auth/login').send({ phone, password: newPassword, role: 'coach' })).status,
  ).toBe(200);
  await vi.waitFor(() => {
    const rows = mem.public.many('select * from user_operation_logs');
    const attempts = rows.filter((row) => row.dest_path === '/auth/coach/sms-login');
    expect(attempts).toHaveLength(2);
    expect(attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          user_id: signup.body.user.id,
          role: 'coach',
          request_id: sms.headers['x-request-id'],
          status_code: 200,
        }),
        expect.objectContaining({ user_id: null, status_code: 422 }),
      ]),
    );
    for (const path of ['/auth/coach/register', '/auth/login', '/auth/coach/reset-password'])
      expect(rows).toContainEqual(
        expect.objectContaining({ dest_path: path, user_id: signup.body.user.id, role: 'coach' }),
      );
    expect(rows).toContainEqual(
      expect.objectContaining({ dest_path: '/auth/refresh', user_id: student.body.user.id }),
    );
  });
});

it('binds an email-only coach once and reflects needsPhone on email login and refresh', async () => {
  const { db, api } = setup();
  const email = 'coach@example.test';
  const hash = await bcrypt.hash(password, 4);
  await provisionCoach(db, email, hash, 'Asia/Shanghai');
  const emailLogin = () => api.post('/auth/email/login').send({ email, password, role: 'coach' });
  const login = await emailLogin();
  expect([login.status, login.body.needsPhone]).toEqual([200, true]);
  const refresh = () => api.post('/auth/refresh').send({ refreshToken: login.body.refreshToken });
  expect((await refresh()).body.needsPhone).toBe(true);
  const headers = { Authorization: 'Bearer ' + String(login.body.accessToken) };
  const taken = '+8613800012222';
  await db
    .insertInto('users')
    .values({ role: 'coach', phone: taken, password_hash: 'disabled' })
    .execute();
  const bind = (value: string) =>
    api
      .post('/coach/phone')
      .set('Authorization', headers.Authorization)
      .send({ phone: value, code });
  const conflict = await bind(taken);
  expect([conflict.status, conflict.body.error]).toEqual([409, 'COACH_PHONE_TAKEN']);
  expect((await api.post('/auth/coach/sms').send({ phone, purpose: 'bind' })).status).toBe(204);
  expect((await bind(phone)).status).toBe(200);
  expect(await db.selectFrom('coach_trial_ledger').select('phone_digest').execute()).toEqual([
    { phone_digest: createHmac('sha256', ledgerKey).update(phone).digest('hex') },
  ]);
  expect((await emailLogin()).body.needsPhone).toBe(false);
  expect((await refresh()).body.needsPhone).toBe(false);
  expect((await bind('+8613800013333')).status).toBe(409);
});

it('completes the new coach tour once across sessions and keeps legacy coaches out of it', async () => {
  const { api, db } = setup();
  await api.post('/auth/coach/sms').send({ phone, purpose: 'register' });
  const signup = await api.post('/auth/coach/register').send(form);
  const bearer = 'Bearer ' + String(signup.body.accessToken);
  const me = (token: string) => api.get('/me').set('Authorization', token);
  expect((await me(bearer)).body.user.tourPending).toBe(true);
  for (let i = 0; i < 2; i++)
    expect((await api.post('/coach/tour/complete').set('Authorization', bearer)).status).toBe(204);
  const login = await api.post('/auth/login').send({ phone, password, role: 'coach' });
  expect((await me('Bearer ' + String(login.body.accessToken))).body.user.tourPending).toBe(false);
  const legacy = await api
    .post('/auth/register')
    .send({ phone: '+8613800012222', password, role: 'coach' });
  expect((await me('Bearer ' + String(legacy.body.accessToken))).body.user.tourPending).toBe(false);
  await db
    .insertInto('coach_profiles')
    .values({ user_id: legacy.body.user.id, display_name: 'existing' })
    .execute();
  expect((await me('Bearer ' + String(legacy.body.accessToken))).body.user.tourPending).toBe(false);
});

it('keeps submitted values out of provider errors and HTTP logs, and retries immediately after failed delivery', async () => {
  let logs = '';
  const logger = pino(
    { level: 'info' },
    {
      write(line) {
        logs += line;
      },
    },
  );
  const sender = vi
    .fn((_phone: string) => Promise.resolve(code))
    .mockRejectedValueOnce(new Error([phone, code, password].join(' ')));
  const { api } = setup(true, sender, logger);
  const query = new URLSearchParams({ phone, code, password });
  const result = await api
    .post('/auth/coach/sms?' + query.toString())
    .send({ phone, purpose: 'register' });
  expect([result.status, result.body.error]).toEqual([502, 'SMS_SEND_FAILED']);
  const retry = await api.post('/auth/coach/sms').send({ phone, purpose: 'register' });
  expect(retry.status).toBe(200);
  for (const value of [phone, code, password]) expect(result.text + logs).not.toContain(value);
});

it('rejects missing consent, short passwords, wrong-purpose, expired and five-times-wrong OTPs', async () => {
  const { api, mem } = setup();
  const signup = (body: object) => api.post('/auth/coach/register').send(body);
  const send = (purpose: string) => api.post('/auth/coach/sms').send({ phone, purpose });
  const resetCooldown = () => {
    mem.public.none("update coach_signup_otps set last_sent_at='2000-01-01'");
  };
  await send('bind');
  expect((await signup(form)).body.error).toBe('INVALID_OTP');
  resetCooldown();
  await send('register');
  for (const body of [
    { ...form, agreed: false },
    { ...form, agreed: undefined },
    { ...form, password: 'short' },
  ])
    expect((await signup(body)).status).toBe(422);
  for (let attempt = 0; attempt < 5; attempt++)
    expect((await signup({ ...form, code: '999999' })).body.error).toBe('INVALID_OTP');
  expect((await signup(form)).body.error).toBe('INVALID_OTP');
  resetCooldown();
  await send('register');
  const row = mem.public.one('select expires_at,last_sent_at from coach_signup_otps');
  expect(row.expires_at.getTime() - row.last_sent_at.getTime()).toBe(300000);
  mem.public.none("update coach_signup_otps set expires_at='2000-01-01'");
  expect((await signup(form)).body.error).toBe('INVALID_OTP');
  expect(mem.public.many('select id from users')).toEqual([]);
});

it('rejects occupied register and bind and unknown login and reset without sending SMS', async () => {
  const { api, db, sendOtp } = setup();
  const send = (purpose: string) => api.post('/auth/coach/sms').send({ phone, purpose });
  for (const purpose of ['login', 'reset']) {
    const r = await send(purpose);
    expect([r.status, r.body.error]).toEqual([404, 'COACH_NOT_FOUND']);
  }
  await db
    .insertInto('users')
    .values({ phone, role: 'coach', password_hash: 'disabled' })
    .execute();
  for (const purpose of ['register', 'bind']) {
    const r = await send(purpose);
    expect([r.status, r.body.error]).toEqual([409, 'COACH_PHONE_TAKEN']);
  }
  expect(sendOtp).not.toHaveBeenCalled();
});

it('caps shared phone quota at ten per Shanghai day and IP requests at twenty per minute', async () => {
  const { api, mem, sendOtp } = setup();
  const send = (number: string) =>
    api.post('/auth/coach/sms').send({ phone: number, purpose: 'bind' });
  for (let i = 0; i < 10; i++) {
    if (i) mem.public.none("update coach_signup_otps set last_sent_at='2000-01-01'");
    expect((await send(phone)).status).toBe(204);
  }
  mem.public.none("update coach_signup_otps set last_sent_at='2000-01-01'");
  expect((await send(phone)).body.error).toBe('SMS_RATE_LIMITED');
  mem.public.none("update coach_signup_otps set send_day='2000-01-01'");
  expect((await send(phone)).status).toBe(204);
  for (let i = 0; i < 8; i++) expect((await send('+861380000000' + String(i))).status).toBe(204);
  const blocked = await send('+8613800000099');
  expect([blocked.status, blocked.body.error]).toEqual([429, 'SMS_RATE_LIMITED']);
  expect(sendOtp).toHaveBeenCalledTimes(19);
});

it('retains the trial ledger after coach deletion and re-registers the same number as expired alongside its existing student', async () => {
  const { api, db, mem } = setup();
  const student = await api
    .post('/auth/register')
    .send({ phone, role: 'self_train_student', password: password + 's' });
  const send = () => api.post('/auth/coach/sms').send({ phone, purpose: 'register' });
  expect((await send()).body.trialAvailable).toBe(true);
  const first = await api.post('/auth/coach/register').send(form);
  expect(first.status).toBe(201);
  const ledger = mem.public.one('select * from coach_trial_ledger');
  expect(ledger.phone_digest).toBe(createHmac('sha256', ledgerKey).update(phone).digest('hex'));
  await db
    .deleteFrom('users')
    .where('id', '=', first.body.user.id as string)
    .execute();
  mem.public.none("update coach_signup_otps set last_sent_at='2000-01-01'");
  expect((await send()).body.trialAvailable).toBe(false);
  const second = await api.post('/auth/coach/register').send(form);
  expect(second.status).toBe(201);
  expect(second.body.user.id).not.toBe(first.body.user.id);
  const state = await api
    .get('/coach/entitlement')
    .set('Authorization', 'Bearer ' + String(second.body.accessToken));
  expect(state.body.status).toBe('expired');
  expect(
    await db
      .selectFrom('coach_entitlements')
      .select(['trial_started_on', 'trial_until'])
      .where('coach_user_id', '=', second.body.user.id as string)
      .executeTakeFirst(),
  ).toEqual({ trial_started_on: null, trial_until: null });
  expect(mem.public.many('select * from coach_trial_ledger')).toEqual([ledger]);
  expect(mem.public.many('select kind from coach_entitlement_events')).toEqual([]);
  const login = await api.post('/auth/login').send({ phone, password: password + 's' });
  expect(login.body.user.id).toBe(student.body.user.id);
});

it('serves documented signup SPA entry URLs for browser navigation with signup enabled', async () => {
  const { api } = setup();
  const entry = readFileSync('web/index.html', 'utf8');
  for (const path of ['/coach', '/coach/register', '/coach/login', '/coach/reset']) {
    const response = await api.get(path).set('Accept', 'text/html');
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/html');
    expect(response.text).toBe(entry);
  }
  const welcome = await api.get('/coach/welcome?x=1').set('Accept', 'application/json');
  expect(welcome.status).toBe(301);
  expect(welcome.headers.location).toBe('/coach?x=1');
  expect((await api.get('/coach/students').set('Accept', 'text/html')).status).toBe(401);
});

it.each([
  ['get', '/', 'application/json', '/coach'],
  ['get', '/?a=1&b=2', 'text/html', '/coach?a=1&b=2'],
  ['head', '/?k=%2f&k=+?raw', 'application/json', '/coach?k=%2f&k=+?raw'],
  ['get', '/coach/welcome?x=1', 'text/html', '/coach?x=1'],
  ['head', '/coach/welcome', 'application/json', '/coach'],
] as const)(
  'redirects %s %s with Accept %s before signup or auth',
  async (method, path, accept, location) => {
    const { api } = setup(false);
    const response = await api[method](path).set('Accept', accept);
    expect(response.status).toBe(301);
    expect(response.headers.location).toBe(location);
  },
);

it('preserves other methods, coach page spellings and the health check', async () => {
  const { api } = setup();
  expect((await api.post('/')).status).toBe(404);
  expect((await api.post('/coach/welcome')).status).toBe(401);
  for (const path of ['/coach/welcome/', '/Coach/Welcome']) {
    expect((await api.get(path).set('Accept', 'text/html')).status).toBe(200);
  }
  const health = await api.get('/health');
  expect(health.status).toBe(200);
  expect(health.body).toEqual({ status: 'ok' });
});

it('counts a successful delivery on its Shanghai day when the provider crosses midnight', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2028-01-30T15:59:59Z'));
  const sender = vi.fn((_phone: string) => {
    vi.setSystemTime(new Date('2028-01-30T16:00:01Z'));
    return Promise.resolve(code);
  });
  const { api, db } = setup(true, sender);
  expect((await api.post('/auth/coach/sms').send({ phone, purpose: 'bind' })).status).toBe(204);
  const row = await db
    .selectFrom('coach_signup_otps')
    .select(['send_day', 'daily_count'])
    .executeTakeFirstOrThrow();
  expect(new Date(String(row.send_day)).toISOString().slice(0, 10)).toBe('2028-01-31');
  expect(row.daily_count).toBe(1);
});

it('rolls back the account, invite, trial, ledger and OTP together if session creation fails', async () => {
  const { mem, api } = setup();
  expect((await api.post('/auth/coach/sms').send({ phone, purpose: 'register' })).status).toBe(200);
  mem.public.none(
    'alter table sessions add constraint refuse_session check (revoked_at is not null)',
  );
  // pg-mem has no transactional SQL commands. Supply its public snapshot at
  // the driver boundary so a missing BEGIN, ROLLBACK or an early COMMIT fails.
  let snapshot: ReturnType<typeof mem.backup> | undefined;
  const trace: string[] = [];
  mem.public.interceptQueries((query) => {
    const command = query.trim().toLowerCase().replace(/;$/, '');
    if (command === 'begin') {
      snapshot = mem.backup();
      trace.push(command);
    }
    if (command === 'rollback') {
      snapshot?.restore();
      snapshot = undefined;
      trace.push(command);
    }
    if (command === 'commit') {
      snapshot = undefined;
      trace.push(command);
    }
    return null;
  });
  const failed = await api.post('/auth/coach/register').send(form);
  expect(failed.status).toBe(500);
  expect(trace).toEqual(['begin', 'rollback']);
  for (const table of [
    'users',
    'coach_profiles',
    'invite_codes',
    'coach_entitlements',
    'coach_entitlement_events',
    'coach_trial_ledger',
    'sessions',
  ])
    expect(mem.public.many('select * from ' + table)).toEqual([]);
  mem.public.none('alter table sessions drop constraint refuse_session');
  expect((await api.post('/auth/coach/register').send(form)).status).toBe(201);
});

it('approves a pending legacy application after closing intake and starts its account trial', async () => {
  const { mem, db, config } = setup(false);
  runMigration(mem, 'db/migrations/0065-email-channel.sql');
  runMigration(mem, 'db/migrations/0075-coach-applications.sql');
  const logger = pino({ level: 'silent' });
  const client = (enabled: boolean) => {
    const app = createApp({
      db,
      logger,
      config: {
        ...config,
        COACH_SELF_SIGNUP_ENABLED: enabled,
        COACH_ONBOARDING_ENABLED: true,
        COACH_ONBOARDING_URL: 'https://example.invalid',
        RESEND_API_KEY: randomUUID(),
        EMAIL_FROM: 'test@example.invalid',
      },
    });
    return canListen ? supertest(app) : request(app);
  };
  const mail = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 202 }));
  try {
    const admin = await db
      .insertInto('users')
      .values({ role: 'admin', password_hash: 'disabled' })
      .returning('id')
      .executeTakeFirstOrThrow();
    const token = signTokenPair(config, admin.id, 'admin', randomUUID()).accessToken;
    const body = {
      name: 'Old Applicant',
      email: 'apply@example.invalid',
      student_count: 2,
      device: 'iphone',
    };
    const submitted = await client(false).post('/coach-applications').send(body);
    expect(submitted.status).toBe(201);
    const api = client(true);
    expect((await api.post('/coach-applications').send(body)).status).toBe(410);
    const approval = await api
      .post('/admin/coach-applications/' + String(submitted.body.id) + '/approve')
      .set('Authorization', 'Bearer ' + token);
    expect(approval.status).toBe(200);
    expect(
      await db
        .selectFrom('coach_entitlement_events')
        .select('kind')
        .where('coach_user_id', '=', String(approval.body.user_id))
        .execute(),
    ).toEqual([{ kind: 'trial_started' }]);
    expect(await db.selectFrom('coach_trial_ledger').selectAll().execute()).toEqual([]);
  } finally {
    mail.mockRestore();
  }
});

it.each([false, true])(
  'handles malformed credential JSON without logging its raw body, enabled=%s',
  async (enabled) => {
    let logs = '';
    const logger = pino(
      { level: 'info' },
      {
        write(line) {
          logs += line;
        },
      },
    );
    const { api } = setup(enabled, undefined, logger);
    const result = await api
      .post('/auth/coach/register')
      .set('Content-Type', 'application/json')
      .send(password);
    expect(result.status).toBe(enabled ? 400 : 404);
    expect(result.text + logs).not.toContain(password);
  },
);

it('logs a migrated coach into the existing profile with its student and published plan intact', async () => {
  const coachId = '10000000-0000-4000-8000-000000000001';
  const studentId = '10000000-0000-4000-8000-000000000003';
  const hash = await bcrypt.hash(password, 4);
  const { api, db } = setup(true, undefined, undefined, (mem) => {
    mem.public
      .none(`insert into users(id,phone,password_hash,role) values ('${coachId}','${phone}','${hash}','coach'), ('${studentId}',null,'disabled','coached_student');
      insert into coach_profiles(user_id,display_name) values ('${coachId}','Legacy Coach');
      insert into bind_requests(coach_id,student_id,status,expired_at) values ('${coachId}','${studentId}','accepted',now())`);
    createPlanSchema(mem);
  });
  const login = await api.post('/auth/login').send({ phone, password });
  expect([login.body.user.id, login.body.needsPhone]).toEqual([coachId, false]);
  const profile = await api
    .get('/me')
    .set('Authorization', 'Bearer ' + String(login.body.accessToken));
  expect(profile.body.user).toMatchObject({ id: coachId, phone, tourPending: false });
  expect(
    await db
      .selectFrom('plans')
      .select(['name', 'trainee_id', 'status'])
      .where('coach_id', '=', coachId)
      .execute(),
  ).toEqual([{ name: 'Published Block', trainee_id: studentId, status: 'published' }]);
  expect(
    await db
      .selectFrom('bind_requests')
      .select('student_id')
      .where('coach_id', '=', coachId)
      .where('status', '=', 'accepted')
      .execute(),
  ).toEqual([{ student_id: studentId }]);
});

it('blocks a coach nickname before consuming the registration OTP', async () => {
  const { api, db } = setup();
  await db.insertInto('coach_review_words').values({ word: 'bad' }).execute();
  await api.post('/auth/coach/sms').send({ phone, purpose: 'register' });
  const res = await api.post('/auth/coach/register').send({ ...form, displayName: 'Ｂad name' });
  expect([res.status, res.body.error]).toEqual([422, 'CONTENT_BLOCKED']);
  expect(await db.selectFrom('content_filter_events').selectAll().execute()).toEqual([
    expect.objectContaining({
      location: 'nickname',
      user_id: null,
      request_id: res.headers['x-request-id'],
    }),
  ]);
  expect((await api.post('/auth/coach/register').send(form)).status).toBe(201);
});
