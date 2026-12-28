import { feedback } from '../specs/100-self-train/contract-samples.json';
import pino from 'pino';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { createDb } from '../src/db/kysely';
import { createContactInboxDb, runMigration } from './helpers/migrations';
import { auth, config as testConfig, ids, signToken } from './helpers/studentActions';
import { supertestApp } from './helpers/supertest';

const path = '/student/feedback';
const fields = {
  category: 'usage',
  message: '  测试留言  ',
  appVersion: '1.0',
  build: '46',
  platform: 'ios',
};
function setup(env: NodeJS.ProcessEnv = {}) {
  const mem = createContactInboxDb();
  mem.public.none('ALTER TABLE users ADD COLUMN suspended_at timestamptz');
  runMigration(mem, 'db/migrations/0098-app-feedback.sql');
  runMigration(mem, 'db/migrations/0003.5-init-profile-tables.sql');
  runMigration(mem, 'db/migrations/0003.6-init-bind-requests.sql');
  runMigration(mem, 'db/migrations/0064-global-identity.sql');
  const { Pool } = mem.adapters.createPg();
  const db = createDb(new Pool());
  onTestFinished(() => db.destroy());
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: testConfig.DATABASE_URL,
    JWT_ACCESS_SECRET: testConfig.JWT_ACCESS_SECRET,
    JWT_REFRESH_SECRET: testConfig.JWT_REFRESH_SECRET,
    EMAIL_FROM: 'sender@example.test',
    RESEND_API_KEY: 'test-key',
    ...env,
  });
  const logs: string[] = [];
  const logger = pino({ level: 'info' }, { write: (line) => logs.push(line) });
  const api = supertestApp(createApp({ config, db, logger }));
  const mail = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', mail);
  const submit = (token = signToken(ids.trainee, 'coached_student')) =>
    api.post(path).set(auth(token));
  return { api, submit, db, logs, mail };
}

afterEach(() => vi.unstubAllGlobals());

it('requires a logged-in student before reading feedback', async () => {
  const { api, submit } = setup();
  await api.post(path).field(fields).expect(401);
  await submit(signToken(ids.coach, 'coach')).field(fields).expect(403);
});

it('stores an unbound student’s feedback without mail when the recipient is empty', async () => {
  const { submit, db, mail, logs } = setup({ FEEDBACK_NOTIFY_EMAIL: '' });
  await submit().field(fields).expect(201, { ok: true });
  expect(await db.selectFrom('contact_requests').selectAll().execute()).toMatchObject([
    {
      kind: 'app_feedback',
      user_id: ids.trainee,
      message: '测试留言',
      category: 'usage',
      app_version: '1.0',
      build: '46',
      platform: 'ios',
      screenshot_count: 0,
    },
  ]);
  expect(mail).not.toHaveBeenCalled();
  expect(logs.join('')).toContain('app_feedback_notification_unconfigured');
});

it.each([
  { message: '   ' },
  { message: '字'.repeat(501) },
  { category: 'other' },
  { appVersion: '  ' },
  { build: '' },
  { platform: 'web' },
])('rejects invalid fields with 422 (%#)', async (invalid) => {
  const { submit, db } = setup();
  await submit()
    .field({ ...fields, ...invalid })
    .expect(422, { error: 'VALIDATION_FAILED' });
  expect(await db.selectFrom('contact_requests').select('id').execute()).toHaveLength(0);
});

it('rejects missing, repeated, malformed and non-multipart fields without logging the body', async () => {
  const { submit, logs } = setup();
  const invalid = { error: 'VALIDATION_FAILED' };
  await submit().field('message', 'hi').expect(422, invalid);
  await submit().field(fields).field('message', 'again').expect(422, invalid);
  await submit().type('multipart/form-data; boundary=test').send('broken').expect(422, invalid);
  await submit()
    .type('application/json')
    .send('{"message":"private@example.test"')
    .expect(422, invalid);
  expect(logs.join('')).not.toContain('private@example.test');
});

it('accepts three JPEG/PNG files up to exactly 2 MiB each and stores only their count', async () => {
  const { submit, db } = setup();
  const bytes = Buffer.alloc(2 * 1024 * 1024, 42);
  const form = submit().field({ ...fields, message: ' ' + '图'.repeat(500) + ' ' });
  for (const name of ['a.jpg', 'b.png', 'c.jpg']) form.attach('screenshots', bytes, name);
  await form.expect(201, { ok: true });
  expect(await db.selectFrom('contact_requests').select('screenshot_count').execute()).toEqual([
    { screenshot_count: 3 },
  ]);
});

it('returns 413 for a single oversized screenshot or an oversized multipart body', async () => {
  const { submit, db } = setup();
  for (const size of [2 * 1024 * 1024 + 1, 8 * 1024 * 1024]) {
    await submit()
      .field(fields)
      .attach('screenshots', Buffer.alloc(size), 'a.jpg')
      .expect(413, { error: 'PAYLOAD_TOO_LARGE' });
  }
  expect(await db.selectFrom('contact_requests').select('id').execute()).toHaveLength(0);
});

it('returns 422 for four screenshots, wrong types or a text screenshot', async () => {
  const { submit } = setup();
  const form = submit().field(fields);
  for (let n = 0; n < 4; n++) form.attach('screenshots', Buffer.from('test'), 'a.png');
  const invalid = { error: 'VALIDATION_FAILED' };
  await form.expect(422, invalid);
  await submit()
    .field(fields)
    .attach('screenshots', Buffer.from('test'), 'a.txt')
    .expect(422, invalid);
  await submit().field(fields).field('screenshots', 'text').expect(422, invalid);
});

it('gives each student five submissions per hour across app instances', async () => {
  const { submit, db, api } = setup();
  const now = Date.now();
  const first = submit();
  await first.field(fields).expect(201);
  // A row stored over an hour ago has left the window.
  await db
    .updateTable('contact_requests')
    .set({ created_at: new Date(now - 3600001) })
    .execute();
  for (let i = 0; i < 5; i++) await submit().field(fields).expect(201);
  const secondInstance = supertestApp(
    createApp({ db, config: testConfig, logger: pino({ level: 'silent' }) }),
  );
  await secondInstance
    .post(path)
    .set(auth(signToken(ids.trainee, 'coached_student')))
    .field(fields)
    .expect(429);
  await db
    .insertInto('users')
    .values({
      id: ids.otherStudent,
      phone: '123',
      password_hash: 'hash',
      role: 'self_train_student',
    })
    .execute();
  await api
    .post(path)
    .set(auth(signToken(ids.otherStudent, 'self_train_student')))
    .field(fields)
    .expect(201);
  expect(await db.selectFrom('contact_requests').select('id').execute()).toHaveLength(7);
});

it('notifies support with the authenticated student, current coach and original attachments', async () => {
  const { submit, db, mail, logs } = setup({ FEEDBACK_NOTIFY_EMAIL: 'support@example.test' });
  const email = 'student@example.test';
  await db.updateTable('users').set({ email }).where('id', '=', ids.trainee).execute();
  await db
    .insertInto('student_profiles')
    .values({ user_id: ids.trainee, display_name: '昵称' })
    .execute();
  await db
    .insertInto('coach_profiles')
    .values({ user_id: ids.coach, display_name: '教练甲' })
    .execute();
  await db
    .insertInto('bind_requests')
    .values({
      student_id: ids.trainee,
      coach_id: ids.coach,
      status: 'accepted',
      expired_at: new Date(),
    })
    .execute();
  await submit()
    .field(fields)
    .attach('screenshots', Buffer.from('original-bytes'), 'input.jpg')
    .expect(201);
  expect(mail).toHaveBeenCalledOnce();
  const payload = JSON.parse(mail.mock.calls[0]?.[1]?.body as string) as { text: string };
  expect(payload).toMatchObject({
    to: ['support@example.test'],
    reply_to: email,
    subject: '[App 反馈][使用问题] ' + email,
    attachments: [{ content: 'b3JpZ2luYWwtYnl0ZXM=' }],
  });
  for (const value of ['昵称', '已绑定', '教练甲', '测试留言', ids.trainee])
    expect(payload.text).toContain(value);
  for (const value of ['测试留言', email, 'original-bytes', 'b3JpZ2luYWwtYnl0ZXM='])
    expect(logs.join('')).not.toContain(value);
});

it('preserves the stored feedback on mail failure and logs no submission content', async () => {
  const { submit, db, mail, logs } = setup({ FEEDBACK_NOTIFY_EMAIL: 'support@example.test' });
  mail.mockRejectedValueOnce(new Error('测试留言 student@example.test'));
  await submit().field(fields).expect(201, { ok: true });
  expect(await db.selectFrom('contact_requests').select('id').execute()).toHaveLength(1);
  expect(logs.join('')).toContain('app_feedback_notification_failed');
  expect(logs.join('')).not.toContain('测试留言');
  expect(logs.join('')).not.toContain('student@example.test');
});

it('accepts website contacts after the feedback migration', async () => {
  const { api, db } = setup({ FEEDBACK_NOTIFY_EMAIL: 'support@example.test' });
  await api
    .post('/public/contact-requests')
    .send({ name: ' 官网 ', reach: ' 微信 ' })
    .expect(201, { ok: true });
  expect(await db.selectFrom('contact_requests').selectAll().execute()).toMatchObject([
    {
      kind: 'site_contact',
      name: '官网',
      reach: '微信',
      user_id: null,
      screenshot_count: null,
    },
  ]);
});

it('requires a valid nonempty feedback inbox address at startup', () => {
  expect(() =>
    loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: testConfig.DATABASE_URL,
      JWT_ACCESS_SECRET: testConfig.JWT_ACCESS_SECRET,
      JWT_REFRESH_SECRET: testConfig.JWT_REFRESH_SECRET,
      FEEDBACK_NOTIFY_EMAIL: 'invalid',
    }),
  ).toThrow();
});

it('replies to the identity email for a student using provider login', async () => {
  const { submit, db, mail } = setup({ FEEDBACK_NOTIFY_EMAIL: 'support@example.test' });
  await db
    .insertInto('user_identities')
    .values({
      user_id: ids.trainee,
      provider: 'apple',
      provider_uid: 'apple-test',
      email_at_provider: 'relay@example.test',
    })
    .execute();
  await submit().field(fields).expect(201);
  expect(JSON.parse(mail.mock.calls[0]?.[1]?.body as string)).toMatchObject({
    reply_to: 'relay@example.test',
    subject: '[App 反馈][使用问题] relay@example.test',
  });
});

it('accepts catalog feedback and keeps all four mail subjects on the existing form', async () => {
  const { api, submit, mail } = setup({ FEEDBACK_NOTIFY_EMAIL: 'support@example.test' });
  await api
    .post('/feedback')
    .set(auth(signToken(ids.trainee, 'coached_student')))
    .field(feedback.request)
    .expect(404);
  expect(feedback.path).toBe('/student/feedback');
  await api
    .post(feedback.path)
    .set(auth(signToken(ids.trainee, 'coached_student')))
    .field(feedback.request)
    .expect(feedback.status, feedback.response);
  for (const category of ['catalog', 'usage', 'suggestion', 'complaint']) {
    await submit()
      .field({ ...fields, category })
      .expect(201);
  }
  expect(
    mail.mock.calls.map(
      ([, init]) => (JSON.parse(init?.body as string) as { subject: string }).subject,
    ),
  ).toEqual(
    ['动作库', '动作库', '使用问题', '建议', '投诉'].map(
      (label) => '[App 反馈][' + label + '] ' + ids.trainee,
    ),
  );
  await submit().field(feedback.request).expect(429);
});
