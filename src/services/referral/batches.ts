import type { Kysely } from 'kysely';
import type { Database, PayChannel, UserRole } from '../../db/types';
import { normalizeDateOnly } from '../../utils/date';
import { billingDay } from '../coach-entitlements';
import { VipError } from '../vip/pricing';
import { addDays, batchDate } from './rules';
import { quotaUsed } from './ledger';

type DB = Kysely<Database>;
async function batchRows(db: DB, day: string) {
  const start = new Date(addDays(day, -6) + 'T00:00:00+08:00');
  return db
    .selectFrom('referral_rewards as r')
    .innerJoin('vip_orders as o', 'o.id', 'r.order_id')
    .leftJoin('users as u', 'u.id', 'r.referrer_user_id')
    .leftJoin('coach_profiles as c', 'c.user_id', 'r.coach_user_id')
    .leftJoin('coach_profiles as rc', 'rc.user_id', 'r.referrer_user_id')
    .leftJoin('student_profiles as rs', 'rs.user_id', 'r.referrer_user_id')
    .leftJoin('referral_payouts as p', 'p.user_id', 'r.referrer_user_id')
    .select([
      'r.id',
      'r.order_id as orderId',
      'r.referrer_user_id as owner',
      'u.role',
      'rc.display_name as coach',
      'rs.display_name as student',
      'p.type',
      'p.real_name as realName',
      'c.display_name as coachDisplayName',
      'r.nth',
      'o.kind',
      'o.tier',
      'o.paid_at as paidAt',
      'r.paid_cents as paidCents',
      'r.reward_cents as rewardCents',
      'r.payable_on as payableOn',
      'r.status',
      'r.paid_at as rewardPaidAt',
    ])
    .where((eb) =>
      eb.or([
        eb('r.status', '=', 'pending'),
        eb('r.status', '=', 'needs_attention'),
        eb.and([eb('r.status', '=', 'paid'), eb('r.paid_at', '>=', start)]),
      ]),
    )
    .orderBy('r.payable_on')
    .orderBy('r.id')
    .execute();
}
type BatchRow = Awaited<ReturnType<typeof batchRows>>[number];
type Reward = Omit<BatchRow, 'owner' | 'role' | 'coach' | 'student' | 'type' | 'realName'>;
interface Group {
  referrer: { id: string | null; role: UserRole | null; displayName: string | null };
  payout: { type: PayChannel; realName: string } | null;
  totalCents: number;
  hasAttention: boolean;
  rewards: Reward[];
}
function priority(group: Group) {
  return group.hasAttention ? 0 : group.payout ? 1 : 2;
}
function groupRewards(rows: BatchRow[], day: string) {
  const current = new Map<string | null, Group>();
  const later = new Map<string | null, Group>();
  for (const { owner, role, coach, student, type, realName, ...reward } of rows) {
    const payableOn = normalizeDateOnly(reward.payableOn);
    const grouped = reward.status === 'pending' && payableOn > day ? later : current;
    let group = grouped.get(owner);
    if (!group) {
      group = {
        referrer: { id: owner, role, displayName: role === 'coach' ? coach : student },
        payout: type && realName ? { type, realName } : null,
        totalCents: 0,
        hasAttention: false,
        rewards: [],
      };
      grouped.set(owner, group);
    }
    if (reward.status === 'needs_attention') group.hasAttention = true;
    if (reward.status === 'pending') group.totalCents += reward.rewardCents;
    group.rewards.push({ ...reward, payableOn });
  }
  // Map insertion order follows the earliest (payable_on, id) in each group.
  return {
    groups: [...current.values()].sort((a, b) => priority(a) - priority(b)),
    laterGroups: [...later.values()],
  };
}
export async function rewardBatch(db: DB, total: number) {
  const day = batchDate(billingDay());
  const { groups, laterGroups } = groupRewards(await batchRows(db, day), day);
  let dueCents = 0,
    payeeCount = 0;
  for (const group of groups) {
    if (!group.rewards.some((r) => r.status === 'pending')) {
      group.totalCents = group.rewards.reduce((sum, r) => sum + r.rewardCents, 0);
    } else if (group.payout) {
      dueCents += group.totalCents;
      payeeCount++;
    }
  }
  return {
    batchDate: day,
    dueCents,
    payeeCount,
    quota: { used: await quotaUsed(db), total },
    groups,
    laterCents: laterGroups.reduce((sum, group) => sum + group.totalCents, 0),
    laterGroups,
  };
}
export async function markPaid(db: DB, user: string, ids: string[], actor: string) {
  await db.transaction().execute(async (trx) => {
    const payout = await trx
      .selectFrom('referral_payouts')
      .select('user_id')
      .where('user_id', '=', user)
      .forUpdate()
      .executeTakeFirst();
    const rows = await trx
      .selectFrom('referral_rewards')
      .select('id')
      .where('id', 'in', ids)
      .where('referrer_user_id', '=', user)
      .where('status', '=', 'pending')
      .where('payable_on', '<=', batchDate(billingDay()))
      .orderBy('id')
      .forUpdate()
      .execute();
    if (!payout || rows.length !== ids.length) throw new VipError('REWARD_NOT_PAYABLE', 409);
    await trx
      .updateTable('referral_rewards')
      .set({ status: 'paid', paid_at: new Date(), paid_by: actor })
      .where('id', 'in', ids)
      .execute();
  });
}
function cell(value: string) {
  const escaped = /^[=+@\t\r\n-]/.test(value) ? "'" + value : value;
  return '"' + escaped.replaceAll('"', '""') + '"';
}
export function exportRewards(groups: Group[]) {
  const lines = ['推荐人,收款类型,真实姓名,好友,付费次数,付款日,实付,返现,可发日'];
  for (const { referrer, payout, rewards } of groups) {
    if (!payout) continue;
    for (const r of rewards) {
      if (r.status !== 'pending') continue;
      lines.push(
        [
          cell(referrer.displayName ?? ''),
          payout.type === 'wechat' ? '微信' : '支付宝',
          cell(payout.realName),
          cell(r.coachDisplayName ?? ''),
          String(r.nth),
          r.paidAt ? billingDay(r.paidAt) : '',
          (r.paidCents / 100).toFixed(2),
          (r.rewardCents / 100).toFixed(2),
          r.payableOn,
        ].join(','),
      );
    }
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
