import { createServer } from 'node:http';
import { duplexPair } from 'node:stream';
import { randomUUID } from 'node:crypto';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { request } from './helpers/inMemoryRequest';
import { auth, ids, makeContext, signToken } from './helpers/studentActions';
import { makeFakeOss, validInitiateBody } from './helpers/uploads';

async function setup() {
  const ctx = await makeContext(undefined, {
    oss: makeFakeOss().service,
    config: { TRUST_PROXY: 1 },
  });
  const api = request(ctx.app);
  await ctx.db.deleteFrom('bind_requests').where('coach_id', '=', ids.otherCoach).execute();
  const adminId = randomUUID();
  await ctx.db
    .insertInto('users')
    .values({ id: adminId, role: 'admin', password_hash: 'disabled' })
    .execute();
  const coach = auth(ctx.coachToken);
  const student = auth(ctx.traineeToken);
  const admin = auth(signToken(adminId, 'admin'));
  const conversation = await api
    .post('/conversations')
    .set(coach)
    .send({ other_user_id: ids.trainee });
  expect(conversation.status).toBe(201);
  const path = '/conversations/' + String(conversation.body.conversation.id);
  const send = (body: string) =>
    api
      .post(path + '/messages')
      .set(coach)
      .send({ kind: 'text', body, client_id: randomUUID() });
  const report = (messageId: string) =>
    api
      .post(path + '/reports')
      .set(student)
      .send({ reason: 'other', items: [{ kind: 'message', id: messageId }] });
  return { db: ctx.db, api, adminId, coach, student, admin, path, send, report };
}

it('records each authenticated write once with a stable route, client port and no query or payload', async () => {
  const { db, api, adminId, student, admin, path, send, report } = await setup();
  const message = await send('private text');
  expect(message.status).toBe(201);
  const upload = await api
    .post('/uploads/initiate?ignored=private')
    .set(student)
    .set({ 'X-Forwarded-Client-Port': '65536', 'X-Client-Port': '45321', 'RemoteIp-Port': '1234' })
    .send(validInitiateBody);
  expect(upload.status).toBe(201);
  const submitted = await report(message.body.message.id);
  expect(submitted.status).toBe(201);
  const suspended = await api.post('/admin/users/' + ids.coach + '/suspend').set(admin);
  expect(suspended.status).toBe(200);
  await vi.waitFor(async () => {
    const rows = await db.selectFrom('user_operation_logs').selectAll().execute();
    expect(rows).toHaveLength(5);
    for (const [response, expected] of [
      [
        message,
        {
          user_id: ids.coach,
          role: 'coach',
          op_type: 'POST /conversations/:id/messages',
          dest_path: path + '/messages',
        },
      ],
      [
        upload,
        {
          user_id: ids.trainee,
          role: 'coached_student',
          op_type: 'POST /uploads/initiate',
          dest_path: '/uploads/initiate',
          src_port: 45321,
          src_port_source: 'header',
        },
      ],
      [
        submitted,
        {
          user_id: ids.trainee,
          role: 'coached_student',
          op_type: 'POST /conversations/:id/reports',
          dest_path: path + '/reports',
        },
      ],
      [
        suspended,
        {
          user_id: adminId,
          role: 'admin',
          op_type: 'POST /admin/users/:id/suspend',
          dest_path: '/admin/users/' + ids.coach + '/suspend',
        },
      ],
    ] as const) {
      expect(rows.filter((row) => row.request_id === response.headers['x-request-id'])).toEqual([
        expect.objectContaining({ http_method: 'POST', status_code: response.status, ...expected }),
      ]);
    }
    expect(JSON.stringify(rows)).not.toMatch(/private|Bearer|squat-day1/);
  });
});

it('does not fail the request or expose DB errors when the audit insert fails', async () => {
  const logger = pino({ level: 'silent' });
  const errors = vi.spyOn(logger, 'error');
  const ctx = await makeContext(logger, {
    afterQuery: (query) => {
      if (query.startsWith('insert into "user_operation_logs"'))
        return Promise.reject(new Error('private diagnostic'));
      return Promise.resolve();
    },
  });
  const result = await request(ctx.app)
    .patch('/me/timezone')
    .set(auth(ctx.traineeToken))
    .send({ timezone: 'Europe/London' });
  expect(result.status).toBe(204);
  await vi.waitFor(() => {
    expect(errors.mock.calls).toEqual([
      [{ reqId: result.headers['x-request-id'] }, 'user_operation_log_failed'],
    ]);
  });
});

it('stores a matched entry ID, never the blocked chat text or the word', async () => {
  const { db, send } = await setup();
  const entry = await db
    .insertInto('coach_review_words')
    .values({ word: 'blocked' })
    .returning('id')
    .executeTakeFirstOrThrow();
  const result = await send('confidential blＯcked chat');
  expect(result.status).toBe(422);
  expect(result.body).toEqual({ error: 'CONTENT_BLOCKED' });
  const events = await db.selectFrom('content_filter_events').selectAll().execute();
  expect(events).toEqual([
    expect.objectContaining({
      user_id: ids.coach,
      location: 'chat',
      event_type: 'hit',
      word_id: entry.id,
      request_id: result.headers['x-request-id'],
      occurred_at: expect.any(Date),
    }),
  ]);
  expect(JSON.stringify(events)).not.toMatch(/confidential|blocked/i);
});

it('appends suspend, restore and report decisions once, preserving actor, target and optional reason', async () => {
  const { api, db, admin, adminId, send, report } = await setup();
  const message = await send('evidence');
  const submitted = await report(message.body.message.id);
  const user = '/admin/users/' + ids.coach;
  const suspend = () =>
    api
      .post(user + '/suspend')
      .set(admin)
      .send({ reason: 'case 1' });
  expect((await suspend()).status).toBe(200);
  expect((await suspend()).status).toBe(200);
  expect((await api.post(user + '/restore').set(admin)).status).toBe(200);
  const decide = () =>
    api
      .post('/admin/reports/' + String(submitted.body.id) + '/decision')
      .set(admin)
      .send({ action: 'delete', reason: 'case 2' });
  expect((await decide()).status).toBe(200);
  expect((await decide()).status).toBe(409);
  const rows = await db.selectFrom('account_action_history').selectAll().execute();
  expect(rows).toHaveLength(3);
  const common = { actor_id: adminId, target_user_id: ids.coach, occurred_at: expect.any(Date) };
  expect(rows).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...common, action: 'suspend', reason: 'case 1', report_id: null }),
      expect.objectContaining({ ...common, action: 'restore', reason: null, report_id: null }),
      expect.objectContaining({
        ...common,
        action: 'delete',
        reason: 'case 2',
        report_id: submitted.body.id,
      }),
    ]),
  );
});

it('keeps IDs out of a nested route template and ignores client-supplied ports without proxy trust', async () => {
  const ctx = await makeContext();
  const route =
    '/coach/students/' + ids.trainee + '/meet-results/' + randomUUID() + '/one-rm-prompt';
  const result = await request(ctx.app)
    .post(route)
    .set(auth(ctx.coachToken))
    .set('X-Client-Port', '54321')
    .send({});
  expect(result.status).toBe(422);
  await vi.waitFor(async () => {
    const row = await ctx.db.selectFrom('user_operation_logs').selectAll().executeTakeFirst();
    expect(row).toMatchObject({
      user_id: ids.coach,
      src_port: 42001,
      src_port_source: 'proxy',
      op_type: 'POST /coach/students/:id/meet-results/:mid/one-rm-prompt',
      dest_path: route,
    });
  });
});

it.each(['during authentication', 'after update'])(
  'handles a disconnect %s without an unlogged write',
  async (phase) => {
    const early = phase === 'during authentication';
    const boundary = early
      ? 'select "id" from "users" where "suspended_at" is not null'
      : 'update "users" set "timezone"';
    let disconnected = false;
    const [client, peer] = duplexPair();
    Object.assign(peer, { remoteAddress: '127.0.0.1', remotePort: 44001 });
    const ctx = await makeContext(undefined, {
      afterQuery: async (query) => {
        if (query.startsWith(boundary)) {
          await new Promise<void>((resolve) => {
            peer.once('close', resolve);
            peer.destroy();
          });
          disconnected = true;
        }
      },
    });
    const server = createServer(ctx.app);
    const body = JSON.stringify({ timezone: 'Europe/London' });
    server.emit('connection', peer);
    client.write(
      [
        'PATCH /me/timezone HTTP/1.1',
        'Host: localhost',
        'X-Request-Id: disconnect',
        'Authorization: Bearer ' + ctx.traineeToken,
        'Content-Type: application/json',
        'Content-Length: ' + String(body.length),
        '',
        body,
      ].join('\r\n'),
    );
    try {
      await vi.waitFor(() => {
        expect(disconnected).toBe(true);
      });
      await vi.waitFor(async () => {
        const user = await ctx.db
          .selectFrom('users')
          .select('timezone')
          .where('id', '=', ids.trainee)
          .executeTakeFirstOrThrow();
        if (early) {
          expect(user.timezone).toBe('Asia/Shanghai');
          expect(await ctx.db.selectFrom('user_operation_logs').selectAll().execute()).toEqual([]);
          return;
        }
        expect(user.timezone).toBe('Europe/London');
        expect(await ctx.db.selectFrom('user_operation_logs').selectAll().execute()).toEqual([
          expect.objectContaining({
            user_id: ids.trainee,
            request_id: 'disconnect',
            op_type: 'PATCH /me/timezone',
            status_code: 499,
          }),
        ]);
      });
    } finally {
      client.destroy();
      peer.destroy();
    }
  },
);

it('uses one bounded request ID across response, access log, filter hit and operation', async () => {
  const lines: Record<string, unknown>[] = [];
  const logger = pino(
    { level: 'info' },
    {
      write: (line) => {
        lines.push(JSON.parse(line));
      },
    },
  );
  const ctx = await makeContext(logger);
  await ctx.db.insertInto('coach_review_words').values({ word: 'stop' }).execute();
  const res = await request(ctx.app)
    .post('/bind-requests')
    .set(auth(ctx.traineeToken))
    .set('X-Request-Id', 'x'.repeat(4000))
    .send({ code: 'test', display_name: 'stop' });
  const id = res.headers['x-request-id'];
  expect(typeof id === 'string' && id.length > 0 && id.length <= 128).toBe(true);
  expect(lines).toContainEqual(expect.objectContaining({ userId: ids.trainee, reqId: id }));
  await vi.waitFor(async () => {
    for (const table of ['content_filter_events', 'user_operation_logs'] as const)
      expect(await ctx.db.selectFrom(table).select('request_id').execute()).toEqual([
        { request_id: id },
      ]);
  });
});

it('returns CONTENT_BLOCKED even if the filter event insert stalls', async () => {
  let finish!: () => void;
  const stall = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const ctx = await makeContext(undefined, {
    afterQuery: (query) =>
      query.startsWith('insert into "content_filter_events"') ? stall : Promise.resolve(),
  });
  await ctx.db.insertInto('coach_review_words').values({ word: 'stop' }).execute();
  let status: number | undefined;
  const sent = request(ctx.app)
    .post('/bind-requests')
    .set(auth(ctx.traineeToken))
    .send({ code: 'test', display_name: 'stop' })
    .then((response) => {
      status = response.status;
    });
  try {
    await vi.waitFor(() => {
      expect(status).toBe(422);
    });
  } finally {
    finish();
    await sent;
  }
});
