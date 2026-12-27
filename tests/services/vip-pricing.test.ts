import { expect, it } from 'vitest';
import { upgradeCredit } from '../../src/services/vip/pricing';
import { quotePrice, paymentPeriod } from '../../src/services/vip/pricing';

const current = { start: '2026-11-18', until: '2026-12-18', cents: 24900 };
const prepaid = { start: current.until, until: '2027-01-18', cents: 24900 };
it('credits the started period by day and future periods at their full paid price', () => {
  expect(upgradeCredit('2026-12-03', [current, prepaid], 44900)).toEqual({
    creditCents: 37350,
    creditDays: 46,
  });
});
it.each([37350, 37349])(
  'requires support when unused credit covers a monthly price of %i',
  (price) => {
    expect(() => upgradeCredit('2026-12-03', [current, prepaid], price)).toThrow(
      'UPGRADE_NEEDS_SUPPORT',
    );
  },
);
it.each([
  ['open', '2027-01-31', null, '2027-02-28'],
  ['renew', '2026-12-03', '2026-12-10', '2027-01-10'],
  ['renew', '2026-12-09', '2026-12-01', '2027-01-09'],
  ['upgrade', '2026-12-03', '2026-12-18', '2027-01-03'],
] as const)('dates %s paid on %s with prior end %s', (kind, today, end, until) => {
  expect(paymentPeriod(kind, today, end).until).toBe(until);
});
it('starts a renewal paid the day after VIP expiry on the payment date', () => {
  expect(paymentPeriod('renew', '2026-12-03', '2026-12-02')).toEqual({
    start: '2026-12-03',
    until: '2027-01-03',
  });
});
it.each([
  [0, 12450, 0, 32450],
  [20, 12450, 6490, 25960],
  [99, 12450, 32126, 324],
])('quotes the worked upgrade with %i percent off', (off, credit, discount, payable) => {
  expect(
    quotePrice(
      { kind: 'upgrade', tier: 'growth' },
      '2026-12-03',
      'starter',
      current.until,
      10,
      [current],
      off,
    ),
  ).toMatchObject({
    creditCents: credit,
    discountCents: discount,
    payableCents: payable,
    until: '2027-01-03',
  });
});
it('quotes 7550 cents after an advance renewal', () => {
  expect(
    quotePrice(
      { kind: 'upgrade', tier: 'growth' },
      '2026-12-03',
      'starter',
      prepaid.until,
      10,
      [current, prepaid],
      0,
    ).payableCents,
  ).toBe(7550);
});
it('keeps a positive net quote payable at one cent with a 99 percent discount', () => {
  expect(
    quotePrice(
      { kind: 'upgrade', tier: 'growth' },
      current.start,
      'starter',
      current.until,
      0,
      [{ ...current, cents: 44899 }],
      99,
    ).payableCents,
  ).toBe(1);
});
it('rounds a prorated half-cent up and excludes expired paid periods', () => {
  expect(
    upgradeCredit(
      '2026-12-03',
      [
        { ...current, cents: 24899 },
        { start: '2026-10-18', until: '2026-11-18', cents: 24900 },
      ],
      44900,
    ),
  ).toEqual({ creditCents: 12450, creditDays: 15 });
});

it.each([
  ['growth', 'starter', '2026-12-17'],
  ['senior', 'growth', '2026-12-18'],
  ['custom', 'senior', '2026-12-18'],
] as const)(
  'locks an active %s renewal to its current tier when choosing %s on %s',
  (currentTier, tier, today) => {
    expect(() =>
      quotePrice({ kind: 'renew', tier }, today, currentTier, '2026-12-18', 1, [], 0),
    ).toThrow('RENEW_TIER_LOCKED');
  },
);
it.each(['2026-12-19', '2026-12-22'])(
  'allows a lower renewal tier after expiry on %s within its student limit',
  (today) => {
    const quote = (bound: number) =>
      quotePrice({ kind: 'renew', tier: 'starter' }, today, 'growth', '2026-12-18', bound, [], 0);
    expect(quote(10).payableCents).toBe(24900);
    expect(() => quote(11)).toThrow('STUDENT_LIMIT');
  },
);

it.each([
  ['open', '2027-01-20', null, '2027-01-20'],
  ['open', null, '2027-01-31', '2027-01-31'],
  ['open', '2027-01-20', '2027-01-29', '2027-01-29'],
  ['open', '2027-01-04', null, '2027-01-05'],
  ['renew', '2027-01-20', null, '2027-01-10'],
  ['upgrade', '2027-01-20', null, '2027-01-05'],
] as const)(
  'preserves free days only for %s (trial %s, free %s)',
  (kind, trial_until, legacy_free_until, start) => {
    expect(
      paymentPeriod(kind, '2027-01-05', '2027-01-10', { trial_until, legacy_free_until }).start,
    ).toBe(start);
  },
);
