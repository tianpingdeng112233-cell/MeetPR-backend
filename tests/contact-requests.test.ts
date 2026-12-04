import { randomUUID } from 'node:crypto';
import { Agent, createServer } from 'node:http';
import { duplexPair } from 'node:stream';
import pino from 'pino';
import supertest from 'supertest';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { createApp } from '../src/app';
import { loadConfig } from '../src/config';
import { createDb } from '../src/db/kysely';
import { createBaseUsers, makeMigrationDb, runMigration } from './helpers/migrations';

const migration = 'db/migrations/0094-contact-requests.sql';

it('adds an empty contact inbox while preserving existing users', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  const existing = mem.public.many('SELECT * FROM users ORDER BY id');
  runMigration(mem, migration);
  expect(mem.public.many('SELECT * FROM users ORDER BY id')).toEqual(existing);
  expect(mem.public.many('SELECT * FROM contact_requests')).toEqual([]);
  const row = mem.public.one(
    "INSERT INTO contact_requests (kind, name, reach) VALUES ('vip_capacity', '测试', 'wx') RETURNING *",
  );
  expect(row).toMatchObject({
    id: expect.any(String),
    created_at: expect.any(Date),
    handled_at: null,
    message: null,
    coach_user_id: null,
    wechat: null,
    requested_students: null,
  });
});

const path = '/public/contact-requests';
const form = { name: '示例称呼', reach: 'wx-example', message: '示例留言' };

function setup(env: NodeJS.ProcessEnv = {}) {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  runMigration(mem, migration);
  const { Pool } = mem.adapters.createPg();
  const db = createDb(new Pool());
  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://localhost/test',
    JWT_ACCESS_SECRET: randomUUID(),
    JWT_REFRESH_SECRET: randomUUID(),
    EMAIL_FROM: 'sender@example.test',
    RESEND_API_KEY: randomUUID(),
    TRUST_PROXY: '1',
    ...env,
  });
  const logs: string[] = [];
  const logger = pino({ level: 'info' }, { write: (line) => logs.push(line) });
  const server = createServer(createApp({ config, db, logger }));
  // Exercise Supertest and Node's HTTP parser without binding a listening port.
  const agent = new Agent();
  agent.createConnection = () => {
    const [client, peer] = duplexPair();
    Object.assign(client, { setNoDelay: () => client });
    Object.assign(peer, { remoteAddress: '127.0.0.1' });
    server.emit('connection', peer);
    return client;
  };
  const api = supertest.agent('http://localhost').use((req: supertest.Test) => {
    req.agent(agent);
  });
  onTestFinished(async () => {
    agent.destroy();
    await db.destroy();
  });
  const mail = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 202 }));
  vi.stubGlobal('fetch', mail);
  return { api, db, mail, logs };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('stores one anonymous site contact without a configured recipient', async () => {
  const { api, db, mail } = setup();
  await api
    .post(path)
    .send({ name: ' 示例称呼 ', reach: ' wx-example ', message: '  ' })
    .expect(201, { ok: true });
  expect(await db.selectFrom('contact_requests').selectAll().execute()).toMatchObject([
    { kind: 'site_contact', name: form.name, reach: form.reach, message: null },
  ]);
  expect(mail).not.toHaveBeenCalled();
});

it.each([
  {},
  { name: ' ', reach: 'wx' },
  { name: 'A', reach: '\t' },
  { ...form, name: '名'.repeat(31) },
  { ...form, reach: 'x'.repeat(61) },
  { ...form, message: '字'.repeat(501) },
  { ...form, message: 1 },
])('rejects invalid contact fields with 422 (%#)', async (body) => {
  const { api, db, mail } = setup();
  await api
    .post(path)
    .send(body)
    .expect(422)
    .expect(({ body }) => {
      expect(body.error).toBe('VALIDATION_FAILED');
    });
  expect(await db.selectFrom('contact_requests').selectAll().execute()).toHaveLength(0);
  expect(mail).not.toHaveBeenCalled();
});

it('accepts all three trimmed length limits', async () => {
  const { api } = setup();
  await api
    .post(path)
    .send({ name: '名'.repeat(30), reach: 'x'.repeat(60), message: ' ' + '字'.repeat(500) + ' ' })
    .expect(201);
});

it('limits one IP to five submissions per hour and gives another IP its own quota', async () => {
  const { api, db } = setup();
  const submit = (ip: string) =>
    api.post(path).set('X-Forwarded-For', ip).send({ name: form.name, reach: form.reach });
  for (let i = 0; i < 5; i++) await submit('192.0.2.1').expect(201);
  const rejected = await submit('192.0.2.1').expect(429).expect('RateLimit-Policy', '5;w=3600');
  expect(Number(rejected.headers['retry-after'])).toBeGreaterThan(0);
  expect(Number(rejected.headers['retry-after'])).toBeLessThanOrEqual(3600);
  await submit('192.0.2.2').expect(201);
  expect(await db.selectFrom('contact_requests').selectAll().execute()).toHaveLength(6);
});

const preflight = {
  'Access-Control-Request-Method': 'POST',
  'Access-Control-Request-Headers': 'content-type',
};

it.each(['https://meetpr.cn', 'https://www.meetpr.cn'])(
  'allows JSON preflight and POST from %s only on the contact route',
  async (origin) => {
    const { api } = setup({ CORS_ORIGIN: 'https://app.example.test' });
    await api
      .options(path)
      .set(preflight)
      .set('Origin', origin)
      .expect(204)
      .expect('Access-Control-Allow-Origin', origin)
      .expect('Access-Control-Allow-Methods', 'POST')
      .expect('Access-Control-Allow-Headers', /^content-type$/i);
    await api
      .post(path)
      .set('Origin', origin)
      .send(form)
      .expect(201)
      .expect('Access-Control-Allow-Origin', origin);
    const other = await api.options('/health').set(preflight).set('Origin', origin);
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  },
);

it('omits CORS headers for other origins even with wildcard global CORS', async () => {
  const { api } = setup();
  const origin = 'https://meetpr.cn.example.test';
  const options = await api.options(path).set(preflight).set('Origin', origin);
  const post = await api.post(path).set('Origin', origin).send(form);
  for (const response of [options, post]) {
    expect(Object.keys(response.headers).filter((h) => h.startsWith('access-control-'))).toEqual(
      [],
    );
  }
  await api
    .options(path + '/other')
    .set(preflight)
    .set('Origin', origin)
    .expect('Access-Control-Allow-Origin', origin);
});

it('notifies the configured recipient with the stored contact and timestamp', async () => {
  const { api, db, mail } = setup({ CONTACT_NOTIFY_EMAIL: 'inbox@example.test' });
  await api
    .post(path)
    .send({ ...form, message: ' ' + form.message + ' ' })
    .expect(201, { ok: true });
  const row = await db.selectFrom('contact_requests').selectAll().executeTakeFirstOrThrow();
  expect(mail).toHaveBeenCalledOnce();
  const body = mail.mock.calls[0]?.[1]?.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON mail payload');
  const payload = JSON.parse(body) as { to: string[]; text: string };
  expect(payload.to).toEqual(['inbox@example.test']);
  for (const field of [form.name, form.reach, form.message, row.created_at.toISOString()])
    expect(payload.text).toContain(field);
});

it.each(['provider failure', 'missing sender'])(
  'keeps the submission and logs a content-free notification failure on %s',
  async (reason) => {
    const { api, db, mail, logs } = setup({
      CONTACT_NOTIFY_EMAIL: 'inbox@example.test',
      ...(reason === 'missing sender' ? { EMAIL_FROM: undefined } : {}),
    });
    mail.mockRejectedValueOnce(new Error(form.message));
    await api.post(path).send(form).expect(201, { ok: true });
    expect(await db.selectFrom('contact_requests').selectAll().execute()).toHaveLength(1);
    expect(logs.join('')).toContain('contact_notification_failed');
    for (const field of Object.values(form)) expect(logs.join('')).not.toContain(field);
  },
);

it('rejects malformed JSON without logging the submitted text', async () => {
  const { api, logs, mail } = setup();
  const response = await api.post(path).type('json').send(JSON.stringify(form).slice(0, -1));
  for (const field of Object.values(form)) expect(logs.join('')).not.toContain(field);
  expect(response.status).toBe(422);
  expect(response.body.error).toBe('VALIDATION_FAILED');
  expect(mail).not.toHaveBeenCalled();
});

it('keeps failed inserts out of logs and sends no notification', async () => {
  const { api, db, mail, logs } = setup({ CONTACT_NOTIFY_EMAIL: 'inbox@example.test' });
  // pg-mem includes the failed INSERT and its values in the database error.
  await db.schema.dropTable('contact_requests').execute();
  await api.post(path).send(form).expect(500);
  expect(mail).not.toHaveBeenCalled();
  for (const field of Object.values(form)) expect(logs.join('')).not.toContain(field);
});

it('starts the contact quota only after the HTTPS gate', async () => {
  const { api } = setup({ FORCE_HTTPS: 'true' });
  for (let i = 0; i < 5; i++) await api.post(path).send(form).expect(426);
  await api
    .post(path)
    .set('X-Forwarded-Proto', 'https')
    .send(form)
    .expect(201)
    .expect('RateLimit-Policy', '5;w=3600');
});

it('retains the global policy for GET on the same path', async () => {
  const { api } = setup({ CORS_ORIGIN: 'https://app.example.test' });
  const res = await api.get(path).set('Origin', 'https://meetpr.cn');
  expect(res.headers['access-control-allow-origin']).toBeUndefined();
});

it('treats an empty contact inbox setting as unconfigured', async () => {
  const { api, mail } = setup({ CONTACT_NOTIFY_EMAIL: '  ' });
  await api.post(path).send(form).expect(201);
  expect(mail).not.toHaveBeenCalled();
});
