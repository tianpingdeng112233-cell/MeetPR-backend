import { expect, it } from 'vitest';

import { createBaseUsers, makeMigrationDb, runMigration } from '../helpers/migrations';

it('0105 preserves existing profiles without granting consent or creating events', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  runMigration(mem, 'db/migrations/0013-init-onboarding-profiles.sql');
  mem.public.none(`
    INSERT INTO student_onboarding_profiles (user_id, injury_areas, injury_notes, training_years)
    VALUES ('10000000-0000-4000-8000-000000000003', ARRAY['shoulder'], '左肩', 2);
  `);
  const before = mem.public.one('SELECT * FROM student_onboarding_profiles');
  runMigration(mem, 'db/migrations/0105-injury-consent.sql');
  expect(mem.public.many('SELECT * FROM student_onboarding_profiles')).toEqual([
    {
      ...before,
      injury_consent_at: null,
      injury_consent_version: null,
      injury_consent_platform: null,
    },
  ]);
  expect(mem.public.many('SELECT * FROM injury_consent_events')).toEqual([]);
});
