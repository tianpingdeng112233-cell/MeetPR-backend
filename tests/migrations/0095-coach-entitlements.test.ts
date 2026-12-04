import { expect, it } from 'vitest';
import { createBaseUsers, makeMigrationDb, runMigration } from '../helpers/migrations';

it('seeds only coaches with empty entitlements and preserves all existing users', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  const users = () =>
    mem.public.many('select * from users order by id') as { id: string; role: string }[];
  const before = users();
  runMigration(mem, 'db/migrations/0095-coach-entitlements.sql');
  expect(users()).toEqual(before);
  expect(mem.public.many('select * from coach_entitlements order by coach_user_id')).toEqual(
    before
      .filter((user) => user.role === 'coach')
      .map((user) => ({
        coach_user_id: user.id,
        trial_started_on: null,
        trial_until: null,
        vip_tier: null,
        vip_student_limit: null,
        vip_until: null,
        legacy_free_until: null,
        created_at: expect.any(Date),
        updated_at: expect.any(Date),
      })),
  );
  expect(mem.public.many('select * from coach_entitlement_events')).toEqual([]);
});
it('requires a valid stored VIP limit for active tiers including custom', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  runMigration(mem, 'db/migrations/0095-coach-entitlements.sql');
  for (const values of [
    "vip_until='2026-12-31'",
    "vip_tier='custom'",
    "vip_tier='custom',vip_student_limit=50",
  ])
    expect(() => {
      mem.public.none('update coach_entitlements set ' + values);
    }).toThrow();
});
