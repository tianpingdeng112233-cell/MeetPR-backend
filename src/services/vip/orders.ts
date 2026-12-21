import { randomUUID } from 'node:crypto';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { Config } from '../../config';
import type { Database, PayChannel, VipOrdersTable } from '../../db/types';
import type { Logger } from '../../logger';
import { normalizeDateOnly, utcDate, utcDateOnly } from '../../utils/date';
import {
  billingDay,
  boundStudents,
  changeEntitlement,
  entitlementRow,
  lockCoach,
  resolveEntitlement,
} from '../coach-entitlements';
import { createAlipay } from './alipay';
import { createWechat } from './wechat';
import { ChannelFailure, type Channel, type Receipt } from './channel';
import {
  paymentPeriod,
  quotePrice,
  renewalTierLocked,
  tiers,
  upgradeCredit,
  VipError,
  type PaidPeriod,
  type Selection,
  type Tier,
} from './pricing';

type DB = Kysely<Database>;
type Trx = Transaction<Database>;
type Order = Selectable<VipOrdersTable>;
export interface VipDeps {
  db: DB;
  config: Config;
  logger: Logger;
  fetchImpl?: typeof fetch;
}
const stub: Channel = {
  create(o) {
    return Promise.resolve({ wechatCodeUrl: 'weixin://stub/' + o.no });
  },
  close() {
    return Promise.resolve();
  },
  query() {
    return Promise.resolve('unpaid');
  },
};
const stubAlipay: Channel = {
  ...stub,
  create(o) {
    return Promise.resolve({
      alipayPayUrl: 'https://stub.invalid/' + o.no,
      alipayQrUrl: 'https://stub.invalid/qr/' + o.no,
    });
  },
};
const nullableDay = (day: string | null) => (day === null ? null : normalizeDateOnly(day));
// Orders retain their purchaser even if that account changes role later.
export function lockPurchaser(trx: Trx, id: string) {
  return trx
    .selectFrom('users')
    .select('role')
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirstOrThrow();
}
async function requireCoach(trx: Trx, id: string) {
  if (!(await lockCoach(trx, id))) throw new VipError('COACH_NOT_FOUND', 404);
}
async function couponUsage(db: DB, couponId: string, coach: string) {
  const usage = db.selectFrom('vip_coupon_redemptions').where('coupon_id', '=', couponId);
  const total = await usage.select((eb) => eb.fn.countAll().as('n')).executeTakeFirstOrThrow();
  const own = await usage.select('order_id').where('coach_user_id', '=', coach).executeTakeFirst();
  return { total: Number(total.n), own: Boolean(own) };
}

// Walk the paid chain ending at the current entitlement. Older, already exchanged
// periods cannot enter another upgrade after an upgrade starts a new chain.
async function periodsForCredit(db: DB, coach: string, tier: Tier, end: string, today: string) {
  const rows = await db
    .selectFrom('vip_orders')
    .select([
      'kind',
      'tier',
      'status',
      'quoted_vip_tier',
      'period_start',
      'period_until',
      'payable_cents',
    ])
    .where('coach_user_id', '=', coach)
    .where('status', 'in', ['paid', 'refunded'])
    .where('needs_refund', '=', false)
    .where('period_until', '>', today)
    .orderBy('period_until', 'desc')
    .orderBy('paid_at', 'desc')
    .execute();
  const periods: PaidPeriod[] = [];
  let cursor = end;
  let sourceTier: Tier = tier;
  for (const row of rows) {
    if (
      row.tier !== sourceTier ||
      !row.period_start ||
      !row.period_until ||
      normalizeDateOnly(row.period_until) !== cursor
    )
      continue;
    const start = normalizeDateOnly(row.period_start);
    periods.push({
      start,
      until: cursor,
      cents: row.status === 'refunded' ? 0 : row.payable_cents,
    });
    cursor = start;
    if (row.kind !== 'renew' || cursor <= today) return periods;
    if (row.quoted_vip_tier === 'custom') return periods;
    sourceTier = row.quoted_vip_tier ?? sourceTier;
  }
  // Manual 074 grants have no stored purchase start. Use the calendar month
  // ending at the first unmatched boundary, clamping its day to month end.
  if (cursor > today) {
    const dt = utcDate(cursor);
    const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), 0)).getUTCDate();
    dt.setUTCMonth(dt.getUTCMonth() - 1, Math.min(dt.getUTCDate(), lastDay));
    periods.push({ start: utcDateOnly(dt), until: cursor, cents: tiers[sourceTier].cents });
  }
  return periods;
}
async function calculate(db: DB, coach: string, selection: Selection, today: string) {
  const row = await entitlementRow(db, coach);
  const current = row?.vip_tier ?? null,
    until = row?.vip_until ?? null;
  const coupon = selection.coupon
    ? await db
        .selectFrom('vip_coupons')
        .selectAll()
        .where('code', '=', selection.coupon)
        .executeTakeFirst()
    : undefined;
  if (selection.coupon) {
    if (
      !coupon ||
      coupon.disabled_at ||
      normalizeDateOnly(coupon.valid_from) > today ||
      normalizeDateOnly(coupon.valid_until) < today
    )
      throw new VipError('INVALID_COUPON');
    const usage = await couponUsage(db, coupon.id, coach);
    if (usage.own || (coupon.max_uses !== null && usage.total >= coupon.max_uses))
      throw new VipError('INVALID_COUPON');
  }
  const periods =
    selection.kind === 'upgrade' && current && current !== 'custom' && until
      ? await periodsForCredit(db, coach, current, until, today)
      : [];
  const bound = await boundStudents(db, coach);
  const { status } = resolveEntitlement(row, today, bound);
  const free = status === 'trial' || status === 'legacy_free';
  const quote = quotePrice(
    selection,
    today,
    free ? null : current,
    free ? null : until,
    bound,
    periods,
    coupon?.percent_off ?? 0,
  );
  return {
    quote: { ...quote, couponPercentOff: coupon?.percent_off ?? null },
    current,
    until,
    coupon,
  };
}
export function createVipOrders({ db, config, logger, fetchImpl = fetch }: VipDeps) {
  const mode = config.PAYMENT_PROVIDER ?? 'stub';
  const wx = mode === 'live' ? createWechat(config, fetchImpl) : undefined,
    ali = mode === 'live' ? createAlipay(config, fetchImpl) : undefined;
  function channel(order: Order): Channel {
    if (order.provider === 'stub') return order.channel === 'wechat' ? stub : stubAlipay;
    if (!wx || !ali) throw new VipError('PAYMENT_CHANNEL_UNAVAILABLE', 503);
    return order.channel === 'wechat' ? wx : ali;
  }

  async function callChannel<T>(
    order: Order,
    operation: 'query' | 'close' | 'create',
    call: (client: Channel) => Promise<T>,
  ): Promise<T> {
    try {
      return await call(channel(order));
    } catch (err) {
      logger.warn(
        {
          orderId: order.id,
          channel: order.channel,
          operation,
          reason: err instanceof ChannelFailure ? err.reason : 'invalid_channel_response',
          ...(err instanceof ChannelFailure && err.code ? { code: err.code } : {}),
        },
        'vip_channel_request_failed',
      );
      throw new VipError('PAYMENT_CHANNEL_UNAVAILABLE', 503);
    }
  }

  // Every writer holds the same coach lock, then (if applicable) the coupon lock.
  async function settle(trx: Trx, order: Order, r: Receipt, canFulfill = true) {
    if (order.out_trade_no !== r.no || order.payable_cents !== r.cents)
      throw new VipError('PAYMENT_MISMATCH', 409);
    if (order.status === 'paid' || order.status === 'refunded') {
      if (order.provider_txn_id !== r.txn) throw new VipError('PAYMENT_MISMATCH', 409);
      return order;
    }
    const coach = order.coach_user_id;
    const before = await entitlementRow(trx, coach);
    const paidDay = billingDay(r.paidAt);
    let needsRefund =
      !canFulfill ||
      order.superseded ||
      (before?.vip_tier ?? null) !== order.quoted_vip_tier ||
      (before?.vip_until ?? null) !== nullableDay(order.quoted_vip_until) ||
      renewalTierLocked(order, before?.vip_tier ?? null, before?.vip_until ?? null, paidDay) ||
      (await boundStudents(trx, coach)) > tiers[order.tier].limit;
    if (
      !needsRefund &&
      order.kind === 'upgrade' &&
      order.credit_cents > 0 &&
      before?.vip_tier &&
      before.vip_tier !== 'custom' &&
      before.vip_until
    ) {
      // A refund can remove monetary credit without changing the 074 entitlement.
      const quoteDay = billingDay(order.created_at);
      const periods = await periodsForCredit(
        trx,
        coach,
        before.vip_tier,
        before.vip_until,
        quoteDay,
      );
      const { creditCents } = upgradeCredit(quoteDay, periods, Infinity);
      needsRefund = creditCents < order.credit_cents;
    }
    if (order.coupon_id && !needsRefund) {
      const coupon = await trx
        .selectFrom('vip_coupons')
        .select('max_uses')
        .where('id', '=', order.coupon_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const use = await couponUsage(trx, order.coupon_id, coach);
      needsRefund = use.own || (coupon.max_uses !== null && use.total >= coupon.max_uses);
    }
    const period = paymentPeriod(order.kind, paidDay, before?.vip_until ?? null);
    const updated = await trx
      .updateTable('vip_orders')
      .set({
        status: 'paid',
        needs_refund: needsRefund,
        provider_txn_id: r.txn,
        paid_at: r.paidAt,
        period_start: needsRefund ? null : period.start,
        period_until: needsRefund ? null : period.until,
      })
      .where('id', '=', order.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    if (order.status === 'closed' || needsRefund)
      logger.warn({ orderId: order.id, needsRefund }, 'vip_late_or_unfulfillable_payment');
    if (!needsRefund) {
      await changeEntitlement(
        trx,
        coach,
        before,
        {
          vip_tier: order.tier,
          vip_student_limit: tiers[order.tier].limit,
          vip_until: period.until,
        },
        'payment',
        null,
        order.out_trade_no,
      );
      if (order.coupon_id)
        await trx
          .insertInto('vip_coupon_redemptions')
          .values({ coupon_id: order.coupon_id, coach_user_id: coach, order_id: order.id })
          .execute();
    }
    return updated;
  }
  async function refresh(trx: Trx, order: Order, close: boolean) {
    const state = await callChannel(order, 'query', (client) => client.query(order.out_trade_no));
    if (typeof state !== 'string') return settle(trx, order, state);
    if (state !== 'closed' && !close) return order;
    if (state === 'unpaid')
      await callChannel(order, 'close', (client) => client.close(order.out_trade_no));
    return trx
      .updateTable('vip_orders')
      .set({ status: 'closed' })
      .where('id', '=', order.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }
  async function own(trx: Trx, coach: string, id: string) {
    await requireCoach(trx, coach);
    const order = await trx
      .selectFrom('vip_orders')
      .selectAll()
      .where('id', '=', id)
      .where('coach_user_id', '=', coach)
      .executeTakeFirst();
    if (!order) throw new VipError('ORDER_NOT_FOUND', 404);
    return order;
  }
  return {
    wx,
    ali,
    async quote(coach: string, s: Selection) {
      return (await calculate(db, coach, s, billingDay())).quote;
    },
    async create(coach: string, s: Selection, pay: PayChannel) {
      const checkout = await db.transaction().execute(async (trx) => {
        await requireCoach(trx, coach);
        const now = new Date();
        const {
          quote: q,
          coupon,
          current,
          until,
        } = await calculate(trx, coach, s, billingDay(now));
        const old = await trx
          .selectFrom('vip_orders')
          .selectAll()
          .where('coach_user_id', '=', coach)
          .where('status', '=', 'pending')
          .executeTakeFirst();
        if (old && (await refresh(trx, old, true)).status === 'paid') return null;
        await trx
          .updateTable('vip_orders')
          .set({ superseded: true })
          .where('coach_user_id', '=', coach)
          .where('status', '=', 'closed')
          .where('superseded', '=', false)
          .execute();
        const order = await trx
          .insertInto('vip_orders')
          .values({
            coach_user_id: coach,
            out_trade_no: randomUUID().replaceAll('-', ''),
            kind: s.kind,
            tier: s.tier,
            channel: pay,
            created_at: now,
            provider: mode,
            status: 'pending',
            list_cents: q.listCents,
            credit_cents: q.creditCents,
            discount_cents: q.discountCents,
            payable_cents: q.payableCents,
            coupon_id: coupon?.id ?? null,
            quoted_vip_tier: current,
            quoted_vip_until: until,
            expires_at: new Date(now.getTime() + 900000),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        return { orderId: order.id, couponPercentOff: q.couponPercentOff };
      });
      if (!checkout) throw new VipError('PAYMENT_ALREADY_RECEIVED', 409);
      // Persist the reference before a remote call that can succeed despite a timeout.
      return db.transaction().execute(async (trx) => {
        const pending = await own(trx, coach, checkout.orderId);
        if (pending.status !== 'pending' || pending.expires_at.getTime() <= Date.now())
          throw new VipError('ORDER_CLOSED', 409);
        const urls = await callChannel(pending, 'create', (client) =>
          client.create({
            no: pending.out_trade_no,
            cents: pending.payable_cents,
            expiresAt: pending.expires_at,
          }),
        );
        return {
          ...checkout,
          payableCents: pending.payable_cents,
          expiresAt: pending.expires_at,
          ...urls,
        };
      });
    },
    async get(coach: string, id: string, active: boolean) {
      return db.transaction().execute(async (trx) => {
        const order = await own(trx, coach, id),
          expired = order.expires_at.getTime() <= Date.now();
        if (order.status === 'closed' && active) return refresh(trx, order, false);
        return order.status === 'pending' && (active || expired)
          ? refresh(trx, order, expired)
          : order;
      });
    },
    async receive(pay: PayChannel, r: Receipt) {
      await db.transaction().execute(async (trx) => {
        const ref = await trx
          .selectFrom('vip_orders')
          .select(['id', 'coach_user_id'])
          .where('out_trade_no', '=', r.no)
          .executeTakeFirst();
        if (!ref) throw new VipError('ORDER_NOT_FOUND', 404);
        const purchaser = await lockPurchaser(trx, ref.coach_user_id);
        const order = await trx
          .selectFrom('vip_orders')
          .selectAll()
          .where('id', '=', ref.id)
          .executeTakeFirstOrThrow();
        if (order.provider !== 'live' || order.channel !== pay)
          throw new VipError('PAYMENT_MISMATCH', 409);
        await settle(trx, order, r, purchaser.role === 'coach');
      });
    },
    async simulate(coach: string, id: string) {
      return db.transaction().execute(async (trx) => {
        const order = await own(trx, coach, id);
        if (mode !== 'stub' || config.NODE_ENV === 'production' || order.provider !== 'stub')
          throw new VipError('ORDER_NOT_FOUND', 404);
        return settle(trx, order, {
          no: order.out_trade_no,
          txn: 'stub-' + order.out_trade_no,
          cents: order.payable_cents,
          paidAt: new Date(),
        });
      });
    },
  };
}
