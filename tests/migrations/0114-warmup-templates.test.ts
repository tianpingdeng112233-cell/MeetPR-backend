import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  createBaseUsers,
  createPlanSchema,
  makeMigrationDb,
  runMigration,
} from '../helpers/migrations';

const path = 'db/migrations/0114-warmup-templates.sql';

it.each([false, true])(
  '0114 preserves all existing columns and rolls back (populated=%s)',
  (populated) => {
    const mem = makeMigrationDb();
    const db = mem.public;
    createBaseUsers(mem);
    createPlanSchema(mem);
    if (!populated) db.none('DELETE FROM plans; DELETE FROM exercises; DELETE FROM users;');
    const rows = () =>
      ['users', 'plans', 'plan_days', 'plan_exercises', 'exercises'].map(
        (table) => db.many('SELECT * FROM ' + table + ' ORDER BY id') as Record<string, unknown>[],
      );
    const before = rows();
    runMigration(mem, path);
    expect(rows()).toEqual(before);
    expect(db.many('SELECT * FROM warmup_templates')).toEqual([]);
    expect(db.many('SELECT * FROM plan_day_warmups')).toEqual([]);
    if (populated) {
      db.none(`INSERT INTO warmup_templates (coach_id, name, families, content)
      SELECT id, 'warmup', ARRAY['all'], '{"items":[]}'::jsonb FROM users WHERE role='coach'`);
      expect(() => {
        db.none(
          'INSERT INTO plan_day_warmups (plan_day_id,done_at) SELECT id,now() FROM plan_days',
        );
      }).toThrow(/check constraint/i);
      db.none(
        `INSERT INTO plan_day_warmups (plan_day_id,frozen,done_at) SELECT id,'[{"name":"a","items":[]}]'::jsonb,now() FROM plan_days`,
      );
    }
    const rollback = readFileSync(path, 'utf8').split('/* ROLLBACK')[1]?.split('*/')[0];
    if (!rollback) throw new Error('Missing rollback SQL');
    db.none(rollback);
    expect(rows()).toEqual(before);
    expect(db.getTable('warmup_templates', true)).toBeNull();
    expect(db.getTable('plan_day_warmups', true)).toBeNull();
  },
);

it('cascades active and deleted templates when a coach account is removed', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  createPlanSchema(mem);
  runMigration(mem, path);
  const db = mem.public;
  db.none(`INSERT INTO warmup_templates (coach_id,name,families,content,deleted_at)
    SELECT id,'Prep',ARRAY['all'],'{"items":[]}'::jsonb,NULL::timestamptz FROM users WHERE role='coach';
    INSERT INTO warmup_templates (coach_id,name,families,content,deleted_at)
    SELECT id,'Deleted',ARRAY['all'],'{"items":[]}'::jsonb,now() FROM users WHERE role='coach'`);
  expect(db.many('SELECT * FROM warmup_templates')).toHaveLength(4);
  db.none("DELETE FROM users WHERE id='10000000-0000-4000-8000-000000000002'");
  expect(db.many('SELECT coach_id FROM warmup_templates')).toEqual(
    Array(2).fill({ coach_id: '10000000-0000-4000-8000-000000000001' }),
  );
});
