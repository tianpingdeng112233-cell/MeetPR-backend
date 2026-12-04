import type { VipTier, OrderKind } from '../../db/types';
import { nextCalendarMonth } from '../coach-entitlements';
import { utcDate } from '../../utils/date';

export class VipError extends Error {
  constructor(
    code: string,
    readonly status = 422,
  ) {
    super(code);
  }
}
export interface PaidPeriod {
  start: string;
  until: string;
  cents: number;
}
const days = (from: string, to: string) =>
  (utcDate(to).getTime() - utcDate(from).getTime()) / 86400000;

// Provisional policy for unused credit, including advance renewals (076-A).
export function upgradeCredit(today: string, periods: PaidPeriod[], monthlyPrice: number) {
  let creditCents = 0;
  let creditDays = 0;
  for (const period of periods) {
    if (period.until <= today) continue;
    const remaining = days(today > period.start ? today : period.start, period.until);
    creditDays += remaining;
    creditCents += Math.round((period.cents * remaining) / days(period.start, period.until));
  }
  if (creditCents >= monthlyPrice) throw new VipError('UPGRADE_NEEDS_SUPPORT');
  return { creditCents, creditDays };
}

export const tiers = {
  starter: { cents: 24900, limit: 10 },
  growth: { cents: 44900, limit: 25 },
  senior: { cents: 79900, limit: 50 },
};
export type Tier = keyof typeof tiers;
export type Kind = OrderKind;
export interface Selection {
  kind: Kind;
  tier: Tier;
  coupon?: string | undefined;
}

// Provisional 076 policy: an advance renewal preserves the purchased tier.
export function renewalTierLocked(
  selection: Selection,
  currentTier: VipTier | null,
  until: string | null,
  today: string,
) {
  return (
    selection.kind === 'renew' && until !== null && until >= today && currentTier !== selection.tier
  );
}

export function paymentPeriod(kind: Kind, today: string, priorUntil: string | null) {
  const start = kind === 'renew' && priorUntil && priorUntil > today ? priorUntil : today;
  return { start, until: nextCalendarMonth(start) };
}

export function quotePrice(
  selection: Selection,
  today: string,
  currentTier: VipTier | null,
  until: string | null,
  bound: number,
  periods: PaidPeriod[],
  percentOff: number,
) {
  const { kind, tier } = selection;
  const active = until !== null && until >= today;
  const expected =
    active &&
    currentTier &&
    currentTier !== 'custom' &&
    tiers[tier].limit > tiers[currentTier].limit
      ? 'upgrade'
      : currentTier && until
        ? 'renew'
        : 'open';
  if (kind !== expected) throw new VipError('INVALID_ORDER_KIND');
  if (renewalTierLocked(selection, currentTier, until, today))
    throw new VipError('RENEW_TIER_LOCKED');
  if (tiers[tier].limit < bound) throw new VipError('STUDENT_LIMIT');
  const listCents = tiers[tier].cents;
  const { creditCents, creditDays } =
    kind === 'upgrade'
      ? upgradeCredit(today, periods, listCents)
      : { creditCents: 0, creditDays: 0 };
  const net = listCents - creditCents;
  const discountCents = Math.min(net - 1, Math.round((net * percentOff) / 100));
  const payableCents = net - discountCents;
  return {
    listCents,
    creditCents,
    creditDays,
    discountCents,
    payableCents,
    until: paymentPeriod(kind, today, until).until,
    couponValid: true,
  };
}
