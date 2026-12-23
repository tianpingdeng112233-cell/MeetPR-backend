import { expect, it } from 'vitest';
import { resolveEntitlement } from '../../src/services/coach-entitlements';

const empty = {
  trial_until: null,
  vip_until: null,
  legacy_free_until: null,
  vip_tier: null,
  vip_student_limit: null,
};
for (const [field, status, limit, video, rule] of [
  ['vip_until', 'vip', 25, true, 'per_student_daily'],
  ['legacy_free_until', 'legacy_free', 50, true, 'per_student_daily'],
  ['trial_until', 'trial', null, true, 'per_student_daily'],
] as const) {
  it.each([
    ['2026-11-30', status, 1],
    ['2026-12-01', status, 0],
    ['2026-12-02', 'expired', 0],
    ['2026-12-03', 'expired', 0],
    ['2026-12-04', 'expired', 0],
    ['2026-12-05', 'expired', 0],
  ] as const)(field + ' on %s returns %s with %i days left', (today, expected, daysLeft) => {
    const result = resolveEntitlement(
      { ...empty, [field]: '2026-12-01', vip_tier: 'growth', vip_student_limit: 25 },
      today,
      59,
    );
    expect(result).toMatchObject({ status: expected, daysLeft });
    if (expected === 'expired') {
      expect(result).toMatchObject({
        tier: null,
        studentLimit: null,
        until: null,
        graceUntil: null,
        canPlan: false,
        canVideo: false,
        importRule: 'blocked',
      });
    } else {
      expect(result).toMatchObject({
        studentLimit: limit,
        canPlan: true,
        canVideo: video,
        importRule: rule,
        until: '2026-12-01',
        graceUntil: null,
      });
    }
  });
}
it('falls back to a still-active trial the day after the free month ends', () => {
  expect(
    resolveEntitlement(
      {
        ...empty,
        legacy_free_until: '2026-12-01',
        trial_until: '2026-12-08',
      },
      '2026-12-02',
      0,
    ),
  ).toMatchObject({
    status: 'trial',
    until: '2026-12-08',
    graceUntil: null,
    daysLeft: 6,
    canVideo: true,
  });
});
it.each([
  ['vip', '2026-12-01', '2026-12-30', 'starter', 10, '2026-12-01', 0],
  ['legacy_free', '2026-12-02', '2026-12-30', null, 50, '2026-12-30', 28],
  ['trial', '2026-12-02', null, null, null, '2026-12-31', 29],
] as const)(
  'uses %s on %s when VIP ends on Dec 1 and trial is active',
  (status, today, freeUntil, tier, studentLimit, until, daysLeft) => {
    const row = {
      vip_until: '2026-12-01',
      vip_tier: 'starter',
      vip_student_limit: 10,
      legacy_free_until: freeUntil,
      trial_until: '2026-12-31',
    } as const;
    expect(resolveEntitlement(row, today, 0)).toEqual({
      status,
      tier,
      studentLimit,
      until,
      graceUntil: null,
      daysLeft,
      canPlan: true,
      canVideo: true,
      importRule: 'per_student_daily',
    });
  },
);
it('expires an empty row', () => {
  expect(resolveEntitlement(empty, '2026-12-01', 0)).toMatchObject({
    status: 'expired',
    canVideo: false,
    canPlan: false,
    importRule: 'blocked',
  });
});
