import { sql, type Selectable, type Kysely, type Transaction } from 'kysely';
import type { Database, VipOrdersTable } from '../../db/types';
import { referralOffer, rewardCents, payableOn } from './rules';

type DB = Kysely<Database>;

export async function purchaseHistory(db: DB, coach: string) {
  const relationship = await db
    .selectFrom('referrals')
    .select('referrer_user_id')
    .where('coach_user_id', '=', coach)
    .executeTakeFirst();
  const paid = await db
    .selectFrom('vip_orders')
    .select('referral_percent_off')
    .where('coach_user_id', '=', coach)
    .where('status', '=', 'paid')
    .where('needs_refund', '=', false)
    .execute();
  return {
    paid: paid.length,
    firstDiscount: paid.some((o) => o.referral_percent_off === 20),
    referred: !!relationship,
    referrer: relationship?.referrer_user_id,
  };
}

export async function quotaClock(db: DB) {
  const row = await db
    .selectNoFrom(sql<Date>`clock_timestamp()`.as('now'))
    .executeTakeFirstOrThrow();
  return row.now;
}

export async function quotaUsed(
  db: DB,
  exclude: { pendingCoach?: string; order?: string } = {},
  now?: Date,
) {
  const instant = now ?? (await quotaClock(db));
  let q = db
    .selectFrom('vip_orders')
    .where('referral_percent_off', '=', 20)
    .where((eb) =>
      eb.or([
        eb.and([eb('status', '=', 'paid'), eb('needs_refund', '=', false)]),
        eb.and([
          eb('status', '=', 'pending'),
          eb('expires_at', '>', instant),
          ...(exclude.pendingCoach ? [eb('coach_user_id', '!=', exclude.pendingCoach)] : []),
        ]),
      ]),
    );
  if (exclude.order) q = q.where('id', '!=', exclude.order);
  const row = await q.select((eb) => eb.fn.countAll().as('used')).executeTakeFirstOrThrow();
  return Number(row.used);
}
export async function offerForCoach(
  db: DB,
  coach: string,
  enabled: boolean,
  total: number,
  now?: Date,
) {
  return referralOffer(
    await purchaseHistory(db, coach),
    enabled,
    total,
    await quotaUsed(db, { pendingCoach: coach }, now),
  );
}

// Only first-discount orders serialize. Caller already owns the purchaser and any coupon.
export async function lockQuota(trx: Transaction<Database>) {
  await sql`SELECT pg_advisory_xact_lock(990116)`.execute(trx);
  return quotaClock(trx);
}

// Called after the order was successfully marked paid, under the purchaser lock.
// Its own order now contributes to both the ordinal and the first-discount check.
export async function recordReward(
  trx: Transaction<Database>,
  order: Selectable<VipOrdersTable>,
  day: string,
) {
  const history = await purchaseHistory(trx, order.coach_user_id);
  if (!history.referrer || !history.firstDiscount || history.paid > 3) return;
  // Recheck the FK target after any concurrent deletion. A missing recipient
  // must never roll back the purchaser's payment.
  const recipient = await trx
    .selectFrom('users')
    .select('id')
    .where('id', '=', history.referrer)
    .forKeyShare()
    .executeTakeFirst();
  if (!recipient) return;
  await trx
    .insertInto('referral_rewards')
    .values({
      order_id: order.id,
      coach_user_id: order.coach_user_id,
      referrer_user_id: history.referrer,
      nth: history.paid,
      paid_cents: order.payable_cents,
      reward_cents: rewardCents(order.payable_cents),
      payable_on: payableOn(day),
    })
    .execute();
}
export async function reverseReward(trx: Transaction<Database>, order: string) {
  const row = await trx
    .selectFrom('referral_rewards')
    .select(['status', 'id'])
    .where('order_id', '=', order)
    .forUpdate()
    .executeTakeFirst();
  if (!row || (row.status !== 'pending' && row.status !== 'paid')) return;
  await trx
    .updateTable('referral_rewards')
    .set({ status: row.status === 'paid' ? 'needs_attention' : 'voided' })
    .where('id', '=', row.id)
    .execute();
}
