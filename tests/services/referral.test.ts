import { expect, it } from 'vitest';
import {
  referralOffer,
  rewardCents,
  payableOn,
  batchDate,
} from '../../src/services/referral/rules';
import { priceBreakdown, tiers } from '../../src/services/vip/pricing';

it.each([
  ['starter', 0, [19920, 15936, 22410, 17928, 24900, 19920]],
  ['starter', 1000, [19120, 15296, 21510, 17208, 23900, 19120]],
  ['growth', 0, [35920, 28736, 40410, 32328, 44900, 35920]],
  ['growth', 1000, [35120, 28096, 39510, 31608, 43900, 35120]],
  ['senior', 0, [63920, 51136, 71910, 57528, 79900, 63920]],
  ['senior', 1000, [63120, 50496, 71010, 56808, 78900, 63120]],
] as const)(
  'prices %s after %i credit across three purchases and two coupon states',
  (tier, credit, expected) => {
    const prices = [0, 1, 2].flatMap((paid) => {
      const offer = referralOffer(
        { paid, firstDiscount: paid > 0, referred: true },
        true,
        20,
        paid ? 20 : 19,
      );
      expect(offer.nth).toBe(paid + 1);
      return [0, 20].map(
        (coupon) =>
          priceBreakdown(tiers[tier].cents, credit, offer.referralPercentOff, coupon).payableCents,
      );
    });
    expect(prices).toEqual(expected);
  },
);
it('keeps a one-cent net and rounds each reduction separately', () => {
  expect(priceBreakdown(24900, 24899, 20, 99)).toEqual({
    referralDiscountCents: 0,
    discountCents: 0,
    payableCents: 1,
  });
  expect(priceBreakdown(24900, 24895, 10, 20)).toEqual({
    referralDiscountCents: 1,
    discountCents: 1,
    payableCents: 3,
  });
});
it('clamps quota and only honors a previously discounted second purchase after shutdown', () => {
  const history = { paid: 0, firstDiscount: false, referred: true };
  expect(referralOffer(history, true, 20, 21)).toMatchObject({
    quotaLeft: 0,
    referralState: 'quota_full',
    referralPercentOff: null,
  });
  expect(referralOffer({ ...history, paid: 1 }, true, 20, 1).referralPercentOff).toBeNull();
  expect(
    referralOffer({ ...history, paid: 1, firstDiscount: true }, false, 0, 1).referralPercentOff,
  ).toBe(10);
});
it('rounds rewards and schedules inclusive Wednesdays across year end', () => {
  expect([35920, 5, 1].map(rewardCents)).toEqual([3592, 1, 0]);
  expect(payableOn('2026-12-23')).toBe('2027-01-06');
  expect(payableOn('2027-01-05')).toBe('2027-01-20');
  expect(batchDate('2026-12-30')).toBe('2026-12-30');
  expect(batchDate('2026-12-31')).toBe('2027-01-06');
});
