import { expect, it } from 'vitest';
import { makeMigrationDb, runMigration } from '../helpers/migrations';

it.each([false, true])(
  '0111 preserves prescriptions and keys existing rows by id (populated=%s)',
  (populated) => {
    const mem = makeMigrationDb();
    const db = mem.public;
    db.none(`
    CREATE TABLE plan_exercises(id UUID PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE plan_sets(id UUID PRIMARY KEY DEFAULT gen_random_uuid(), pct_anchor TEXT, target_pct NUMERIC, top_set_drop_kg NUMERIC, coach_note TEXT);
  `);
    if (populated)
      db.none(`
    INSERT INTO plan_exercises VALUES (gen_random_uuid()), (gen_random_uuid());
    INSERT INTO plan_sets (pct_anchor,target_pct,top_set_drop_kg,coach_note)
    VALUES ('top_set',92,NULL,'慢放'), (NULL,NULL,10,NULL);
  `);
    const old = db.many('SELECT * FROM plan_sets') as Record<string, unknown>[];
    runMigration(mem, 'db/migrations/0111-reference-set.sql');
    expect(db.many('SELECT * FROM plan_sets')).toEqual(
      old.map((set) => ({ ...set, ref_row_key: null, ref_set_number: null, pct_lift: null })),
    );
    expect(db.many('SELECT * FROM plan_exercises')).toEqual(
      db.many('SELECT id FROM plan_exercises').map(({ id }) => ({ id, row_key: id })),
    );
    const fresh = db.one('INSERT INTO plan_exercises (id) VALUES (gen_random_uuid()) RETURNING *');
    expect(fresh.row_key).toEqual(expect.any(String));
    expect(fresh.row_key).not.toBe(fresh.id);
    db.none(
      "INSERT INTO plan_sets (ref_row_key,ref_set_number,pct_anchor) VALUES (gen_random_uuid(),3,'top_set')",
    );
    for (const values of [
      'NULL,1,NULL',
      'gen_random_uuid(),NULL,NULL',
      'gen_random_uuid(),0,NULL',
      "NULL,NULL,'other'",
    ]) {
      expect(() => {
        db.none(
          'INSERT INTO plan_sets (ref_row_key,ref_set_number,pct_lift) VALUES (' + values + ')',
        );
      }).toThrow(/check constraint/i);
    }
  },
);
