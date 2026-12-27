import { utcDate, utcDateOnly } from '../../utils/date';

export function referralOffer(
  history: { paid: number; firstDiscount: boolean; referred: boolean },
  enabled: boolean,
  total: number,
  used: number,
) {
  const nth = history.paid + 1;
  const quotaLeft = Math.max(0, total - used);
  const eligible = enabled && nth === 1 && history.referred;
  const referralPercentOff: 20 | 10 | null =
    eligible && quotaLeft > 0 ? 20 : nth === 2 && history.firstDiscount ? 10 : null;
  return {
    nth,
    quotaLeft,
    quotaTotal: total,
    referralPercentOff,
    referralState: referralPercentOff ? 'applied' : eligible ? 'quota_full' : 'none',
    referralCodeAllowed: enabled && nth === 1 && !history.referred,
  };
}
export function rewardCents(paid: number) {
  return Math.round(paid / 10);
}
export function addDays(day: string, days: number) {
  const date = utcDate(day);
  date.setUTCDate(date.getUTCDate() + days);
  return utcDateOnly(date);
}
export function batchDate(today: string) {
  return addDays(today, (10 - utcDate(today).getUTCDay()) % 7);
}
export function payableOn(day: string) {
  return batchDate(addDays(day, 14));
}
