import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { makeMigrationDb, registerJsonbFunctions, runMigration } from '../helpers/migrations';

const path = 'db/migrations/0113-plan-exercise-tempo.sql';

it.each([false, true])('0113 preserves all columns and rolls back (populated=%s)', (populated) => {
  const mem = makeMigrationDb();
  const db = mem.public;
  registerJsonbFunctions(mem);
  db.none(`CREATE TABLE plan_exercises (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), plan_day_id uuid DEFAULT gen_random_uuid(),
    exercise_id uuid DEFAULT gen_random_uuid(), row_key uuid DEFAULT gen_random_uuid(),
    is_main_lift boolean, sort_order int, notes text, target text
  )`);
  if (populated)
    db.none(`INSERT INTO plan_exercises (is_main_lift, sort_order, notes, target)
    VALUES (true, 0, '节奏 310', 'bench'), (false, 2, null, null)`);
  const rows = () =>
    db.many('SELECT * FROM plan_exercises ORDER BY id') as Record<string, unknown>[];
  const before = rows();
  runMigration(mem, path);
  expect(rows()).toEqual(before.map((row) => ({ ...row, tempo: null })));
  for (const bad of ['{}', '"3"', '42', '[]', '[1,2,3,4,5,6]']) {
    expect(() => {
      db.none(`INSERT INTO plan_exercises (tempo) VALUES ('${bad}')`);
    }).toThrow(/check constraint/i);
  }
  db.none(
    `INSERT INTO plan_exercises (tempo) VALUES (NULL), ('[{"seconds":3,"phase":null}]'), ('[1,2,3,4,5]')`,
  );
  db.none('DELETE FROM plan_exercises WHERE sort_order IS NULL');
  const rollback = readFileSync(path, 'utf8').split('/* ROLLBACK')[1]?.split('*/')[0];
  if (!rollback) throw new Error('Missing rollback SQL');
  db.none(rollback);
  expect(rows()).toEqual(before);
});
