import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pino from 'pino';
import { expect, it, vi } from 'vitest';
import { createPool } from '../src/db/pool';
import { createDb } from '../src/db/kysely';
import { createApp } from '../src/app';
import { auth, signToken, ids, config } from './helpers/studentActions';
import { supertestApp } from './helpers/supertest';
import { config as live, wxHeaders, wxNotice } from './helpers/vip-channels';

it.skipIf(process.env.SPEC099_TEST_POSTGRES !== '1')(
  'preserves old rows, serializes the last place, notifications and payouts, then detaches a deleted student',
  async () => {
    const url = new URL(process.env.DATABASE_URL ?? '');
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.search)
      throw new Error('Local PostgreSQL only, without overrides');
    const schema = 'ref099_' + randomUUID().replaceAll('-', '');
    const pool = createPool(url.href, {
      options: '-c search_path=' + schema + ' -c lock_timeout=3000',
      max: 8,
    });
    const db = createDb(pool);
    const client = await pool.connect();
    const migrate = (name: string) =>
      client.query(readFileSync('db/migrations/' + name + '.sql', 'utf8'));
    const admin = randomUUID();
    let created = false;
    try {
      await client.query('CREATE SCHEMA ' + schema);
      created = true;
      await migrate('0001-init-users');
      await client.query(`ALTER TABLE users DROP CONSTRAINT users_role_check, ADD COLUMN suspended_at timestamptz;
 CREATE TABLE bind_requests(coach_id uuid,status text);
 CREATE TABLE user_identities(user_id uuid,provider text,apple_refresh_token text);
 CREATE TABLE coach_profiles(user_id uuid, display_name text);
 CREATE TABLE student_profiles(user_id uuid, display_name text);`);
      for (const [id, role] of [
        [ids.coach, 'coach'],
        [ids.otherCoach, 'coach'],
        [ids.trainee, 'coached_student'],
        [admin, 'admin'],
      ]) {
        await client.query(
          "insert into users(id,phone,role,password_hash) values ($1,$2,$3,'unused')",
          [id, id, role],
        );
      }
      await migrate('0095-coach-entitlements');
      await migrate('0097-vip-payments');
      await migrate('0107-security-assessment-hardening');
      const old = randomUUID();
      await client.query(
        "insert into users(id,phone,role,password_hash) values ($1,'fixture','coach','unused')",
        [old],
      );
      await client.query(
        "insert into vip_coupons(code,percent_off,valid_from,valid_until) values ('SAVE',20,current_date,current_date)",
      );
      const insert = `insert into vip_orders(out_trade_no,coach_user_id,kind,tier,list_cents,credit_cents,coupon_id,discount_cents,payable_cents,channel,provider,status,expires_at)
 select $1,$2,'open','growth',44900,0,id,8980,$3,'wechat','live',$4,now()+interval '10 min' from vip_coupons`;
      for (const status of ['paid', 'refunded', 'closed', 'pending'])
        await client.query(insert, [status, old, 35920, status]);
      await client.query(
        "insert into vip_coupon_redemptions select coupon_id,coach_user_id,id from vip_orders where status='paid'",
      );
      const snapshot = async () =>
        Promise.all(
          ['vip_orders', 'vip_coupons', 'vip_coupon_redemptions'].map(
            async (t) =>
              (await client.query('select * from ' + t + ' order by 1')).rows as Record<
                string,
                unknown
              >[],
          ),
        );
      const before = await snapshot();
      // An old checkout has read its pending order and will update it before commit.
      // 0116 must wait for ACCESS EXCLUSIVE directly, without first owning an FK lock.
      const writer = await pool.connect();
      try {
        await writer.query('BEGIN');
        await writer.query("SELECT id FROM vip_orders WHERE status='pending'");
        const started = performance.now();
        const migrating = migrate('0116-referral-rebate').then(
          () => null,
          (error: unknown) => error,
        );
        await expect
          .poll(
            async () =>
              (
                await writer.query<{ mode: string; granted: boolean }>(
                  "SELECT mode, granted FROM pg_locks WHERE relation='vip_orders'::regclass AND pid<>pg_backend_pid() AND locktype='relation'",
                )
              ).rows,
          )
          .toEqual([{ mode: 'AccessExclusiveLock', granted: false }]);
        await writer.query("UPDATE vip_orders SET superseded=false WHERE status='pending'");
        expect(await migrating).toMatchObject({ code: '55P03' });
        // 0116 overrides the fixture's 3s session timeout for this transaction only.
        expect(performance.now() - started).toBeGreaterThanOrEqual(4900);
        await client.query('ROLLBACK');
        expect((await client.query("SELECT to_regclass('referral_codes') AS codes")).rows).toEqual([
          { codes: null },
        ]);
      } finally {
        await writer.query('ROLLBACK');
        writer.release();
      }
      await migrate('0116-referral-rebate');
      const after = await snapshot();
      for (const row of after[0] ?? []) {
        expect(row).toMatchObject({ referral_discount_cents: 0, referral_percent_off: null });
        delete row.referral_discount_cents;
        delete row.referral_percent_off;
      }
      expect(after).toEqual(before);
      await client.query(insert, ['legacy', old, 35920, 'closed']);
      await expect(client.query(insert, ['bad', old, 35921, 'closed'])).rejects.toMatchObject({
        code: '23514',
      });
      const raw = JSON.stringify({ code_url: 'weixin://fixture' });
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname;
        if (init.method === 'GET') {
          const state = JSON.stringify({
            trade_state: 'NOTPAY',
            mchid: 'test-mch',
            appid: 'test-app',
            out_trade_no: path.split('/').at(-1),
          });
          return new Response(state, { headers: wxHeaders(state) });
        }
        if (path.endsWith('/close')) {
          await client.query(
            "UPDATE vip_coupons SET disabled_at=clock_timestamp() WHERE code='SAVE'",
          );
          return new Response(null, { status: 204, headers: wxHeaders('') });
        }
        return new Response(raw, { headers: wxHeaders(raw) });
      });
      const settings = {
        ...live,
        ...config,
        REFERRAL_ENABLED: true,
        REFERRAL_QUOTA: 1,
        PAYMENT_PROVIDER: 'live' as const,
      };
      const api = supertestApp(
        createApp({
          db,
          logger: pino({ level: 'silent' }),
          config: settings,
        }),
      );
      const student = auth(signToken(ids.trainee, 'coached_student'));
      const operator = auth(signToken(admin, 'admin'));
      const { body } = await api.get('/referral/me').set(student).expect(200);
      const coaches = [ids.coach, ids.otherCoach].map((id) => auth(signToken(id, 'coach')));
      for (const h of coaches)
        await api.post('/coach/vip/code').set(h).send({ code: body.code }).expect(200);
      // A checkout waiting on its channel holds this lock. Quotes must still return.
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [ids.coach]);
      const preview = await api
        .post('/coach/vip/quote')
        .set(auth(signToken(ids.coach, 'coach')))
        .send({ kind: 'open', tier: 'growth' })
        .expect(200);
      expect(preview.body.payableCents).toBe(35920);
      await client.query('COMMIT');
      // A concurrent reward referencing either coach holds KEY SHARE on its recipient.
      // Checkout must still be able to lock each purchaser and finish.
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id IN ($1,$2) FOR KEY SHARE', [
        ids.coach,
        ids.otherCoach,
      ]);
      const results = await Promise.all(
        coaches.map((h) =>
          api
            .post('/coach/vip/orders')
            .set(h)
            .send({ kind: 'open', tier: 'growth', channel: 'wechat', expectedPayableCents: 35920 }),
        ),
      );
      await client.query('COMMIT');
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(results.find((r) => r.status === 409)?.body.error).toBe('QUOTE_CHANGED');
      const orders = await db
        .selectFrom('vip_orders')
        .selectAll()
        .where('referral_percent_off', '=', 20)
        .execute();
      expect(orders).toHaveLength(1);
      const notice = wxNotice(String(orders[0]?.out_trade_no), 35920);
      const notify = () =>
        api
          .post('/payments/wechat/notify')
          .set(notice.headers)
          .type('json')
          .send(notice.body)
          .expect(204);
      await Promise.all([notify(), notify()]);
      const rewards = await db.selectFrom('referral_rewards').selectAll().execute();
      expect(rewards).toHaveLength(1);
      await client.query('update referral_rewards set payable_on=current_date - 1');
      await client.query(
        "insert into referral_payouts(user_id,type,object_key,real_name) values ($1,'wechat','fixture','fixture')",
        [ids.trainee],
      );
      // A concurrent paid_by FK holds KEY SHARE on an admin saving their own payout.
      await client.query(
        "insert into referral_payouts(user_id,type,object_key,real_name) values ($1,'wechat','operator','fixture')",
        [admin],
      );
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id=$1 FOR KEY SHARE', [admin]);
      await api
        .put('/referral/payout')
        .set(operator)
        .send({ type: 'wechat', realName: 'updated' })
        .expect(204);
      await client.query('COMMIT');
      const mark = () =>
        api
          .post('/admin/referral/rewards/mark-paid')
          .set(operator)
          .send({ referrerUserId: ids.trainee, rewardIds: [rewards[0]?.id] });
      expect((await Promise.all([mark(), mark()])).map((r) => r.status).sort()).toEqual([204, 409]);
      await api.delete('/me').set(student).expect(204);
      expect((await client.query('select referrer_user_id from referrals')).rows).toEqual([
        { referrer_user_id: null },
        { referrer_user_id: null },
      ]);
      expect(
        (await client.query('select status,paid_by,referrer_user_id from referral_rewards')).rows,
      ).toEqual([{ status: 'paid', paid_by: admin, referrer_user_id: null }]);

      const waitForBlockedPayment = async () => {
        await expect
          .poll(
            async () =>
              (
                await client.query<{ blocked: boolean }>(
                  'SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS blocked',
                )
              ).rows[0]?.blocked,
            { timeout: 2000 },
          )
          .toBe(true);
      };
      const addAccount = async (role: 'coach' | 'coached_student') => {
        const id = randomUUID();
        await client.query(
          "INSERT INTO users(id,phone,role,password_hash) VALUES ($1,$2,$3,'unused')",
          [id, id, role],
        );
        return { id, headers: auth(signToken(id, role)) };
      };
      const checkout = async (headers: Record<string, string>, kind: 'open' | 'renew' = 'open') => {
        const res = await api
          .post('/coach/vip/orders')
          .set(headers)
          .send({ kind, tier: 'growth', channel: 'wechat' })
          .expect(201);
        return db
          .selectFrom('vip_orders')
          .selectAll()
          .where('id', '=', res.body.orderId)
          .executeTakeFirstOrThrow();
      };
      const pay = (order: { out_trade_no: string; payable_cents: number }) => {
        const n = wxNotice(order.out_trade_no, order.payable_cents);
        return api
          .post('/payments/wechat/notify')
          .set(n.headers)
          .type('json')
          .send(n.body)
          .then((r) => r.status);
      };
      const invite = async () => {
        const owner = await addAccount('coached_student');
        const buyer = await addAccount('coach');
        const code = await api.get('/referral/me').set(owner.headers).expect(200);
        await api
          .post('/coach/vip/code')
          .set(buyer.headers)
          .send({ code: code.body.code })
          .expect(200);
        return { owner, buyer };
      };
      // The old referrer is still visible to the payment transaction until deletion commits.
      settings.REFERRAL_QUOTA = 10;
      const { owner, buyer } = await invite();
      const opening = await checkout(buyer.headers);
      await client.query('BEGIN');
      await client.query('DELETE FROM users WHERE id=$1', [owner.id]);
      const settling = pay(opening);
      await waitForBlockedPayment();
      await client.query('COMMIT');
      expect(await settling).toBe(204);
      expect(
        (await client.query('SELECT status,needs_refund FROM vip_orders WHERE id=$1', [opening.id]))
          .rows,
      ).toEqual([{ status: 'paid', needs_refund: false }]);
      expect(
        (
          await client.query('SELECT vip_tier FROM coach_entitlements WHERE coach_user_id=$1', [
            buyer.id,
          ])
        ).rows,
      ).toEqual([{ vip_tier: 'growth' }]);
      expect(
        (await client.query('SELECT id FROM referral_rewards WHERE order_id=$1', [opening.id]))
          .rows,
      ).toEqual([]);

      // An instance with a fast clock must not release a still-live reservation.
      const skewed = await invite();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 3600000);
      const skewedHeaders = auth(signToken(skewed.buyer.id, 'coach'));
      const held = await checkout(skewedHeaders);
      expect(
        (
          await client.query(
            "SELECT expires_at BETWEEN clock_timestamp()+interval '14 minutes' AND clock_timestamp()+interval '16 minutes' AS valid FROM vip_orders WHERE id=$1",
            [held.id],
          )
        ).rows,
      ).toEqual([{ valid: true }]);
      vi.useRealTimers();
      // The reservation expires while the notification is queued on the global lock.
      await client.query(
        "UPDATE vip_orders SET expires_at=clock_timestamp()+interval '1 second' WHERE id=$1",
        [held.id],
      );
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(990116)');
      settings.REFERRAL_QUOTA = 0;
      const late = pay(held);
      await waitForBlockedPayment();
      await expect
        .poll(
          async () =>
            (
              await client.query<{ expired: boolean }>(
                'SELECT expires_at<=clock_timestamp() AS expired FROM vip_orders WHERE id=$1',
                [held.id],
              )
            ).rows[0]?.expired,
          { timeout: 2000 },
        )
        .toBe(true);
      await client.query('COMMIT');
      expect(await late).toBe(204);
      expect(
        (await client.query('SELECT needs_refund FROM vip_orders WHERE id=$1', [held.id])).rows,
      ).toEqual([{ needs_refund: true }]);
      settings.REFERRAL_QUOTA = 10;

      // Refund commits while the discounted renewal waits for its purchaser lock.
      const renewal = await invite();
      const original = await checkout(renewal.buyer.headers);
      expect(await pay(original)).toBe(204);
      const second = await checkout(renewal.buyer.headers, 'renew');
      expect(second.referral_percent_off).toBe(10);
      await client.query('BEGIN');
      await client.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [renewal.buyer.id]);
      await client.query(
        "UPDATE vip_orders SET status='refunded', refunded_at=clock_timestamp() WHERE id=$1",
        [original.id],
      );
      await client.query("UPDATE referral_rewards SET status='voided' WHERE order_id=$1", [
        original.id,
      ]);
      const renewing = pay(second);
      await waitForBlockedPayment();
      await client.query('COMMIT');
      expect(await renewing).toBe(204);
      expect(
        (
          await client.query('SELECT needs_refund,period_until FROM vip_orders WHERE id=$1', [
            second.id,
          ])
        ).rows,
      ).toEqual([{ needs_refund: true, period_until: null }]);
      expect(
        (await client.query('SELECT id FROM referral_rewards WHERE order_id=$1', [second.id])).rows,
      ).toEqual([]);

      // The channel closes the old order while an admin disables the replacement coupon.
      const replacement = await invite();
      const previous = await checkout(replacement.buyer.headers);
      expect(previous.referral_percent_off).toBe(20);
      await client.query(
        "UPDATE vip_coupons SET valid_from=current_date-1,valid_until=current_date+1 WHERE code='SAVE'",
      );
      const rejected = await api
        .post('/coach/vip/orders')
        .set(replacement.buyer.headers)
        .send({ kind: 'open', tier: 'growth', channel: 'wechat', coupon: 'SAVE' })
        .expect(422);
      expect(rejected.body.error).toBe('INVALID_COUPON');
      expect(
        (
          await client.query('SELECT id,status FROM vip_orders WHERE coach_user_id=$1', [
            replacement.buyer.id,
          ])
        ).rows,
      ).toEqual([{ id: previous.id, status: 'closed' }]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      await client.query('ROLLBACK');
      if (created) await client.query('DROP SCHEMA ' + schema + ' CASCADE');
      client.release();
      await db.destroy();
    }
  },
  35000,
);
