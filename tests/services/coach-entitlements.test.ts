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
  ['trial_until', 'trial', null, false, 'trial_total'],
] as const) {
  it.each([
    ['2026-12-01', status],
    ['2026-12-02', status + '_grace'],
    ['2026-12-04', status + '_grace'],
    ['2026-12-05', 'expired'],
  ])(field + ' inclusive end and grace on %s', (today, expected) => {
    const result = resolveEntitlement(
      { ...empty, [field]: '2026-12-01', vip_tier: 'growth', vip_student_limit: 25 },
      today,
      59,
    );
    expect(result.status).toBe(expected);
    if (expected !== 'expired')
      expect(result).toMatchObject({
        studentLimit: limit,
        canPlan: true,
        canVideo: video,
        importRule: rule,
        until: '2026-12-01',
        graceUntil: '2026-12-04',
      });
  });
}
it('prefers VIP grace over free month and trial, and expires an empty row', () => {
  expect(
    resolveEntitlement(
      {
        ...empty,
        vip_until: '2026-12-01',
        vip_tier: 'starter',
        vip_student_limit: 10,
        legacy_free_until: '2026-12-30',
        trial_until: '2026-12-31',
      },
      '2026-12-02',
      0,
    ).status,
  ).toBe('vip_grace');
  expect(resolveEntitlement(empty, '2026-12-01', 0)).toMatchObject({
    status: 'expired',
    canVideo: false,
    canPlan: false,
    importRule: 'blocked',
  });
});
