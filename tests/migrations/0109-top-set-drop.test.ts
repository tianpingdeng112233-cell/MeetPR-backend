import { describe, expect, it } from 'vitest';
import { makeMigrationDb, runMigration } from '../helpers/migrations';

const migration = 'db/migrations/0109-top-set-drop.sql';

function beforeMigration() {
  const mem = makeMigrationDb();
  mem.public.none(`
    CREATE TABLE plan_sets (
      id SERIAL PRIMARY KEY, load_mode TEXT, pct_anchor TEXT, target_pct NUMERIC(4,1),
      intensity_mode TEXT, target_value NUMERIC(6,2), coach_note TEXT
    );
  `);
  return mem;
}

describe('migration 0109 top set drop', () => {
  it('adds a nullable drop without changing any existing row', () => {
    const mem = beforeMigration();
    mem.public.none(`
      INSERT INTO plan_sets (load_mode, pct_anchor, target_pct, intensity_mode, target_value, coach_note)
      VALUES (NULL, NULL, NULL, 'weight', 120, NULL),
             ('pct', 'top_set', 87.5, 'rpe', 9, '慢下放'),
             ('free_weight', NULL, NULL, NULL, NULL, '顶组 -10 kg');
    `);
    const read = () =>
      mem.public.many('SELECT * FROM plan_sets ORDER BY id') as Record<string, unknown>[];
    const before = read();
    runMigration(mem, migration);
    expect(read()).toStrictEqual(before.map((row) => ({ ...row, top_set_drop_kg: null })));
  });

  it('applies to an empty table and enforces mode and bounds even for NULL mode', () => {
    const mem = beforeMigration();
    runMigration(mem, migration);
    mem.public.none(`
      INSERT INTO plan_sets (load_mode, top_set_drop_kg)
      VALUES ('free_weight', 0.5), ('free_weight', 200), (NULL, NULL);
    `);
    for (const values of ["'pct', 10", 'NULL, 10', "'free_weight', 0", "'free_weight', 200.5"]) {
      expect(() => {
        mem.public.none(`INSERT INTO plan_sets (load_mode, top_set_drop_kg) VALUES (${values})`);
      }).toThrow(/plan_sets_top_set_drop_kg_check/);
    }
  });
});
