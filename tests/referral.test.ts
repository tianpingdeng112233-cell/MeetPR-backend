import { sql } from 'kysely';
import { config as live, wxHeaders, wxNotice } from './helpers/vip-channels';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DataType } from 'pg-mem';
import pino from 'pino';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import type { OssService } from '../src/services/oss';
import { createApp } from '../src/app';
import { createDb } from '../src/db/kysely';
import type { Config } from '../src/config';
import { auth, ids, config, signToken } from './helpers/studentActions';
import { supertestApp } from './helpers/supertest';
import { makeMigrationDb, runMigration } from './helpers/migrations';
import { entitlementsFixture } from './helpers/vip-migrations';

const adminId = randomUUID();
const me = '/referral/me',
  codePath = '/coach/vip/code',
  quote = '/coach/vip/quote',
  orders = '/coach/vip/orders';
const growth = { kind: 'open', tier: 'growth' };
const open = { ...growth, channel: 'wechat' };
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const png = [137, 80, 78, 71, 13, 10, 26, 10],
  jpeg = [255, 216, 255, 224, 0, 16, 74, 70];
function setup(flags: Partial<Config> = {}, databaseClock?: () => Date) {
  const mem = makeMigrationDb();
  if (databaseClock)
    mem.public.registerFunction({
      name: 'clock_timestamp',
      returns: DataType.timestamptz,
      impure: true,
      implementation: databaseClock,
    });
  mem.public.registerFunction({
    name: 'pg_advisory_xact_lock',
    args: [DataType.integer],
    returns: DataType.integer,
    implementation: () => 1,
  });
  mem.public
    .none(`create table users(id uuid primary key, role text,phone text,suspended_at timestamptz);
 create table coach_profiles(user_id uuid primary key,display_name text);
 create table student_profiles(user_id uuid primary key,display_name text);
 create table bind_requests(coach_id uuid,status text);
 create table user_identities(user_id uuid,provider text,apple_refresh_token text);
 insert into users(id,role) values ('${ids.coach}','coach'),('${ids.otherCoach}','coach'),('${ids.trainee}','coached_student'),('${adminId}','admin');
 insert into student_profiles values ('${ids.trainee}','fixture');
 insert into coach_profiles values ('${ids.coach}','🚀fixture');
 `);
  mem.public.none(entitlementsFixture);
  mem.public.none(
    // Give pg-mem the constraint name PostgreSQL assigns to 0097.
    readFileSync('db/migrations/0097-vip-payments.sql', 'utf8').replace(
      'CHECK (payable_cents',
      'CONSTRAINT vip_orders_check CHECK (payable_cents',
    ),
  );
  mem.public.none('DROP INDEX vip_orders_pending_coach');
  runMigration(mem, 'db/migrations/0107-security-assessment-hardening.sql');
  // The regex check runs in the PostgreSQL seam.
  mem.public.none(
    readFileSync('db/migrations/0116-referral-rebate.sql', 'utf8').replace(
      / CHECK \(code ~ .+\)/,
      '',
    ),
  );
  const { Pool } = mem.adapters.createPg();
  const db = createDb(new Pool());
  onTestFinished(async () => db.destroy());
  const settings = { ...config, REFERRAL_ENABLED: true, ...flags };
  const lines: string[] = [];
  const logger = pino({ level: 'info' }, { write: (line) => lines.push(line) });
  const oss = {
    accelerationEnabled: false,
    initiateMultipartUpload: vi.fn(() => Promise.resolve('upload')),
    signPartUrls: vi.fn(() =>
      Promise.resolve([{ part_number: 1, url: 'https://private.invalid/upload' }]),
    ),
    completeMultipartUpload: vi.fn(() => Promise.resolve(undefined)),
    abortMultipartUpload: vi.fn(() => Promise.resolve(undefined)),
    deleteObject: vi.fn((_key: string) => Promise.resolve(undefined)),
    headObject: vi.fn(() => Promise.resolve({ sizeBytes: 1024 })),
    signGetUrl: vi.fn((key: string, ttl: number) =>
      Promise.resolve('https://private.invalid/' + (ttl === 60 ? key : 'download')),
    ),
  } satisfies OssService;
  const fetchImage = vi.fn<typeof fetch>((url) =>
    Promise.resolve(
      new Response(Uint8Array.from(typeof url === 'string' && url.endsWith('.png') ? png : jpeg), {
        status: 206,
      }),
    ),
  );
  if (settings.PAYMENT_PROVIDER !== 'live') vi.stubGlobal('fetch', fetchImage);
  const api = supertestApp(createApp({ db, config: settings, logger, oss }));
  const student = auth(signToken(ids.trainee, 'coached_student')),
    coach = auth(signToken(ids.coach, 'coach')),
    other = auth(signToken(ids.otherCoach, 'coach')),
    admin = auth(signToken(adminId, 'admin'));
  const accept = async (h = coach) => {
    const res = await api.get(me).set(student).expect(200);
    await api.post(codePath).set(h).send({ code: res.body.code }).expect(200);
  };
  return { mem, db, api, student, coach, other, admin, settings, accept, oss, lines, fetchImage };
}
it('issues stable student and coach codes, resolves public links and rejects self, changes and invalid codes', async () => {
  const { api, student, coach, other, settings } = setup();
  await api.get(me).expect(401);
  const first = await api.get(me).set(student).expect(200);
  const code = String(first.body.code);
  expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
  expect((await api.get(me).set(student)).body).toMatchObject({
    visible: true,
    enabled: true,
    code,
    link: 'https://app.meetpr.cn/r/' + code,
    quota: { left: 20, total: 20 },
    payout: null,
    rewards: [],
  });
  const link = '/public/referral/' + code;
  expect((await api.get(link).expect('Cache-Control', 'no-store')).body).toEqual({
    valid: true,
    referrerName: 'fixture',
    quota: { total: 20, left: 20 },
  });
  const own = await api.get(me).set(coach);
  const second = await api.get(me).set(other);
  const claim = (value: string) =>
    api.post(codePath).set(coach).send({ code: value, source: 'link' });
  await claim(own.body.code).expect(422, { error: 'REFERRAL_OWN_CODE' });
  await claim('invalid').expect(422, { error: 'INVALID_CODE' });
  await api.post(codePath).set(student).send({ code }).expect(403);
  for (let i = 0; i < 2; i++)
    await claim(' ' + code.toLowerCase() + ' ').expect(200, {
      type: 'referral',
      referrerName: 'fixture',
    });
  await claim(second.body.code).expect(409, { error: 'REFERRAL_ALREADY_SET' });
  settings.REFERRAL_ENABLED = false;
  await api.get(link).expect(200, { valid: false, referrerName: null, quota: null });
  expect((await api.get(me).set(student)).body).toMatchObject({
    visible: false,
    code: null,
    link: null,
  });
  await claim(code).expect(422, { error: 'INVALID_CODE' });
});
it('recognizes only usable coupons for manual entry even when referrals are disabled', async () => {
  const { api, coach, admin } = setup({ REFERRAL_ENABLED: false });
  const coupon = await api
    .post('/admin/vip/coupons')
    .set(admin)
    .send({ code: 'SAVE20', percent_off: 20, valid_from: '2020-01-01', valid_until: '2099-01-01' })
    .expect(201);
  const use = (source: string) => api.post(codePath).set(coach).send({ code: ' save20 ', source });
  await use('link').expect(422, { error: 'INVALID_CODE' });
  await use('code').expect(200, { type: 'coupon', couponPercentOff: 20 });
  await api
    .post('/admin/vip/coupons/' + String(coupon.body.id) + '/disable')
    .set(admin)
    .expect(200);
  await use('code').expect(422, { error: 'INVALID_CODE' });
});
const simulate = (id: string) => '/dev/vip/orders/' + id + '/simulate-paid';
const refund = (id: string) => '/admin/vip/orders/' + id + '/refund';
it('keeps legacy read-only quotes without a purchaser row but checks the coach at checkout', async () => {
  const { api } = setup();
  const token = auth(signToken(randomUUID(), 'coach'));
  const preview = await api.post(quote).set(token).send(growth).expect(200);
  expect(preview.body).toMatchObject({ payableCents: 44900, nth: 1 });
  await api.post(orders).set(token).send(open).expect(404, { error: 'COACH_NOT_FOUND' });
});
it.each([
  [-1, false],
  [0, true],
  [1, true],
] as const)(
  'honors a reservation after a quota cut only before expiry (offset %i ms)',
  async (offset, needsRefund) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-05T03:00:00Z'));
    const { api, coach, accept, settings } = setup({ REFERRAL_QUOTA: 1 });
    await accept();
    const order = await api.post(orders).set(coach).send(open).expect(201);
    expect(order.body.referralPercentOff).toBe(20);
    settings.REFERRAL_QUOTA = 0;
    vi.setSystemTime(Date.parse(order.body.expiresAt) + offset);
    const purchaser = auth(signToken(ids.coach, 'coach'));
    await api
      .post(simulate(order.body.orderId))
      .set(purchaser)
      .expect(200, { status: 'paid', needsRefund });
    const entitlement = await api.get('/coach/entitlement').set(purchaser).expect(200);
    expect(entitlement.body.status).toBe(needsRefund ? 'expired' : 'vip');
    const owner = await api
      .get(me)
      .set(auth(signToken(ids.trainee, 'coached_student')))
      .expect(200);
    expect(owner.body.rewards).toMatchObject(needsRefund ? [] : [{ nth: 1, rewardCents: 3592 }]);
  },
);
it('reserves place 20, excludes own pending, rejects a stale quote and releases on expiry or refund', async () => {
  const { api, coach, other, admin, accept, db } = setup();
  await db
    .insertInto('vip_orders')
    .values(
      Array.from({ length: 19 }, () => ({
        coach_user_id: adminId,
        kind: 'open' as const,
        tier: 'growth' as const,
        channel: 'wechat' as const,
        provider: 'stub' as const,
        status: 'paid' as const,
        list_cents: 44900,
        credit_cents: 0,
        discount_cents: 0,
        payable_cents: 35920,
        referral_percent_off: 20 as const,
        referral_discount_cents: 8980,
        out_trade_no: randomUUID(),
        expires_at: new Date(),
      })),
    )
    .execute();
  await accept();
  const first = await api
    .post(orders)
    .set(coach)
    .send({ ...open, expectedPayableCents: 35920 })
    .expect(201);
  expect(first.body).toMatchObject({
    referralDiscountCents: 8980,
    referralPercentOff: 20,
    referralState: 'applied',
    payableCents: 35920,
  });
  expect((await api.post(quote).set(coach).send(growth)).body.quotaLeft).toBe(1);
  await accept(other);
  const preview = () => api.post(quote).set(other).send(growth).expect(200);
  expect((await preview()).body).toMatchObject({
    referralState: 'quota_full',
    quotaLeft: 0,
    quotaTotal: 20,
    payableCents: 44900,
  });
  await api
    .post(orders)
    .set(other)
    .send({ ...open, expectedPayableCents: 35920 })
    .expect(409, { error: 'QUOTE_CHANGED' });
  await db
    .updateTable('vip_orders')
    .set({ expires_at: new Date(0) })
    .where('id', '=', first.body.orderId)
    .execute();
  expect((await preview()).body.quotaLeft).toBe(1);
  const last = await api.post(orders).set(other).send(open).expect(201);
  await api
    .post(simulate(first.body.orderId))
    .set(coach)
    .expect(200, { status: 'paid', needsRefund: true });
  expect((await api.post(quote).set(coach).send(growth)).body.nth).toBe(1);
  await api
    .post(simulate(last.body.orderId))
    .set(other)
    .expect(200, { status: 'paid', needsRefund: false });
  await api.post(refund(last.body.orderId)).set(admin).send({ note: 'refund' }).expect(200);
  expect((await api.post(quote).set(coach).send(growth)).body).toMatchObject({
    quotaLeft: 1,
    referralPercentOff: 20,
  });
});
it('rejects paid coaches and never discounts a second payment after missing the first', async () => {
  const { api, coach, student, other, accept, settings } = setup({ REFERRAL_QUOTA: 0 });
  await accept();
  for (const h of [coach, other]) {
    const order = await api.post(orders).set(h).send(open).expect(201);
    await api.post(simulate(order.body.orderId)).set(h).expect(200);
  }
  settings.REFERRAL_QUOTA = 20;
  const owner = await api.get(me).set(student);
  expect(owner.body.rewards).toEqual([]);
  await api
    .post(codePath)
    .set(other)
    .send({ code: owner.body.code })
    .expect(409, { error: 'REFERRAL_ALREADY_PAID' });
  expect(
    (
      await api
        .post(quote)
        .set(coach)
        .send({ ...growth, kind: 'renew' })
    ).body,
  ).toMatchObject({ nth: 2, payableCents: 44900, referralPercentOff: null });
});
it.each(['trial_until', 'legacy_free_until'] as const)(
  'grants VIP immediately and credits the entire deferred purchase from %s',
  async (field) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-05T03:00Z'));
    const { api, coach, db } = setup({ VIP_KEEP_FREE_DAYS: true });
    await db
      .updateTable('coach_entitlements')
      .set({ [field]: '2027-01-20' })
      .where('coach_user_id', '=', ids.coach)
      .execute();
    const q = await api.post(quote).set(coach).send(growth);
    expect(q.body).toMatchObject({ periodStart: '2027-01-20', until: '2027-02-20' });
    const result = await api.post(orders).set(coach).send(open).expect(201);
    await api.post(simulate(result.body.orderId)).set(coach).expect(200);
    expect((await api.get('/coach/entitlement').set(coach)).body).toMatchObject({
      status: 'vip',
      tier: 'growth',
      until: '2027-02-20',
    });
    vi.setSystemTime(new Date('2027-01-10T03:00Z'));
    expect(
      (
        await api
          .post(quote)
          .set(auth(signToken(ids.coach, 'coach')))
          .send({ kind: 'upgrade', tier: 'senior' })
      ).body,
    ).toMatchObject({ creditCents: 44900, payableCents: 35000, periodStart: '2027-01-10' });
  },
);
it('honors a reserved checkout after shutdown, pays three rewards only, including renewal three months later', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-05T03:00Z'));
  const { api, settings, coach, accept } = setup();
  await accept();
  const first = await api.post(orders).set(coach).send(open).expect(201);
  settings.REFERRAL_ENABLED = false;
  await api.post(simulate(first.body.orderId)).set(coach).expect(200);
  vi.setSystemTime(new Date('2027-04-05T03:00Z'));
  const h = auth(signToken(ids.coach, 'coach'));
  for (const [nth, price] of [
    [2, 40410],
    [3, 44900],
    [4, 44900],
  ] as const) {
    const order = await api
      .post(orders)
      .set(h)
      .send({ ...open, kind: 'renew' })
      .expect(201);
    expect(order.body).toMatchObject({
      nth,
      payableCents: price,
      referralPercentOff: nth === 2 ? 10 : null,
    });
    await api.post(simulate(order.body.orderId)).set(h).expect(200);
  }
  const owner = await api
    .get(me)
    .set(auth(signToken(ids.trainee, 'coached_student')))
    .expect(200);
  expect(owner.body).toMatchObject({
    enabled: false,
    visible: true,
    payout: null,
    totals: { pendingCents: 12123, paidCents: 0 },
  });
  expect(owner.body.rewards).toHaveLength(3);
  expect(owner.body.rewards).toContainEqual(
    expect.objectContaining({
      friend: '🚀**',
      nth: 1,
      paidCents: 35920,
      rewardCents: 3592,
      payableOn: '2027-01-20',
      status: 'pending',
      paidOn: null,
    }),
  );
});
it('stacks a coupon, records duplicate signed notices once on Beijing day and voids an unpaid reward on refund', async () => {
  const raw = JSON.stringify({ code_url: 'weixin://fixture' });
  vi.stubGlobal('fetch', () => Promise.resolve(new Response(raw, { headers: wxHeaders(raw) })));
  const { api, db, admin, student, coach, accept } = setup({
    ...live,
    ...config,
    REFERRAL_ENABLED: true,
    PAYMENT_PROVIDER: 'live',
  });
  await accept();
  await api
    .post('/admin/vip/coupons')
    .set(admin)
    .send({ code: 'SAVE20', percent_off: 20, valid_from: '2020-01-01', valid_until: '2099-01-01' })
    .expect(201);
  const q = await api
    .post(quote)
    .set(coach)
    .send({ ...growth, coupon: 'SAVE20' })
    .expect(200);
  expect(q.body).toMatchObject({
    referralDiscountCents: 8980,
    discountCents: 7184,
    payableCents: 28736,
  });
  const order = await api
    .post(orders)
    .set(coach)
    .send({ ...open, coupon: 'SAVE20' })
    .expect(201);
  const row = await db
    .selectFrom('vip_orders')
    .select('out_trade_no')
    .where('id', '=', order.body.orderId)
    .executeTakeFirstOrThrow();
  const notice = wxNotice(row.out_trade_no, 28736, { success_time: '2027-01-06T16:05:00Z' });
  for (let i = 0; i < 2; i++)
    await api
      .post('/payments/wechat/notify')
      .set(notice.headers)
      .type('json')
      .send(notice.body)
      .expect(204);
  const owner = await api.get(me).set(student).expect(200);
  expect(owner.body.rewards).toMatchObject([{ rewardCents: 2874, payableOn: '2027-01-27' }]);
  await api.post(refund(order.body.orderId)).set(admin).send({ note: 'refund' }).expect(200);
  expect((await api.get(me).set(student)).body).toMatchObject({
    rewards: [{ status: 'voided' }],
    totals: { pendingCents: 0, paidCents: 0 },
  });
});
const payout = '/referral/payout',
  upload = payout + '/upload-url',
  image = '/admin/referral/payouts/' + ids.trainee + '/image';
const details = { type: 'wechat', realName: '🟩canary' };
async function begin(ctx: ReturnType<typeof setup>, contentType = 'image/jpeg') {
  const res = await ctx.api
    .post(upload)
    .set(ctx.student)
    .send({ contentType, sizeBytes: 1024 })
    .expect(200);
  expect(res.body).toMatchObject({ uploadId: 'upload', url: 'https://private.invalid/upload' });
  return {
    objectKey: String(res.body.objectKey),
    uploadId: String(res.body.uploadId),
    etag: 'etag',
  };
}
it('validates MIME, declared and actual sizes, owner prefix and missing payout image', async () => {
  const ctx = setup();
  const { api, student, coach, oss } = ctx;
  for (const [contentType, sizeBytes] of [
    ['text/plain', 10],
    ['image/png', 0],
    ['image/jpeg', 5242881],
  ]) {
    await api.post(upload).set(student).send({ contentType, sizeBytes }).expect(422);
  }
  await api.put(payout).set(student).send(details).expect(422);
  const part = await begin(ctx);
  await api
    .put(payout)
    .set(coach)
    .send({ ...details, upload: part })
    .expect(422);
  expect(oss.completeMultipartUpload).not.toHaveBeenCalled();
  for (const sizeBytes of [0, 5242881]) {
    oss.headObject.mockResolvedValueOnce({ sizeBytes });
    await api
      .put(payout)
      .set(student)
      .send({ ...details, upload: part })
      .expect(422);
    expect(oss.deleteObject).toHaveBeenCalledWith(part.objectKey);
  }
  expect((await api.get(payout).set(student).expect(200)).body).toBeNull();
});
it('keeps private payout data out of request, operation and error logs and deletes replaced and detached images', async () => {
  const ctx = setup();
  const { api, student, coach, admin, db, oss, lines } = ctx;
  await api.get(payout).expect(401);
  const first = await begin(ctx);
  expect(first.objectKey).toMatch(
    new RegExp('^referral-payouts/' + ids.trainee + '/[a-f0-9-]+.jpg$'),
  );
  await api
    .put(payout)
    .set(student)
    .send({ ...details, upload: first })
    .expect(204);
  expect((await api.get(me).set(student)).body.payout).toEqual({
    type: 'wechat',
    nameInitial: '🟩',
  });
  expect((await api.get(payout).set(coach)).body).toBeNull();
  await api.get(image).set(coach).expect(403);
  await api
    .get(image)
    .set(admin)
    .expect('Cache-Control', 'no-store')
    .expect(200, { url: 'https://private.invalid/download', ...details });
  await api.put(payout).set(student).send({ type: 'wechat', realName: '   ' }).expect(422);
  await api
    .put(payout)
    .set(student)
    .send({ type: 'wechat', realName: 'a'.repeat(31) })
    .expect(422);
  await api.put(payout).set(student).send({ type: 'wechat', realName: '  changed  ' }).expect(204);
  await api.get(payout).set(student).expect('Cache-Control', 'no-store').expect(200, {
    type: 'wechat',
    realName: 'changed',
    imageUrl: 'https://private.invalid/download',
  });
  const next = await begin(ctx, 'image/png');
  expect(next.objectKey.endsWith('.png')).toBe(true);
  oss.deleteObject.mockRejectedValue(new Error(first.objectKey + details.realName));
  await api
    .put(payout)
    .set(student)
    .send({ ...details, type: 'alipay', upload: next })
    .expect(204);
  expect(oss.deleteObject).toHaveBeenCalledWith(first.objectKey);
  oss.signGetUrl.mockRejectedValueOnce(
    new Error('https://private.invalid/download' + details.realName),
  );
  await api.get(payout).set(student).expect(503);
  await api.put(payout).set(student).type('json').send('{"realName":"🟩canary",').expect(422);
  await api.delete('/me').set(student).expect(204);
  expect(oss.deleteObject).toHaveBeenCalledWith(next.objectKey);
  const audit = await db.selectFrom('user_operation_logs').selectAll().execute();
  expect(audit.some((row) => row.dest_path === payout)).toBe(true);
  const all = lines.join('') + JSON.stringify(audit);
  for (const value of ['canary', 'private.invalid', first.objectKey, next.objectKey])
    expect(all).not.toContain(value);
});
const rewards = '/admin/referral/rewards';
function rewardAdmin(api: ReturnType<typeof setup>['api']) {
  const operator = () => auth(signToken(adminId, 'admin'));
  const batch = () =>
    api.get(rewards).set(operator()).expect('Cache-Control', 'no-store').expect(200);
  const exportCsv = () =>
    api
      .get(rewards + '/export')
      .set(operator())
      .expect('Cache-Control', 'no-store')
      .expect(200);
  const mark = (rewardIds: string[], referrerUserId = ids.trainee) =>
    api
      .post(rewards + '/mark-paid')
      .set(operator())
      .send({ referrerUserId, rewardIds });
  return { operator, batch, exportCsv, mark };
}
async function setupRewardBatch() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-05T03:00Z'));
  const ctx = setup();
  const { api, student, accept } = ctx;
  await accept();
  await api
    .put(payout)
    .set(student)
    .send({ ...details, upload: await begin(ctx) })
    .expect(204);
  const pay = async (buyer: typeof ctx.coach, kind = 'open') => {
    const order = await api
      .post(orders)
      .set(buyer)
      .send({ ...open, kind })
      .expect(201);
    await api.post(simulate(order.body.orderId)).set(buyer).expect(200);
    return String(order.body.orderId);
  };
  return { api, coach: ctx.coach, other: ctx.other, pay, ...rewardAdmin(api) };
}
it('shows a new reward read-only until its payable batch', async () => {
  const { coach, pay, batch, exportCsv, mark } = await setupRewardBatch();
  const orderId = await pay(coach);
  const { body } = await batch();
  expect(body).toMatchObject({
    batchDate: '2027-01-06',
    dueCents: 0,
    payeeCount: 0,
    quota: { used: 1, total: 20 },
    groups: [],
  });
  expect(body.laterCents).toBe(3592);
  expect(body.laterGroups).toMatchObject([
    {
      referrer: { id: ids.trainee, role: 'coached_student', displayName: 'fixture' },
      payout: details,
      hasAttention: false,
      totalCents: 3592,
      rewards: [{ orderId, status: 'pending', rewardCents: 3592, payableOn: '2027-01-20' }],
    },
  ]);
  const csv = await exportCsv();
  expect(csv.text).toBe('\uFEFF推荐人,收款类型,真实姓名,好友,付费次数,付款日,实付,返现,可发日\r\n');
  await mark([body.laterGroups[0].rewards[0].id]).expect(409, { error: 'REWARD_NOT_PAYABLE' });

  vi.setSystemTime(new Date('2027-01-19T03:00Z'));
  const due = await batch();
  expect(due.body).toMatchObject({
    batchDate: '2027-01-20',
    dueCents: 3592,
    payeeCount: 1,
    laterCents: 0,
    laterGroups: [],
  });
  expect(due.body.groups).toEqual(body.laterGroups);
});
it('keeps later rewards separate when exporting and marking the same referrer paid', async () => {
  const { coach, pay, batch, exportCsv, mark } = await setupRewardBatch();
  const first = await pay(coach);
  vi.setSystemTime(new Date('2027-01-19T03:00Z'));
  const second = await pay(auth(signToken(ids.coach, 'coach')), 'renew');
  const { body } = await batch();
  expect(body).toMatchObject({
    dueCents: 3592,
    payeeCount: 1,
    groups: [{ totalCents: 3592, rewards: [{ orderId: first, status: 'pending' }] }],
    laterCents: 4041,
    laterGroups: [{ totalCents: 4041, rewards: [{ orderId: second, status: 'pending' }] }],
  });
  const csv = await exportCsv();
  expect(csv.text.trim().split('\r\n').slice(1)).toEqual([
    expect.stringContaining(',1,2027-01-05,359.20,35.92,2027-01-20'),
  ]);
  const due = String(body.groups[0].rewards[0].id);
  const later = String(body.laterGroups[0].rewards[0].id);
  await mark([due, later]).expect(409, { error: 'REWARD_NOT_PAYABLE' });
  expect((await batch()).body).toEqual(body);
  await mark([due]).expect(204);
  expect((await batch()).body).toMatchObject({
    dueCents: 0,
    payeeCount: 0,
    groups: [{ rewards: [{ id: due, status: 'paid' }] }],
    laterCents: 4041,
    laterGroups: body.laterGroups,
  });
});
it('orders later groups by payable date and id even without a payout, excluding refunds', async () => {
  const { api, coach, other, pay, operator, batch } = await setupRewardBatch();
  const { body: referrer } = await api.get(me).set(coach).expect(200);
  await api.post(codePath).set(other).send({ code: referrer.code }).expect(200);
  const early = await pay(other);
  vi.setSystemTime(new Date('2027-01-12T03:00Z'));
  const next = await pay(auth(signToken(ids.coach, 'coach')));
  const renewal = await pay(auth(signToken(ids.otherCoach, 'coach')), 'renew');
  const { body } = await batch();
  expect(body).toMatchObject({
    groups: [],
    laterCents: 11225,
    laterGroups: [
      {
        referrer: { id: ids.coach },
        payout: null,
        hasAttention: false,
        totalCents: 7633,
        rewards: [
          { orderId: early, payableOn: '2027-01-20' },
          { orderId: renewal, payableOn: '2027-01-27' },
        ],
      },
      {
        referrer: { id: ids.trainee },
        payout: details,
        totalCents: 3592,
        rewards: [{ orderId: next, payableOn: '2027-01-27' }],
      },
    ],
  });
  await api.post(refund(early)).set(operator()).send({ note: 'refund' }).expect(200);
  const after = await batch();
  const [coachGroup, studentGroup] = body.laterGroups;
  const remaining = [String(coachGroup.rewards[1].id), String(studentGroup.rewards[0].id)].sort();
  expect(after.body).toMatchObject({
    groups: [],
    laterCents: 7633,
    laterGroups: remaining.map((id) => ({ rewards: [{ id, status: 'pending' }] })),
  });
});
it('batches due rewards, exports safe CSV, marks atomically and prioritizes attention after refund', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-05T03:00Z'));
  const ctx = setup();
  const { api, coach, student, accept, db, other } = ctx;
  await accept();
  await accept(other);
  const first = await api.post(orders).set(coach).send(open).expect(201);
  await api.post(simulate(first.body.orderId)).set(coach).expect(200);
  const second = await api.post(orders).set(other).send(open).expect(201);
  await api.post(simulate(second.body.orderId)).set(other).expect(200);
  const { operator, batch, exportCsv, mark } = rewardAdmin(api);
  const reject = { error: 'REWARD_NOT_PAYABLE' };
  await api.get(rewards).set(student).expect(403);
  const owner = await api.get(me).set(student).expect(200);
  const [a, b] = owner.body.rewards.map((r: { id: string }) => r.id).sort() as [string, string];
  expect((await batch()).body).toMatchObject({
    batchDate: '2027-01-06',
    groups: [],
    quota: { used: 2, total: 20 },
    laterCents: 7184,
    laterGroups: [{ payout: null, totalCents: 7184, rewards: [{ id: a }, { id: b }] }],
  });
  await mark([a]).expect(409, reject);
  vi.setSystemTime(new Date('2027-01-19T03:00Z'));
  expect((await batch()).body).toMatchObject({
    batchDate: '2027-01-20',
    dueCents: 0,
    payeeCount: 0,
    groups: [{ payout: null, totalCents: 7184 }],
  });
  await mark([a]).expect(409, reject);
  const h = auth(signToken(ids.trainee, 'coached_student'));
  const part = await begin({ ...ctx, student: h });
  await api
    .put(payout)
    .set(h)
    .send({ type: 'alipay', realName: '=fixture,"x"', upload: part })
    .expect(204);
  const ready = await batch();
  expect(ready.body).toMatchObject({
    dueCents: 7184,
    payeeCount: 1,
    groups: [
      {
        referrer: { id: ids.trainee, role: 'coached_student', displayName: 'fixture' },
        payout: { type: 'alipay', realName: '=fixture,"x"' },
        hasAttention: false,
      },
    ],
  });
  const csv = await exportCsv()
    .expect('Content-Type', /text\/csv; charset=utf-8/)
    .expect('Content-Disposition', /2027-01-20/);
  expect(csv.text.startsWith('\uFEFF')).toBe(true);
  expect(csv.text).toContain(`"'=fixture,""x"""`);
  expect(csv.text).toContain('359.20');
  expect(csv.text).toContain(',支付宝,');
  const replacement = await begin({ ...ctx, student: h });
  await api
    .put(payout)
    .set(h)
    .send({ ...details, upload: replacement })
    .expect(204);
  const updated = await exportCsv();
  expect(updated.text).toContain(',微信,');
  await mark([a, b], ids.coach).expect(409, reject);
  await mark([a, randomUUID()]).expect(409, reject);
  await mark([a, b]).expect(204);
  await mark([a]).expect(409, reject);
  expect((await batch()).body).toMatchObject({
    dueCents: 0,
    payeeCount: 0,
    groups: [{ totalCents: 7184 }],
  });
  expect((await exportCsv()).text).not.toContain('fixture');
  await api.post(refund(first.body.orderId)).set(operator()).send({ note: 'refund' }).expect(200);
  expect((await batch()).body.groups[0].hasAttention).toBe(true);
  expect((await api.get(me).set(h)).body).toMatchObject({
    totals: { paidCents: 7184, pendingCents: 0 },
    rewards: [{ status: 'paid' }, { status: 'paid' }],
  });
  expect(
    (
      await db
        .selectFrom('referral_rewards')
        .select('paid_by')
        .where('status', '=', 'needs_attention')
        .executeTakeFirst()
    )?.paid_by,
  ).toBe(adminId);
  vi.setSystemTime(new Date('2027-01-21T03:00Z'));
  expect((await batch()).body.groups[0].rewards).toMatchObject([{ status: 'needs_attention' }]);
});
it('detaches a deleted student without removing a discount or erasing the admin ledger', async () => {
  const { api, student, admin, coach, db, accept } = setup();
  await accept();
  const first = await api.post(orders).set(coach).send(open).expect(201);
  await api.post(simulate(first.body.orderId)).set(coach).expect(200);
  await db.updateTable('referral_rewards').set({ payable_on: '2020-01-01' }).execute();
  await api.delete('/me').set(student).expect(204);
  const second = await api
    .post(orders)
    .set(coach)
    .send({ ...open, kind: 'renew' })
    .expect(201);
  expect(second.body.payableCents).toBe(40410);
  await api.post(simulate(second.body.orderId)).set(coach).expect(200);
  expect((await api.get(rewards).set(admin).expect(200)).body).toMatchObject({
    groups: [{ referrer: { id: null }, payout: null, totalCents: 3592 }],
    dueCents: 0,
  });
});

it('removes completed uploads when HEAD fails or the owner deletes their account during upload', async () => {
  const ctx = setup();
  const { api, student, oss } = ctx;
  const first = await begin(ctx);
  oss.headObject.mockRejectedValueOnce(new Error('fixture failure'));
  await api
    .put(payout)
    .set(student)
    .send({ ...details, upload: first })
    .expect(503);
  expect(oss.deleteObject).toHaveBeenCalledWith(first.objectKey);
  const second = await begin(ctx);
  oss.headObject.mockImplementationOnce(async () => {
    await api.delete('/me').set(student).expect(204);
    return { sizeBytes: 100 };
  });
  await api
    .put(payout)
    .set(student)
    .send({ ...details, upload: second })
    .expect(401);
  expect(oss.deleteObject).toHaveBeenCalledWith(second.objectKey);
});
it('rate limits uploads per owner', async () => {
  const { api, student, coach } = setup();
  const post = (h: Record<string, string>) =>
    api.post(upload).set(h).send({ contentType: 'image/jpeg', sizeBytes: 1 });
  for (let i = 0; i < 10; i++) await post(student).expect(200);
  await post(student).expect(429);
  await post(coach).expect(200);
});

it('rechecks free days at settlement and keeps the paid renewal chain intact', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-01-20T15:55Z'));
  const { api, db, coach } = setup({ VIP_KEEP_FREE_DAYS: true });
  await db
    .updateTable('coach_entitlements')
    .set({ trial_until: '2027-01-20' })
    .where('coach_user_id', '=', ids.coach)
    .execute();
  const first = await api
    .post(orders)
    .set(coach)
    .send({ ...open, tier: 'starter' })
    .expect(201);
  vi.setSystemTime(new Date('2027-01-20T16:01Z'));
  await api.post(simulate(first.body.orderId)).set(coach).expect(200);
  expect((await api.get('/coach/entitlement').set(coach)).body.until).toBe('2027-02-21');
  const renewal = await api
    .post(orders)
    .set(coach)
    .send({ ...open, tier: 'starter', kind: 'renew' })
    .expect(201);
  await api.post(simulate(renewal.body.orderId)).set(coach).expect(200);
  const q = await api.post(quote).set(coach).send({ kind: 'upgrade', tier: 'senior' }).expect(200);
  expect(q.body).toMatchObject({ nth: 3, creditCents: 49800, payableCents: 30100 });
});
it('counts a first upgrade and a following renewal for discounts and rewards', async () => {
  const { api, db, coach, student, accept } = setup();
  await accept();
  await db
    .updateTable('coach_entitlements')
    .set({ vip_tier: 'starter', vip_until: '2099-02-01', vip_student_limit: 10 })
    .where('coach_user_id', '=', ids.coach)
    .execute();
  const first = await api
    .post(orders)
    .set(coach)
    .send({ ...open, kind: 'upgrade' })
    .expect(201);
  expect(first.body).toMatchObject({ referralPercentOff: 20, payableCents: 16000 });
  await api.post(simulate(first.body.orderId)).set(coach).expect(200);
  const second = await api
    .post(orders)
    .set(coach)
    .send({ ...open, kind: 'renew' })
    .expect(201);
  expect(second.body).toMatchObject({ nth: 2, referralPercentOff: 10, payableCents: 40410 });
  await api.post(simulate(second.body.orderId)).set(coach).expect(200);
  expect((await api.get(me).set(student)).body.totals.pendingCents).toBe(5641);
});

it('uses database time for reserving, counting and settling first discounts despite app clock drift', async () => {
  const time = Date.now() - 3600000;
  let dbNow = time;
  const { api, coach, other, accept, settings } = setup(
    { REFERRAL_QUOTA: 1 },
    () => new Date(dbNow),
  );
  await accept();
  await accept(other);
  const order = await api.post(orders).set(coach).send(open).expect(201);
  expect(Date.parse(order.body.expiresAt)).toBe(time + 900000);
  dbNow += 899999;
  expect((await api.post(quote).set(other).send(growth)).body.quotaLeft).toBe(0);
  await api
    .get(orders + '/' + String(order.body.orderId))
    .set(coach)
    .expect(200)
    .expect((res) => {
      expect(res.body.status).toBe('pending');
    });
  settings.REFERRAL_QUOTA = 0;
  await api
    .post(simulate(order.body.orderId))
    .set(coach)
    .expect(200, { status: 'paid', needsRefund: false });
});
it('flags a discounted renewal if its first payment was refunded after checkout', async () => {
  const { api, coach, admin, student, accept } = setup();
  await accept();
  const first = await api.post(orders).set(coach).send(open).expect(201);
  await api.post(simulate(first.body.orderId)).set(coach).expect(200);
  const next = await api
    .post(orders)
    .set(coach)
    .send({ ...open, kind: 'renew' })
    .expect(201);
  expect(next.body.referralPercentOff).toBe(10);
  await api.post(refund(first.body.orderId)).set(admin).send({ note: 'refund' }).expect(200);
  const before = await api.get('/coach/entitlement').set(coach).expect(200);
  await api
    .post(simulate(next.body.orderId))
    .set(coach)
    .expect(200, { status: 'paid', needsRefund: true });
  expect((await api.get('/coach/entitlement').set(coach)).body).toEqual(before.body);
  expect((await api.get(me).set(student)).body.rewards).toEqual([
    expect.objectContaining({ status: 'voided' }),
  ]);
});
it('rejects control characters in payout names before completing the upload', async () => {
  const ctx = setup();
  const part = await begin(ctx);
  for (const realName of ['x\u0000y', '\nx', 'x\t', 'x\u0085y']) {
    await ctx.api
      .put(payout)
      .set(ctx.student)
      .send({ ...details, realName, upload: part })
      .expect(422, { error: 'VALIDATION_FAILED' });
  }
  expect(ctx.oss.completeMultipartUpload).not.toHaveBeenCalled();
});
it('deletes a new payout image if saving the payout fails', async () => {
  const ctx = setup();
  const part = await begin(ctx);
  await sql
    .raw("ALTER TABLE referral_payouts ADD CONSTRAINT fixture_write CHECK (real_name <> 'reject')")
    .execute(ctx.db);
  await ctx.api
    .put(payout)
    .set(ctx.student)
    .send({ ...details, realName: 'reject', upload: part })
    .expect(503);
  expect(ctx.oss.deleteObject).toHaveBeenCalledWith(part.objectKey);
  expect((await ctx.api.get(payout).set(ctx.student)).body).toBeNull();
});
it('rejects a coupon colliding with an issued referral code even after shutdown', async () => {
  const { api, admin, student, settings } = setup();
  const { body } = await api.get(me).set(student).expect(200);
  settings.REFERRAL_ENABLED = false;
  await api
    .post('/admin/vip/coupons')
    .set(admin)
    .send({ code: body.code, percent_off: 20, valid_from: '2020-01-01', valid_until: '2099-01-01' })
    .expect(409, { error: 'COUPON_EXISTS' });
  expect((await api.get('/admin/vip/coupons').set(admin)).body.coupons).toEqual([]);
});
it.each([
  ['image/jpeg', png],
  ['image/png', jpeg],
  ['image/png', [137, 80, 78, 71, 13, 10, 26, 0]],
  ['image/jpeg', [255, 216, 0]],
  ['image/png', [1, 2]],
] as const)('checks actual bytes against the %s payout extension (%j)', async (mime, bytes) => {
  const ctx = setup();
  const part = await begin(ctx, mime);
  ctx.fetchImage.mockResolvedValueOnce(new Response(Uint8Array.from(bytes), { status: 206 }));
  await ctx.api
    .put(payout)
    .set(ctx.student)
    .send({ ...details, upload: part })
    .expect(422, { error: 'INVALID_UPLOAD' });
  expect(ctx.oss.signGetUrl).toHaveBeenCalledWith(part.objectKey, 60);
  expect(ctx.fetchImage).toHaveBeenCalledWith(
    'https://private.invalid/' + part.objectKey,
    expect.objectContaining({ headers: { Range: 'bytes=0-7' } }),
  );
  expect(ctx.oss.deleteObject).toHaveBeenCalledWith(part.objectKey);
  expect((await ctx.api.get(payout).set(ctx.student)).body).toBeNull();
});
it('removes the new image when the private range read fails and preserves the saved image', async () => {
  const ctx = setup();
  const original = await begin(ctx);
  const save = (part: typeof original) =>
    ctx.api
      .put(payout)
      .set(ctx.student)
      .send({ ...details, upload: part });
  await save(original).expect(204);
  ctx.fetchImage
    .mockRejectedValueOnce(new Error('https://private.invalid/secret'))
    .mockResolvedValueOnce(new Response(null, { status: 403 }));
  for (let i = 0; i < 2; i++) {
    const failed = await begin(ctx, 'image/png');
    await save(failed).expect(503, { error: 'VIP_SERVICE_UNAVAILABLE' });
    expect(ctx.oss.deleteObject).toHaveBeenCalledWith(failed.objectKey);
  }
  expect(ctx.oss.deleteObject).not.toHaveBeenCalledWith(original.objectKey);
  expect(ctx.lines.join('')).not.toContain('private.invalid');
});
it('keeps the old checkout closed when a coupon is disabled during channel close', async () => {
  const channel = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', channel);
  const { api, coach, admin, accept, mem } = setup({
    ...live,
    ...config,
    PAYMENT_PROVIDER: 'live',
    REFERRAL_ENABLED: true,
  });
  await accept();
  const coupon = await api
    .post('/admin/vip/coupons')
    .set(admin)
    .send({ code: 'SAVE', percent_off: 20, valid_from: '2020-01-01', valid_until: '2099-01-01' })
    .expect(201);
  const raw = JSON.stringify({ code_url: 'weixin://fixture' });
  channel.mockResolvedValueOnce(new Response(raw, { headers: wxHeaders(raw) }));
  const old = await api.post(orders).set(coach).send(open).expect(201);
  channel
    .mockImplementationOnce((url) => {
      if (typeof url !== 'string') throw new Error('Expected channel URL');
      const state = JSON.stringify({
        trade_state: 'NOTPAY',
        mchid: 'test-mch',
        appid: 'test-app',
        out_trade_no: new URL(url).pathname.split('/').at(-1),
      });
      return Promise.resolve(new Response(state, { headers: wxHeaders(state) }));
    })
    .mockImplementationOnce(async () => {
      await api
        .post('/admin/vip/coupons/' + String(coupon.body.id) + '/disable')
        .set(admin)
        .expect(200);
      // pg-mem otherwise ignores rollbacks. Snapshot only after the independent admin write.
      const snapshot = mem.backup();
      mem.public.interceptQueries((query) => {
        if (query.toLowerCase() === 'rollback') snapshot.restore();
        return null;
      });
      return new Response(null, { status: 204, headers: wxHeaders('') });
    });
  const response = await api
    .post(orders)
    .set(coach)
    .send({ ...open, coupon: 'SAVE' })
    .expect(422);
  expect(response.body.error).toBe('INVALID_COUPON');
  const listing = await api.get('/admin/vip/orders').set(admin).expect(200);
  expect(listing.body.orders).toMatchObject([{ id: old.body.orderId, status: 'closed' }]);
});
it.each([
  ['coach', '🚀fixture'],
  ['student', 'fixture'],
  ['legacy student', null],
] as const)(
  'returns the same referrer name for a %s on lookup and claim',
  async (source, referrerName) => {
    const { api, student, coach, other, db } = setup();
    if (source === 'legacy student')
      await db.deleteFrom('student_profiles').where('user_id', '=', ids.trainee).execute();
    const { body } = await api
      .get(me)
      .set(source === 'coach' ? coach : student)
      .expect(200);
    const lookup = await api.get('/public/referral/' + String(body.code)).expect(200);
    expect(lookup.body).toMatchObject({ valid: true, referrerName });
    await api
      .post(codePath)
      .set(other)
      .send({ code: body.code })
      .expect(200, { type: 'referral', referrerName });
  },
);

it('shows the anonymous campaign quota on both paths and hides it when disabled', async () => {
  const { api, accept, coach, student, settings } = setup({ REFERRAL_QUOTA: 2 });
  const campaign = '/public/referral';
  await api
    .get(campaign)
    .expect('Cache-Control', 'no-store')
    .expect(200, {
      enabled: true,
      quota: { total: 2, left: 2 },
    });
  await accept();
  const order = await api.post(orders).set(coach).send(open).expect(201);
  const account = await api.get(me).set(student).expect(200);
  expect(account.body.quota).toEqual({ total: 2, left: 1 });
  await api
    .get(campaign + '/')
    .expect('Cache-Control', 'no-store')
    .expect(200, {
      enabled: true,
      quota: account.body.quota,
    });
  await api.post(simulate(order.body.orderId)).set(coach).expect(200);
  await api.get(campaign).expect(200, { enabled: true, quota: { total: 2, left: 1 } });
  settings.REFERRAL_QUOTA = 0;
  await api.get(campaign).expect(200, { enabled: true, quota: { total: 0, left: 0 } });
  settings.REFERRAL_ENABLED = false;
  await api
    .get(campaign)
    .expect('Cache-Control', 'no-store')
    .expect(200, { enabled: false, quota: null });
});

it('shares the public referral rate limit across campaign and code lookups without caching', async () => {
  const { api } = setup({ REFERRAL_ENABLED: false });
  await api.get('/public/referral/AB23CD').expect(200);
  for (let i = 0; i < 59; i++) await api.get('/public/referral').expect(200);
  await api
    .get('/public/referral/')
    .expect(429, { error: 'rate_limited' })
    .expect('Cache-Control', 'no-store');
});

it.each([me, '/referral', '/r/AB23CD'])(
  'serves the bundled index on anonymous HTML navigation to %s',
  async (path) => {
    const { api } = setup();
    const page = await api
      .get(path)
      .set('Accept', 'text/html,application/xhtml+xml,*/*;q=0.8')
      .expect(200)
      .expect('Content-Type', /text\/html/);
    expect(page.text).toContain('<div id="root"></div>');
  },
);

const browser = { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
function shared(html: string) {
  const meta = (attribute: string) =>
    new RegExp(`<meta ${attribute} content="([^"]*)">`).exec(html)?.[1];
  const title = /<title>(.*?)<\/title>/s.exec(html)?.[1];
  const description = meta('name="description"');
  expect([meta('property="og:title"'), meta('property="og:description"')]).toEqual([
    title,
    description,
  ]);
  expect(html.match(/<title>/g)).toHaveLength(1);
  return { title, description };
}
const trialCard = {
  title: '带学员练力量举，首月免费',
  description: '首月免费，之后原价',
};
it.each(['/referral', '/referral/me'])('shares the campaign from %s', async (path) => {
  const on = await setup().api.get(path).set(browser).expect(200);
  expect(shared(on.text)).toEqual({
    title: '教练享专属折扣，你享现金返现',
    description: '教练首次付费起，连续 3 次付费，你每次得实付金额的 10% 返现',
  });
  const off = await setup({ REFERRAL_ENABLED: false }).api.get(path).set(browser).expect(200);
  expect(shared(off.text).title).toBe('MeetPR');
  expect(off.text).not.toMatch(/折|10%|返现/);
});
it('shares a referral link with the escaped referrer name while places remain', async () => {
  const { api, coach, mem } = setup();
  const name = `阿<b>"凯"$&'`;
  mem.public.none(
    `update coach_profiles set display_name='${name.replaceAll("'", "''")}' where user_id='${ids.coach}'`,
  );
  const code = String((await api.get(me).set(coach)).body.code);
  const page = await api
    .get('/r/' + code.toLowerCase())
    .set(browser)
    .expect(200);
  expect(shared(page.text)).toEqual({
    title: '阿&lt;b&gt;&quot;凯&quot;$&amp;&#39; 推荐你用 MeetPR',
    description: '首月免费，次月 8 折，第三个月 9 折',
  });
  expect(page.text).toContain('<div id="root"></div>');
  mem.public.none(`delete from coach_profiles where user_id='${ids.coach}'`);
  const unnamed = await api
    .get('/r/' + code)
    .set(browser)
    .expect(200);
  expect(shared(unnamed.text).title).toBe('你的朋友 推荐你用 MeetPR');
});
it('promises no discount on a full, unknown or closed referral link', async () => {
  const full = setup({ REFERRAL_QUOTA: 0 });
  const code = String((await full.api.get(me).set(full.coach)).body.code);
  const page = await full.api
    .get('/r/' + code)
    .set(browser)
    .expect(200);
  expect(shared(page.text)).toEqual({
    title: trialCard.title,
    description: '🚀fixture 推荐你用 MeetPR',
  });
  const unknown = await setup().api.get('/r/ZZZZZZ').set(browser).expect(200);
  expect(shared(unknown.text)).toEqual(trialCard);
  const closed = setup({ REFERRAL_ENABLED: false });
  expect(
    shared(
      (
        await closed.api
          .get('/r/' + code)
          .set(browser)
          .expect(200)
      ).text,
    ),
  ).toEqual(trialCard);
});
it('still serves the page when its share details cannot be read', async () => {
  const { api, mem } = setup();
  mem.public.none('alter table referral_codes rename to unavailable');
  const page = await api.get('/r/AB23CD').set(browser).expect(200);
  expect(page.text).toBe(readFileSync('web/index.html', 'utf8'));
});

it.each(['*/*', 'application/json', 'application/json, text/html;q=0.5'])(
  'protects the referral JSON API for %s and merges Vary',
  async (accept) => {
    const { api, student } = setup({ CORS_ORIGIN: 'https://example.invalid' });
    const get = () => api.get(me).set('Origin', 'https://example.invalid').set('Accept', accept);
    const anonymous = await get().expect(401, { error: 'AUTH_INVALID_TOKEN' });
    const account = await get()
      .set(student)
      .expect(200)
      .expect('Content-Type', /application\/json/)
      .expect('Cache-Control', 'no-store');
    expect(account.body).toMatchObject({
      enabled: true,
      code: expect.any(String),
      quota: { total: 20, left: 20 },
    });
    for (const response of [anonymous, account]) {
      expect(response.headers.vary?.split(/,\s*/)).toEqual(
        expect.arrayContaining(['Origin', 'Accept']),
      );
    }
  },
);

it('only bypasses referral authentication for GET when HTML is preferred', async () => {
  const { api, student } = setup();
  const page = await api
    .get(me)
    .set(student)
    .set('Accept', 'application/json;q=0.2, text/html')
    .expect(200);
  expect(page.text).toContain('<div id="root"></div>');
  await api.get(payout).set('Accept', 'text/html').expect(401);
  await api.post(me).set('Accept', 'text/html').expect(401);
  await api.head(me).set('Accept', 'text/html').expect(401);
});
