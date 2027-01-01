import { expect, it } from 'vitest';
import {
  createBaseUsers,
  createPlanSchema,
  makeMigrationDb,
  runMigration,
} from '../helpers/migrations';

const MIGRATION = 'db/migrations/0115-warmup-catalog.sql';
const SYSTEM = "id::TEXT LIKE '00000000-0000-0000-ca72-%'";

it('0115 adds 24 warm-up exercises once and leaves existing rows, same-name custom ones included, alone', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  createPlanSchema(mem);
  const db = mem.public;
  runMigration(mem, 'db/migrations/0078-exercise-adoption.sql');
  const coach = (db.one("SELECT id FROM users WHERE role = 'coach' LIMIT 1") as { id: string }).id;
  db.none(`INSERT INTO exercises (name, exercise_type, muscle_groups, equipment, created_by_coach_id)
    VALUES ('ytwl', 'accessory', ARRAY['shoulder'], ARRAY['band'], '${coach}')`);
  const rows = () =>
    db.many(`SELECT * FROM exercises WHERE NOT (${SYSTEM}) ORDER BY id`) as Record<
      string,
      unknown
    >[];
  const before = rows();

  runMigration(mem, MIGRATION);
  runMigration(mem, MIGRATION);

  const added = db.many(`SELECT * FROM exercises WHERE ${SYSTEM}`) as Record<string, unknown>[];
  expect(added).toHaveLength(24);
  expect(new Set(added.map((row) => row.name)).size).toBe(24);
  for (const row of added) {
    expect(row).toMatchObject({
      exercise_type: 'accessory',
      main_lift_family: null,
      movement_pattern: ['warm_up'],
      created_by_coach_id: null,
      canonical_exercise_id: null,
    });
  }
  expect(rows()).toEqual(before);
});
