import { expect, it } from 'vitest';
import { createBaseUsers, makeMigrationDb, runMigration } from '../helpers/migrations';

it('constrains template names and week counts and deletes only the removed coach’s templates', () => {
  const db = makeMigrationDb();
  createBaseUsers(db);
  runMigration(db, 'db/migrations/0103-plan-templates.sql');
  const insert = (name: string, weeks: number, coach = '10000000-0000-4000-8000-000000000001') => {
    db.public.none(`INSERT INTO plan_templates (coach_id, name, weeks_count, content)
      VALUES ('${coach}', '${name}', ${String(weeks)}, '{}')`);
  };
  for (const name of ['   ', 'x'.repeat(61)])
    expect(() => {
      insert(name, 1);
    }).toThrow(/check/i);
  for (const weeks of [0, 53])
    expect(() => {
      insert('Spring', weeks);
    }).toThrow(/check/i);
  insert('x'.repeat(60), 52);
  insert('Spring', 1, '10000000-0000-4000-8000-000000000002');
  expect(
    db.public
      .getTable('plan_templates')
      .listIndices()
      .map((index) => index.name),
  ).toContain('plan_templates_coach_updated_at');
  db.public.none("DELETE FROM users WHERE id = '10000000-0000-4000-8000-000000000001'");
  expect(db.public.many('SELECT name FROM plan_templates')).toEqual([{ name: 'Spring' }]);
});
