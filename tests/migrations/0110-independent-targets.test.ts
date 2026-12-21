import { expect, it } from 'vitest';
import { makeMigrationDb, runMigration } from '../helpers/migrations';

it('0110 preserves old anchors and limits new anchors to explicit percentage targets', () => {
  const mem = makeMigrationDb();
  mem.public.none('CREATE TABLE plan_sets (load_mode TEXT, target_pct NUMERIC)');
  runMigration(mem, 'db/migrations/0063-pct-anchor.sql');
  mem.public.none("INSERT INTO plan_sets VALUES ('pct', NULL, 'e1rm'), (NULL, NULL, NULL)");
  const old = mem.public.many('SELECT * FROM plan_sets');
  runMigration(mem, 'db/migrations/0110-independent-targets.sql');
  expect(mem.public.many('SELECT * FROM plan_sets')).toEqual(old);
  mem.public.none(
    "INSERT INTO plan_sets VALUES ('bodyweight',80,'one_rm'), ('weight_range',75,'top_set')",
  );
  for (const values of [
    "NULL,80,'one_rm'",
    "'weight_range',NULL,'one_rm'",
    "'bodyweight',NULL,'top_set'",
    "'weight_range',80,'other'",
    "'free_weight',80,'one_rm'",
  ]) {
    expect(() => {
      mem.public.none('INSERT INTO plan_sets VALUES (' + values + ')');
    }).toThrow(/plan_sets_pct_anchor_check/);
  }
});
