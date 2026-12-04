import { entitlementsFixture } from '../helpers/vip-migrations';
import { expect, it } from 'vitest';
import { makeMigrationDb, createBaseUsers, runMigration } from '../helpers/migrations';
it('preserves existing users, entitlements and events and accepts payment and refund events', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  mem.public.none(entitlementsFixture);
  const add = (kind: string) => {
    mem.public.none(
      `INSERT INTO coach_entitlement_events (coach_user_id,kind,"after") SELECT coach_user_id,'${kind}','{}'::jsonb FROM coach_entitlements`,
    );
  };
  add('trial_started');
  const snapshot = () =>
    ['users', 'coach_entitlements', 'coach_entitlement_events'].map(
      (t) => mem.public.many('select * from ' + t) as unknown[],
    );
  const before = snapshot();
  runMigration(mem, 'db/migrations/0097-vip-payments.sql');
  expect(snapshot()).toEqual(before);
  add('payment');
  add('refund');
  expect(() => {
    add('unknown');
  }).toThrow();
  for (const table of ['vip_orders', 'vip_coupons', 'vip_coupon_redemptions'])
    expect(mem.public.many('select * from ' + table)).toEqual([]);
});
