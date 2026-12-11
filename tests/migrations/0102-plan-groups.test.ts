import { expect, it } from 'vitest';
import {
  createBaseUsers,
  createPlanSchema,
  makeMigrationDb,
  runMigration,
} from '../helpers/migrations';

it('keeps existing plans ungrouped, indexes members and enforces trimmed group name length', () => {
  const db = makeMigrationDb();
  createBaseUsers(db);
  createPlanSchema(db);
  runMigration(db, 'db/migrations/0102-plan-groups.sql');
  expect(db.public.many('SELECT group_id FROM plans')).toEqual([{ group_id: null }]);
  expect(
    db.public
      .getTable('plans')
      .listIndices()
      .map((i) => i.name),
  ).toContain('plans_group_id');
  const insert = (name: string) => {
    db.public.none(`INSERT INTO plan_groups (coach_id, trainee_id, name)
    SELECT coach_id, trainee_id, '${name}' FROM plans`);
  };
  for (const name of ['  ', 'x'.repeat(61)])
    expect(() => {
      insert(name);
    }).toThrow(/check/i);
  insert('x'.repeat(60));
  db.public.none('UPDATE plans SET group_id = (SELECT id FROM plan_groups LIMIT 1)');
  db.public.none('DELETE FROM plan_groups');
  expect(db.public.many('SELECT group_id FROM plans')).toEqual([{ group_id: null }]);
});
