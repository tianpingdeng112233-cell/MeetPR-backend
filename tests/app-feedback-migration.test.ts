import { expect, it } from 'vitest';
import { createContactInboxDb, runMigration } from './helpers/migrations';

const migration = 'db/migrations/0098-app-feedback.sql';

it('preserves both existing contact kinds and all their values in migration 0098', () => {
  const mem = createContactInboxDb();
  mem.public.none(`INSERT INTO contact_requests
    (kind, name, reach, message, handled_at, requested_students) VALUES
    ('site_contact', '姓名', '微信', '留言', now(), null),
    ('vip_capacity', '教练', '123', null, null, 68)`);
  const read = () =>
    mem.public.many('SELECT * FROM contact_requests ORDER BY id') as Record<string, unknown>[];
  const before = read();
  runMigration(mem, migration);
  expect(read()).toEqual(
    before.map((row) => ({
      ...row,
      user_id: null,
      category: null,
      app_version: null,
      build: null,
      platform: null,
      screenshot_count: null,
    })),
  );
  mem.public.none(
    "INSERT INTO contact_requests (kind, name, reach, user_id) VALUES ('app_feedback', 'A', 'B', '10000000-0000-4000-8000-000000000003')",
  );
  mem.public.none("DELETE FROM users WHERE id = '10000000-0000-4000-8000-000000000003'");
  expect(read().map((row) => row.kind)).toEqual(before.map((row) => row.kind));
  expect(() => {
    mem.public.none("INSERT INTO contact_requests (kind, name, reach) VALUES ('other', 'A', 'B')");
  }).toThrow();
});
