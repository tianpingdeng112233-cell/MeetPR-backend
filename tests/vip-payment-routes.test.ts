import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { beforeAll, afterEach, expect, it, vi } from 'vitest';
import type { InMemoryResponse } from './helpers/inMemoryRequest';
import supertest from 'supertest';
import { createServer } from 'node:net';
import { request } from './helpers/inMemoryRequest';
import { auth, ids, makeContext, signToken, type TestContext } from './helpers/studentActions';
import { entitlementsFixture } from './helpers/vip-migrations';
import type { Config } from '../src/config';
import {
  config as live,
  wxNotice,
  wxHeaders,
  aliSigned,
  aliResponse,
} from './helpers/vip-channels';
import { config as appConfig } from './helpers/studentActions';
import pino from 'pino';
import { Writable } from 'node:stream';

interface HttpRequest extends PromiseLike<Pick<InMemoryResponse, 'status' | 'text' | 'body'>> {
  set(headers: Record<string, string>): HttpRequest;
  send(body: object | string): HttpRequest;
}
type HttpClient = Record<'post' | 'get' | 'put', (path: string) => HttpRequest>;
let canListen = true;
beforeAll(async () => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EPERM' || e.code === 'EACCES') {
        canListen = false;
        resolve();
      } else reject(e);
    });
    server.listen(0, '127.0.0.1', () =>
      server.close(() => {
        resolve();
      }),
    );
  });
});
const contexts: TestContext[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all(contexts.splice(0).map((c) => c.db.destroy()));
});
async function setup(config: Partial<Config> = {}, logger?: pino.Logger) {
  const ctx = await makeContext(logger, { config });
  contexts.push(ctx);
  for (const source of [
    readFileSync('db/migrations/0094-contact-requests.sql', 'utf8'),
    entitlementsFixture,
    // Give pg-mem the constraint name PostgreSQL assigns to 0097.
    readFileSync('db/migrations/0097-vip-payments.sql', 'utf8').replace(
      'CHECK (payable_cents',
      'CONSTRAINT vip_orders_check CHECK (payable_cents',
    ),
    readFileSync('db/migrations/0116-referral-rebate.sql', 'utf8').replace(
      / CHECK \(code ~ .+\)/,
      '',
    ),
  ])
    await sql.raw(source).execute(ctx.db);
  // pg-mem chooses partial indexes even when a query lacks their predicate,
  // hiding closed/paid rows. Keep the production indexes in the migration test.
  await sql.raw('drop index vip_orders_pending_coach').execute(ctx.db);
  const adminId = randomUUID();
  await ctx.db
    .insertInto('users')
    .values({ id: adminId, role: 'admin', password_hash: 'disabled' })
    .execute();
  const api: HttpClient = canListen ? supertest(ctx.app) : request(ctx.app);
  return { ...ctx, api, coach: auth(ctx.coachToken), admin: auth(signToken(adminId, 'admin')) };
}
const base = '/coach/vip',
  adm = '/admin/vip';
const open = { kind: 'open', tier: 'starter', channel: 'wechat' };
it.each(['quote', 'orders'])('reports the applied coupon percentage on %s', async (endpoint) => {
  const { api, coach, admin } = await setup();
  const coupon = await api
    .post(adm + '/coupons')
    .set(admin)
    .send({
      code: 'SAVE23',
      percent_off: 23,
      valid_from: '2020-01-01',
      valid_until: '2099-01-01',
    });
  expect(coupon.status).toBe(201);
  const selection = endpoint === 'orders' ? open : { kind: 'open', tier: 'starter' };
  const submit = (code?: string) =>
    api
      .post(base + '/' + endpoint)
      .set(coach)
      .send({ ...selection, coupon: code });
  const success = endpoint === 'orders' ? 201 : 200;
  const applied = await submit('SAVE23');
  expect([applied.status, applied.body.couponPercentOff, applied.body.payableCents]).toEqual([
    success,
    23,
    19173,
  ]);
  const none = await submit();
  expect([none.status, none.body.couponPercentOff, none.body.payableCents]).toEqual([
    success,
    null,
    24900,
  ]);
  const invalid = await submit('UNKNOWN');
  expect(invalid.status).toBe(422);
  expect(invalid.body).toMatchObject({
    error: 'INVALID_COUPON',
    couponValid: false,
    couponPercentOff: null,
  });
});

it('lists all retail tiers for coaches including tiers ineligible for renewal', async () => {
  const { api, coach, admin, traineeToken } = await setup();
  const active = await api
    .put('/admin/coaches/' + ids.coach + '/entitlement')
    .set(admin)
    .send({ vip_tier: 'growth', vip_until: '2099-12-31', note: 'active growth' });
  expect(active.status).toBe(200);
  const path = base + '/tiers';
  expect((await api.get(path)).status).toBe(401);
  expect((await api.get(path).set(auth(traineeToken))).status).toBe(403);
  const catalog = await api.get(path).set(coach);
  expect(catalog.status).toBe(200);
  expect(catalog.body).toEqual({
    tiers: [
      { tier: 'starter', studentLimit: 10, listCents: 24900 },
      { tier: 'growth', studentLimit: 25, listCents: 44900 },
      { tier: 'senior', studentLimit: 50, listCents: 79900 },
    ],
  });
  const rejected = await api
    .post(base + '/quote')
    .set(coach)
    .send({ kind: 'renew', tier: 'starter' });
  expect([rejected.status, rejected.body.error]).toEqual([422, 'RENEW_TIER_LOCKED']);
});

it('opens from trial, replaces checkout and records payment only once across three confirmations', async () => {
  const { db, api, coach } = await setup();
  await db
    .updateTable('coach_entitlements')
    .set({ trial_until: '2099-01-01' })
    .where('coach_user_id', '=', ids.coach)
    .execute();
  expect(
    (
      await api
        .post(base + '/quote')
        .set(coach)
        .send({ kind: 'open', tier: 'starter' })
    ).body.payableCents,
  ).toBe(24900);
  const old = await api
    .post(base + '/orders')
    .set(coach)
    .send(open);
  expect(old.status, old.text).toBe(201);
  const fresh = await api
    .post(base + '/orders')
    .set(coach)
    .send({ ...open, channel: 'alipay' });
  expect(fresh.status).toBe(201);
  expect(fresh.body.alipayPayUrl).toMatch(/^https:\/\//);
  expect(fresh.body.alipayQrUrl).toMatch(/^https:\/\//);
  expect(fresh.body.alipayQrUrl).not.toBe(fresh.body.alipayPayUrl);
  const closed = await api.get(base + '/orders/' + String(old.body.orderId)).set(coach);
  expect(closed.body.status, closed.text).toBe('closed');
  for (let i = 0; i < 3; i++)
    expect(
      (
        await api
          .post('/dev/vip/orders/' + String(fresh.body.orderId) + '/simulate-paid')
          .set(coach)
      ).status,
    ).toBe(200);
  expect((await api.get('/coach/entitlement').set(coach)).body).toMatchObject({
    status: 'vip',
    tier: 'starter',
    studentLimit: 10,
  });
  expect(
    await db
      .selectFrom('coach_entitlement_events')
      .selectAll()
      .where('kind', '=', 'payment')
      .execute(),
  ).toHaveLength(1);
  expect(
    (await api.get(base + '/orders?status=paid,refunded').set(coach)).body.orders,
  ).toHaveLength(1);
});
it('creates and disables coupons under the admin guard, filters orders and audits manual refunds', async () => {
  const { api, coach, admin } = await setup();
  const cp = {
    code: 'TEST20',
    percent_off: 20,
    valid_from: '2020-01-01',
    valid_until: '2099-01-01',
    max_uses: 1,
  };
  expect(
    (
      await api
        .post(adm + '/coupons')
        .set(coach)
        .send(cp)
    ).status,
  ).toBe(403);
  const coupon = await api
    .post(adm + '/coupons')
    .set(admin)
    .send(cp);
  expect(coupon.status, coupon.text).toBe(201);
  expect((await api.get(adm + '/coupons').set(admin)).body.coupons).toHaveLength(1);
  const paid = await api
    .post(base + '/orders')
    .set(coach)
    .send({ ...open, coupon: 'TEST20' });
  expect(paid.body.payableCents).toBe(19920);
  const id = String(paid.body.orderId);
  expect((await api.post('/dev/vip/orders/' + id + '/simulate-paid').set(coach)).status).toBe(200);
  expect(
    (await api.get(adm + '/orders?status=paid&coach_user_id=' + ids.coach).set(admin)).body.orders,
  ).toHaveLength(1);
  expect(
    (
      await api
        .post(adm + '/orders/' + id + '/refund')
        .set(admin)
        .send({ note: ' ' })
    ).status,
  ).toBe(422);
  expect(
    (
      await api
        .post(adm + '/orders/' + id + '/refund')
        .set(admin)
        .send({ note: 'merchant refund confirmed' })
    ).status,
  ).toBe(200);
  const path = '/admin/coaches/' + ids.coach + '/entitlement';
  const audit = await api.get(path).set(admin);
  expect(audit.body.resolved.status).toBe('vip');
  expect(audit.body.events).toContainEqual(
    expect.objectContaining({
      kind: 'refund',
      note: expect.stringContaining('merchant refund confirmed'),
    }),
  );
  expect(
    (
      await api
        .put(path)
        .set(admin)
        .send({ vip_until: null, note: 'refund entitlement adjustment' })
    ).status,
  ).toBe(200);
  expect(
    (await api.post(adm + '/coupons/' + String(coupon.body.id) + '/disable').set(admin)).status,
  ).toBe(200);
});
it('stores a capacity request and mails the WeChat and requested seats, limited per Shanghai day', async () => {
  const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}')));
  vi.stubGlobal('fetch', fetchImpl);
  const { api, db, coach } = await setup({
    CONTACT_NOTIFY_EMAIL: 'support@example.invalid',
    EMAIL_FROM: 'test@example.invalid',
    RESEND_API_KEY: 'mock',
  });
  const path = base + '/capacity-requests';
  expect(
    (await api.post(path).set(coach).send({ wechat: 'fixture', requestedStudents: 50 })).status,
  ).toBe(422);
  for (let i = 0; i < 3; i++)
    expect(
      (await api.post(path).set(coach).send({ wechat: 'fixture', requestedStudents: 72 })).status,
    ).toBe(201);
  expect(
    (await api.post(path).set(coach).send({ wechat: 'fixture', requestedStudents: 72 })).status,
  ).toBe(429);
  expect(await db.selectFrom('contact_requests').selectAll().execute()).toHaveLength(3);
  expect(fetchImpl.mock.calls[0]?.[1]?.body).toContain('fixture');
  expect(fetchImpl.mock.calls[0]?.[1]?.body).toContain('72');
});
const liveSettings = {
  ...live,
  JWT_ACCESS_SECRET: appConfig.JWT_ACCESS_SECRET,
  PAYMENT_PROVIDER: 'live' as const,
};
function captureLog() {
  const lines: string[] = [];
  const logger = pino(
    new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    }),
  );
  return { logger, lines };
}
it('authenticates raw WeChat notices, reconciles a closed payment, and warns without logging personal data', async () => {
  let merchantNo = '';
  const fetchImpl = vi.fn<typeof fetch>((url, init) => {
    const path = new URL(url instanceof Request ? url.url : url).pathname;
    if (path.endsWith('/close'))
      return Promise.resolve(new Response(null, { status: 204, headers: wxHeaders('') }));
    let result: object;
    if (init?.method === 'POST') {
      merchantNo = JSON.parse(typeof init.body === 'string' ? init.body : '').out_trade_no;
      result = { code_url: 'weixin://wxpay/local' };
    } else
      result = {
        appid: 'test-app',
        mchid: 'test-mch',
        out_trade_no: merchantNo,
        trade_state: 'NOTPAY',
      };
    const raw = JSON.stringify(result);
    return Promise.resolve(new Response(raw, { headers: wxHeaders(raw) }));
  });
  vi.stubGlobal('fetch', fetchImpl);
  const { logger, lines } = captureLog();
  const { api, coach, db } = await setup(liveSettings, logger);
  const checkout = await api
    .post(base + '/orders')
    .set(coach)
    .send(open);
  expect(checkout.status, checkout.text).toBe(201);
  const id = String(checkout.body.orderId);
  const notify = (n: ReturnType<typeof wxNotice>, raw = n.body) =>
    api
      .post('/payments/wechat/notify')
      .set({ ...n.headers, 'Content-Type': 'application/json' })
      .send(raw);
  const good = wxNotice(merchantNo, 24900, { payer: { openid: 'private-payer-canary' } });
  expect((await notify(good, good.body + ' ')).status).toBe(400);
  for (const invalid of [
    wxNotice(merchantNo, 1),
    wxNotice(merchantNo, 24900, { mchid: 'other' }),
    wxNotice(merchantNo, 24900, { appid: 'other' }),
  ])
    expect((await notify(invalid)).status).toBe(400);
  expect((await api.get(base + '/orders/' + id).set(coach)).body.status).toBe('pending');
  await db
    .updateTable('vip_orders')
    .set({ expires_at: new Date(Date.now() - 1) })
    .where('id', '=', id)
    .execute();
  expect((await api.get(base + '/orders/' + id).set(coach)).body.status).toBe('closed');
  for (let i = 0; i < 3; i++) expect((await notify(good)).status).toBe(204);
  expect((await api.get(base + '/orders/' + id).set(coach)).body).toMatchObject({
    status: 'paid',
    needsRefund: false,
  });
  expect(
    await db
      .selectFrom('coach_entitlement_events')
      .selectAll()
      .where('kind', '=', 'payment')
      .execute(),
  ).toHaveLength(1);
  expect(lines.join('')).toContain('vip_late_or_unfulfillable_payment');
  expect(lines.join('')).not.toContain('private-payer-canary');
  expect(lines.join('')).not.toContain('PRIVATE KEY');
  expect(lines.join('')).not.toContain(live.WECHAT_API_V3_KEY);
  expect((await api.post('/dev/vip/orders/' + id + '/simulate-paid').set(coach)).status).toBe(404);
});
it('records a verified superseded Alipay charge first in the refund queue without a second grant or redemption', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>((_url, init) => {
      const params = new URLSearchParams(
        init?.body instanceof URLSearchParams ? init.body : undefined,
      );
      const method = String(params.get('method'));
      const no = JSON.parse(String(params.get('biz_content'))).out_trade_no;
      return Promise.resolve(
        aliResponse(method, { code: '10000', out_trade_no: no, trade_status: 'WAIT_BUYER_PAY' }),
      );
    }),
  );
  const { api, coach, admin, db } = await setup(liveSettings);
  const cp = { code: 'ONCE', percent_off: 20, valid_from: '2000-01-01', valid_until: '2099-01-01' };
  await api
    .post(adm + '/coupons')
    .set(admin)
    .send(cp);
  const body = { ...open, channel: 'alipay', coupon: 'ONCE' };
  const old = await api
    .post(base + '/orders')
    .set(coach)
    .send(body);
  const fresh = await api
    .post(base + '/orders')
    .set(coach)
    .send(body);
  expect(fresh.status, fresh.text).toBe(201);
  expect(old.body.alipayQrUrl).toMatch(/^https:\/\//);
  expect(fresh.body.alipayQrUrl).toMatch(/^https:\/\//);
  expect(fresh.body.alipayQrUrl).not.toBe(old.body.alipayQrUrl);
  const notify = (fields: Record<string, string>) =>
    api
      .post('/payments/alipay/notify')
      .set({ 'Content-Type': 'application/x-www-form-urlencoded' })
      .send(new URLSearchParams(fields).toString());
  const form = (url: string) => {
    const no = String(
      JSON.parse(String(new URL(url).searchParams.get('biz_content'))).out_trade_no,
    );
    return aliSigned({
      app_id: 'test-ali-app',
      seller_id: 'test-seller',
      out_trade_no: no,
      trade_no: 'txn' + no,
      total_amount: '199.20',
      trade_status: 'TRADE_SUCCESS',
      gmt_payment: '2026-12-04 00:01:00',
    });
  };
  const latest = form(fresh.body.alipayPayUrl),
    late = form(old.body.alipayPayUrl);
  expect((await notify({ ...latest, sign: 'bad' })).text).toBe('failure');
  for (const fields of [latest, late, late]) expect((await notify(fields)).text).toBe('success');
  expect(await db.selectFrom('vip_coupon_redemptions').selectAll().execute()).toHaveLength(1);
  expect(
    await db
      .selectFrom('coach_entitlement_events')
      .selectAll()
      .where('kind', '=', 'payment')
      .execute(),
  ).toHaveLength(1);
  const all = await api.get(adm + '/orders?status=paid').set(admin);
  expect(all.body.orders.map((o: { id: string }) => o.id)).toEqual([
    old.body.orderId,
    fresh.body.orderId,
  ]);
  expect(all.body.orders[0]).toMatchObject({
    needs_refund: true,
    period_until: null,
    provider_txn_id: late.trade_no,
  });
  await api
    .post(adm + '/orders/' + String(old.body.orderId) + '/refund')
    .set(admin)
    .send({ note: 'original method refunded' });
  expect(
    (await api.get(base + '/orders/' + String(old.body.orderId)).set(coach)).body,
  ).toMatchObject({ status: 'refunded', needsRefund: false });
});
it('renews in advance and credits all unused paid periods once, then upgrades to senior', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-18T05:00:00Z'));
  const { api } = await setup();
  const headers = () => auth(signToken(ids.coach, 'coach'));
  const buy = async (kind: string, tier: string) => {
    const order = await api
      .post(base + '/orders')
      .set(headers())
      .send({ kind, tier, channel: 'wechat' });
    expect(order.status, order.text).toBe(201);
    await api
      .post('/dev/vip/orders/' + String(order.body.orderId) + '/simulate-paid')
      .set(headers());
    return order.body.payableCents as number;
  };
  await buy('open', 'starter');
  await buy('renew', 'starter');
  expect((await api.get('/coach/entitlement').set(headers())).body.until).toBe('2027-01-18');
  vi.setSystemTime(new Date('2026-12-03T05:00:00Z'));
  expect(await buy('upgrade', 'growth')).toBe(7550);
  expect((await api.get('/coach/entitlement').set(headers())).body).toMatchObject({
    tier: 'growth',
    until: '2027-01-03',
  });
  expect(await buy('upgrade', 'senior')).toBe(72350);
  expect((await api.get('/coach/entitlement').set(headers())).body.studentLimit).toBe(50);
});
it('does not create an order or disturb existing checkout when upgrade credit requires support', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-18T05:00:00Z'));
  const { api, coach, db } = await setup();
  for (const kind of ['open', 'renew']) {
    const o = await api
      .post(base + '/orders')
      .set(coach)
      .send({ ...open, kind });
    await api.post('/dev/vip/orders/' + String(o.body.orderId) + '/simulate-paid').set(coach);
  }
  const pending = await api
    .post(base + '/orders')
    .set(coach)
    .send({ ...open, kind: 'renew' });
  for (const path of ['/quote', '/orders']) {
    const r = await api
      .post(base + path)
      .set(coach)
      .send({
        kind: 'upgrade',
        tier: 'growth',
        ...(path === '/orders' ? { channel: 'wechat' } : {}),
      });
    expect([r.status, r.body.error]).toEqual([422, 'UPGRADE_NEEDS_SUPPORT']);
  }
  expect(
    (await api.get(base + '/orders/' + String(pending.body.orderId)).set(coach)).body.status,
  ).toBe('pending');
  expect(await db.selectFrom('vip_orders').selectAll().execute()).toHaveLength(3);
});
it.each([
  ['2026-12-02', null, 'expired', 'renew'],
  ['2026-11-18', null, 'expired', 'renew'],
  ['2026-12-02', '2026-12-20', 'legacy_free', 'open'],
] as const)(
  'after VIP expiry on %s with free month until %s, quotes and settles %s as %s',
  async (end, freeUntil, status, kind) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T16:01:00Z'));
    const { api, coach, db } = await setup();
    await db
      .updateTable('coach_entitlements')
      .set({
        vip_tier: 'growth',
        vip_student_limit: 25,
        vip_until: end,
        legacy_free_until: freeUntil,
      })
      .where('coach_user_id', '=', ids.coach)
      .execute();
    expect.soft((await api.get('/coach/entitlement').set(coach)).body.status).toBe(status);
    const quote = await api
      .post(base + '/quote')
      .set(coach)
      .send({ kind, tier: 'starter' });
    expect(quote.status, quote.text).toBe(200);
    expect(quote.body).toMatchObject({
      listCents: 24900,
      creditCents: 0,
      payableCents: 24900,
      until: '2027-01-03',
    });
    const order = await api
      .post(base + '/orders')
      .set(coach)
      .send({ ...open, kind });
    expect([order.status, order.body.payableCents]).toEqual([201, 24900]);
    const paid = await api
      .post('/dev/vip/orders/' + String(order.body.orderId) + '/simulate-paid')
      .set(coach);
    expect(paid.body).toEqual({ status: 'paid', needsRefund: false });
    expect((await api.get('/coach/entitlement').set(coach)).body).toMatchObject({
      status: 'vip',
      tier: 'starter',
      studentLimit: 10,
      until: '2027-01-03',
    });
  },
);
it('raises a full manual starter limit, accepts the retained request, and rejects a lower capacity renewal', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-03T05:00:00Z'));
  const { api, db, coach } = await setup({ COACH_BILLING_ENFORCED: true });
  await db
    .updateTable('coach_entitlements')
    .set({ vip_tier: 'starter', vip_student_limit: 10, vip_until: '2026-12-18' })
    .where('coach_user_id', '=', ids.coach)
    .execute();
  await sql`ALTER TABLE bind_requests ADD COLUMN skip_reason text`.execute(db);
  for (let i = 0; i < 9; i++) {
    const id = randomUUID();
    await db
      .insertInto('users')
      .values({ id, password_hash: 'disabled', role: 'coached_student' })
      .execute();
    await db
      .insertInto('bind_requests')
      .values({
        coach_id: ids.coach,
        student_id: id,
        status: 'accepted',
        expired_at: new Date('2099-01-01'),
      })
      .execute();
  }
  const pending = await db
    .insertInto('bind_requests')
    .values({
      coach_id: ids.coach,
      student_id: ids.otherStudent,
      status: 'pending',
      expired_at: new Date('2099-01-01'),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const accept = () =>
    api
      .post('/coach/bind-requests/' + pending.id + '/accept')
      .set(coach)
      .send({ skip_evaluation: true });
  expect((await accept()).body.reason).toBe('student_limit');
  const order = await api
    .post(base + '/orders')
    .set(coach)
    .send({ kind: 'upgrade', tier: 'growth', channel: 'wechat' });
  expect(order.body.payableCents).toBe(32450);
  await api.post('/dev/vip/orders/' + String(order.body.orderId) + '/simulate-paid').set(coach);
  expect((await accept()).status).toBe(200);
  expect(
    (
      await api
        .post(base + '/quote')
        .set(coach)
        .send({ kind: 'renew', tier: 'starter' })
    ).body.error,
  ).toBe('RENEW_TIER_LOCKED');
});
it('enforces coupon dates, disabling, total uses and per-coach use only after successful payment', async () => {
  const { api, coach, admin, otherCoachToken, db } = await setup();
  const other = auth(otherCoachToken);
  const terms = { percent_off: 99, valid_from: '2000-01-01', valid_until: '2099-12-31' };
  for (const [code, changes] of [
    ['EXPIRED', { valid_until: '2000-01-02' }],
    ['FUTURE', { valid_from: '2099-01-01' }],
    ['OFF', {}],
  ] as const) {
    const cp = await api
      .post(adm + '/coupons')
      .set(admin)
      .send({ ...terms, code, ...changes });
    if (code === 'OFF')
      await api.post(adm + '/coupons/' + String(cp.body.id) + '/disable').set(admin);
    expect(
      (
        await api
          .post(base + '/orders')
          .set(coach)
          .send({ ...open, coupon: code })
      ).body.error,
    ).toBe('INVALID_COUPON');
  }
  await api
    .post(adm + '/coupons')
    .set(admin)
    .send({ ...terms, code: 'LAST', max_uses: 1 });
  const buy = async (headers: Record<string, string>) =>
    api
      .post(base + '/orders')
      .set(headers)
      .send({ ...open, coupon: 'LAST' });
  const a = await buy(coach),
    b = await buy(other);
  expect(a.body.payableCents).toBe(249);
  expect(b.body.payableCents).toBe(249);
  expect(await db.selectFrom('vip_coupon_redemptions').selectAll().execute()).toHaveLength(0);
  const confirm = (id: string, headers: Record<string, string>) =>
    api.post('/dev/vip/orders/' + id + '/simulate-paid').set(headers);
  expect((await confirm(String(a.body.orderId), coach)).body.needsRefund).toBe(false);
  expect((await buy(other)).body.error).toBe('INVALID_COUPON');
  expect((await confirm(String(b.body.orderId), other)).body.needsRefund).toBe(true);
  await api
    .post(adm + '/coupons')
    .set(admin)
    .send({ ...terms, code: 'PERUSER' });
  const next = await api
    .post(base + '/orders')
    .set(coach)
    .send({ ...open, kind: 'renew', coupon: 'PERUSER' });
  await confirm(String(next.body.orderId), coach);
  expect(
    (
      await api
        .post(base + '/quote')
        .set(coach)
        .send({ kind: 'renew', tier: 'starter', coupon: 'PERUSER' })
    ).body.error,
  ).toBe('INVALID_COUPON');
  expect(
    (
      await api
        .post(base + '/quote')
        .set(other)
        .send({ kind: 'open', tier: 'starter', coupon: 'PERUSER' })
    ).status,
  ).toBe(200);
});
it('credits an actively queried signed Alipay payment, verifies ownership, then deduplicates the notification', async () => {
  const reply = vi.fn<typeof fetch>((_url, init) => {
    const fields = new URLSearchParams(
        init?.body instanceof URLSearchParams ? init.body : undefined,
      ),
      no = String(JSON.parse(String(fields.get('biz_content'))).out_trade_no);
    return Promise.resolve(
      aliResponse('alipay.trade.query', {
        code: '10000',
        out_trade_no: no,
        trade_no: 'active',
        trade_status: 'TRADE_SUCCESS',
        total_amount: '249.00',
        seller_id: 'test-seller',
        send_pay_date: '2026-12-04 01:00:00',
      }),
    );
  });
  vi.stubGlobal('fetch', reply);
  const { api, coach, otherCoachToken, db } = await setup(liveSettings);
  const o = await api
    .post(base + '/orders')
    .set(coach)
    .send({ ...open, channel: 'alipay' });
  const path = base + '/orders/' + String(o.body.orderId);
  expect((await api.get(path + '?refresh=true').set(auth(otherCoachToken))).status).toBe(404);
  expect((await api.get(path).set(coach)).body.status).toBe('pending');
  expect(reply).not.toHaveBeenCalled();
  expect((await api.get(path + '?refresh=true').set(coach)).body).toMatchObject({
    status: 'paid',
    until: '2027-01-04',
  });
  const { out_trade_no } = await db.selectFrom('vip_orders').selectAll().executeTakeFirstOrThrow();
  const form = aliSigned({
    out_trade_no,
    trade_no: 'active',
    trade_status: 'TRADE_SUCCESS',
    gmt_payment: '2026-12-04 01:00:00',
    total_amount: '249.00',
    seller_id: 'test-seller',
    app_id: 'test-ali-app',
  });
  expect(
    (
      await api
        .post('/payments/alipay/notify')
        .set({ 'Content-Type': 'application/x-www-form-urlencoded' })
        .send(new URLSearchParams(form).toString())
    ).text,
  ).toBe('success');
  expect(
    await db
      .selectFrom('coach_entitlement_events')
      .selectAll()
      .where('kind', '=', 'payment')
      .execute(),
  ).toHaveLength(1);
});
it('preserves a payment for manual refund if the quoted upgrade credit was refunded before settlement', async () => {
  const { api, coach, admin, db } = await setup();
  const first = await api
    .post(base + '/orders')
    .set(coach)
    .send(open);
  await api.post('/dev/vip/orders/' + String(first.body.orderId) + '/simulate-paid').set(coach);
  const next = await api
    .post(base + '/orders')
    .set(coach)
    .send({ kind: 'upgrade', tier: 'growth', channel: 'wechat' });
  await api
    .post(adm + '/orders/' + String(first.body.orderId) + '/refund')
    .set(admin)
    .send({ note: 'refunded at provider' });
  expect(
    (await api.post('/dev/vip/orders/' + String(next.body.orderId) + '/simulate-paid').set(coach))
      .body,
  ).toMatchObject({ status: 'paid', needsRefund: true });
  expect(
    (
      await api
        .post(base + '/quote')
        .set(coach)
        .send({ kind: 'upgrade', tier: 'growth' })
    ).body.creditCents,
  ).toBe(0);
  expect(
    await db
      .selectFrom('coach_entitlement_events')
      .selectAll()
      .where('kind', '=', 'payment')
      .execute(),
  ).toHaveLength(1);
});

it('retains a real charge when the purchase was already fulfilled by support', async () => {
  vi.stubGlobal('fetch', vi.fn());
  const { api, coach, admin, db } = await setup(liveSettings);
  const checkout = await api
    .post(base + '/orders')
    .set(coach)
    .send({ ...open, channel: 'alipay' });
  expect(checkout.status).toBe(201);
  const order = await db.selectFrom('vip_orders').selectAll().executeTakeFirstOrThrow();
  await api
    .put('/admin/coaches/' + ids.coach + '/entitlement')
    .set(admin)
    .send({ vip_tier: 'starter', vip_until: '2027-01-04', note: 'support fulfilled the purchase' });
  const body = aliSigned({
    app_id: 'test-ali-app',
    seller_id: 'test-seller',
    trade_status: 'TRADE_SUCCESS',
    trade_no: 'already',
    out_trade_no: order.out_trade_no,
    total_amount: '249.00',
    gmt_payment: '2026-12-04 09:00:00',
  });
  expect(
    (
      await api
        .post('/payments/alipay/notify')
        .set({ 'Content-Type': 'application/x-www-form-urlencoded' })
        .send(new URLSearchParams(body).toString())
    ).text,
  ).toBe('success');
  expect(await db.selectFrom('vip_orders').selectAll().executeTakeFirst()).toMatchObject({
    status: 'paid',
    needs_refund: true,
    period_until: null,
  });
  expect(
    await db
      .selectFrom('coach_entitlement_events')
      .selectAll()
      .where('kind', '=', 'payment')
      .execute(),
  ).toHaveLength(0);
});
it('keeps legacy free entitlements and history intact until the first purchase and hides simulation in production', async () => {
  const { api, coach, db } = await setup({
    NODE_ENV: 'production',
    PAYMENT_PROVIDER: 'stub',
    COACH_BILLING_ENFORCED: false,
  });
  await db
    .updateTable('coach_entitlements')
    .set({ legacy_free_until: '2099-01-01' })
    .where('coach_user_id', '=', ids.coach)
    .execute();
  const before = await api.get('/coach/entitlement').set(coach);
  expect(before.body.status).toBe('legacy_free');
  const o = await api
    .post(base + '/orders')
    .set(coach)
    .send(open);
  expect(o.status).toBe(201);
  expect(
    (await api.post('/dev/vip/orders/' + String(o.body.orderId) + '/simulate-paid').set(coach))
      .status,
  ).toBe(404);
  expect((await api.get('/coach/entitlement').set(coach)).body).toEqual(before.body);
  expect((await api.get(base + '/orders').set(coach)).body.orders).toEqual([]);
});
it('actively reconciles a superseded closed order if its callback was missed', async () => {
  let paid = false;
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>((_url, init) => {
      const p = new URLSearchParams(init?.body instanceof URLSearchParams ? init.body : undefined);
      const no = String(JSON.parse(String(p.get('biz_content'))).out_trade_no);
      return Promise.resolve(
        aliResponse(String(p.get('method')), {
          code: '10000',
          out_trade_no: no,
          trade_no: 'late',
          seller_id: 'test-seller',
          total_amount: '249.00',
          send_pay_date: '2026-12-04 12:00:00',
          trade_status: paid ? 'TRADE_SUCCESS' : 'WAIT_BUYER_PAY',
        }),
      );
    }),
  );
  const { api, coach } = await setup(liveSettings);
  const buy = () =>
    api
      .post(base + '/orders')
      .set(coach)
      .send({ ...open, channel: 'alipay' });
  const old = await buy();
  expect((await buy()).status).toBe(201);
  paid = true;
  const result = await api
    .get(base + '/orders/' + String(old.body.orderId) + '?refresh=true')
    .set(coach);
  expect(result.body).toMatchObject({ status: 'paid', needsRefund: true });
});

it('preserves a verified charge for support if the purchaser is no longer a coach', async () => {
  vi.stubGlobal('fetch', vi.fn());
  const { api, coach, db } = await setup(liveSettings);
  expect(
    (
      await api
        .post(base + '/orders')
        .set(coach)
        .send({ ...open, channel: 'alipay' })
    ).status,
  ).toBe(201);
  const order = await db.selectFrom('vip_orders').selectAll().executeTakeFirstOrThrow();
  await db.updateTable('users').set({ role: 'admin' }).where('id', '=', ids.coach).execute();
  const body = aliSigned({
    app_id: 'test-ali-app',
    seller_id: 'test-seller',
    trade_status: 'TRADE_SUCCESS',
    trade_no: 'rolechange',
    out_trade_no: order.out_trade_no,
    total_amount: '249.00',
    gmt_payment: '2026-12-04 09:00:00',
  });
  expect(
    (
      await api
        .post('/payments/alipay/notify')
        .set({ 'Content-Type': 'application/x-www-form-urlencoded' })
        .send(new URLSearchParams(body).toString())
    ).text,
  ).toBe('success');
  expect(await db.selectFrom('vip_orders').selectAll().executeTakeFirst()).toMatchObject({
    status: 'paid',
    needs_refund: true,
    period_until: null,
  });
});

it('rejects active downgrades at quote and checkout, then fulfills the unchanged same-tier renewal', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-15T04:00:00Z'));
  const { api, coach, db } = await setup();
  await db
    .updateTable('coach_entitlements')
    .set({ vip_tier: 'growth', vip_student_limit: 25, vip_until: '2027-01-31' })
    .where('coach_user_id', '=', ids.coach)
    .execute();
  const pending = await api
    .post(base + '/orders')
    .set(coach)
    .send({ kind: 'renew', tier: 'growth', channel: 'wechat' });
  expect(pending.status, pending.text).toBe(201);
  const lower = { kind: 'renew', tier: 'starter' };
  const quote = await api
    .post(base + '/quote')
    .set(coach)
    .send(lower);
  const order = await api
    .post(base + '/orders')
    .set(coach)
    .send({ ...lower, channel: 'wechat' });
  for (const response of [quote, order]) {
    expect(response.status).toBe(422);
    expect(response.body.error).toBe('RENEW_TIER_LOCKED');
  }
  expect(await db.selectFrom('vip_orders').select(['id', 'status']).execute()).toEqual([
    { id: pending.body.orderId, status: 'pending' },
  ]);
  const paid = await api
    .post('/dev/vip/orders/' + String(pending.body.orderId) + '/simulate-paid')
    .set(coach);
  expect(paid.body).toMatchObject({ status: 'paid', needsRefund: false });
  expect((await api.get('/coach/entitlement').set(coach)).body).toMatchObject({
    tier: 'growth',
    studentLimit: 25,
    until: '2027-02-28',
  });
});

it('records a paid downgrade order issued before the renewal lock for refund and keeps the active tier', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-15T04:00:00Z'));
  const { api, coach, db } = await setup();
  await db
    .updateTable('coach_entitlements')
    .set({ vip_tier: 'growth', vip_student_limit: 25, vip_until: '2027-01-31' })
    .where('coach_user_id', '=', ids.coach)
    .execute();
  const old = await db
    .insertInto('vip_orders')
    .values({
      coach_user_id: ids.coach,
      out_trade_no: randomUUID(),
      kind: 'renew',
      tier: 'starter',
      quoted_vip_tier: 'growth',
      quoted_vip_until: '2027-01-31',
      provider: 'stub',
      channel: 'wechat',
      status: 'pending',
      list_cents: 24900,
      credit_cents: 0,
      discount_cents: 0,
      payable_cents: 24900,
      expires_at: new Date(Date.now() + 900000),
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  const paid = await api.post('/dev/vip/orders/' + old.id + '/simulate-paid').set(coach);
  expect(paid.body).toMatchObject({ status: 'paid', needsRefund: true });
  expect((await api.get('/coach/entitlement').set(coach)).body).toMatchObject({
    tier: 'growth',
    studentLimit: 25,
    until: '2027-01-31',
  });
});

const diagnosticCases = [
  {
    channel: 'wechat',
    reason: 'http_401',
    code: 'SIGN_ERROR',
    response: () =>
      new Response(
        JSON.stringify({
          code: 'SIGN_ERROR',
          message: live.WECHAT_MERCHANT_PRIVATE_KEY,
          payer: 'payer-canary',
        }),
        { status: 401 },
      ),
  },
  {
    channel: 'wechat',
    reason: 'http_400',
    response: () => new Response(JSON.stringify({ code: live.WECHAT_API_V3_KEY }), { status: 400 }),
  },
  {
    channel: 'wechat',
    reason: 'serial_mismatch',
    response: () =>
      new Response('{}', { headers: { ...wxHeaders('{}'), 'wechatpay-serial': 'wrong' } }),
  },
  {
    channel: 'wechat',
    reason: 'verify_failed',
    response: () => new Response('{}', { headers: wxHeaders('tampered') }),
  },
  {
    channel: 'wechat',
    reason: 'network:ETIMEDOUT',
    response: () => {
      throw new TypeError('payer-canary', { cause: { code: 'ETIMEDOUT' } });
    },
  },
  {
    channel: 'alipay',
    reason: 'http_502',
    response: () => new Response('payer-canary', { status: 502 }),
  },
  {
    channel: 'alipay',
    reason: 'verify_failed',
    response: () =>
      new Response('{"alipay_trade_query_response":{"payer":"payer-canary"},"sign":"AAAA"}'),
  },
  {
    channel: 'alipay',
    reason: 'provider_rejected',
    code: '40004',
    response: () => aliResponse('alipay.trade.query', { code: '40004', sub_msg: 'payer-canary' }),
  },
];
it.each(diagnosticCases)(
  'logs only safe $channel $reason diagnostics and preserves the public 503',
  async ({ channel, reason, code, response }) => {
    vi.stubGlobal('fetch', vi.fn(response));
    const { logger, lines } = captureLog();
    const { api, coach } = await setup(liveSettings, logger);
    const buy = () =>
      api
        .post(base + '/orders')
        .set(coach)
        .send({ ...open, channel });
    // Alipay creates a signed URL locally. A second checkout queries that pending order.
    if (channel === 'alipay') expect((await buy()).status).toBe(201);
    const rejected = await buy();
    expect([rejected.status, rejected.body]).toEqual([
      503,
      { error: 'PAYMENT_CHANNEL_UNAVAILABLE' },
    ]);
    const warnings = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((e) => e.msg === 'vip_channel_request_failed');
    const leak = [
      'payer-canary',
      'PRIVATE KEY',
      'PUBLIC KEY',
      live.WECHAT_API_V3_KEY,
      live.WECHAT_MERCHANT_PRIVATE_KEY,
      live.WECHAT_PLATFORM_PUBLIC_KEY,
    ].some((v) => v && JSON.stringify(warnings).includes(v));
    expect(leak).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      channel,
      operation: channel === 'wechat' ? 'create' : 'query',
      reason,
    });
    expect(warnings[0]?.code).toBe(code);
  },
);

it('keeps the legacy coupon checkout, settlement and refund with both switches off', async () => {
  const { api, coach, admin } = await setup();
  expect(
    (
      await api
        .post(adm + '/coupons')
        .set(admin)
        .send({
          code: 'LEGACY',
          percent_off: 20,
          valid_from: '2020-01-01',
          valid_until: '2099-12-31',
        })
    ).status,
  ).toBe(201);
  const selection = { kind: 'open', tier: 'growth', coupon: 'LEGACY' };
  expect(
    (
      await api
        .post(base + '/quote')
        .set(coach)
        .send(selection)
    ).body,
  ).toMatchObject({
    listCents: 44900,
    creditCents: 0,
    creditDays: 0,
    discountCents: 8980,
    payableCents: 35920,
    couponValid: true,
    couponPercentOff: 20,
    referralPercentOff: null,
    referralDiscountCents: 0,
    referralCodeAllowed: false,
    nth: 1,
  });
  const placed = await api
    .post(base + '/orders')
    .set(coach)
    .send({ ...selection, channel: 'wechat' });
  expect(placed.body).toMatchObject({ payableCents: 35920, couponPercentOff: 20 });
  const id = String(placed.body.orderId);
  expect((await api.post('/dev/vip/orders/' + id + '/simulate-paid').set(coach)).body).toEqual({
    status: 'paid',
    needsRefund: false,
  });
  expect(
    (
      await api
        .post(adm + '/orders/' + id + '/refund')
        .set(admin)
        .send({ note: 'legacy' })
    ).body,
  ).toMatchObject({
    status: 'refunded',
    payable_cents: 35920,
    discount_cents: 8980,
    needs_refund: false,
  });
});
