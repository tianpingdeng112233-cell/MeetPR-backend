import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createBaseUsers, makeMigrationDb, runMigration } from '../helpers/migrations';

const path = 'db/migrations/0123-training-one-rm-answers.sql';
const student = '10000000-0000-4000-8000-000000000003';

it.each([false, true])(
  '111 A16 preserves history on upgrade and rollback (populated=%s)',
  (populated) => {
    const mem = makeMigrationDb();
    const db = mem.public;
    createBaseUsers(mem);
    runMigration(mem, 'db/migrations/0013-init-onboarding-profiles.sql');
    db.none(`
    CREATE TABLE student_events (student_id uuid, event_type text, payload jsonb);
    CREATE TABLE set_logs (student_id uuid, weight_kg numeric, reps int, e1rm_confidence text);
    CREATE TABLE meet_results (student_id uuid, squat_best_kg numeric, updated_at timestamptz);
  `);
    if (populated) {
      db.none(`
      INSERT INTO student_onboarding_profiles (user_id, squat_1rm_kg) VALUES ('${student}',152.5);
      INSERT INTO student_events VALUES ('${student}','pr_e1rm','{"metric":"actual_weight","weight_kg":155}');
      INSERT INTO set_logs VALUES ('${student}',155,3,'normal');
      INSERT INTO meet_results VALUES ('${student}',160,now());
    `);
    } else db.none('DELETE FROM users');
    const history = () =>
      ['users', 'student_onboarding_profiles', 'student_events', 'set_logs', 'meet_results'].map(
        (table) => db.many('SELECT * FROM ' + table) as unknown[],
      );
    const before = history();
    runMigration(mem, path);
    expect(history()).toEqual(before);
    expect(db.many('SELECT * FROM training_one_rm_answers')).toEqual([]);
    const rollback = readFileSync(path, 'utf8').split('/* ROLLBACK')[1]?.split('*/')[0];
    if (!rollback) throw new Error('Missing rollback SQL');
    db.none(rollback);
    expect(db.getTable('training_one_rm_answers', true)).toBeNull();
    expect(history()).toEqual(before);
  },
);

it('111 A16 enforces one answer per student and lift and cascades account deletion', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  runMigration(mem, path);
  const db = mem.public;
  const answer = (lift: string) => {
    db.none(`INSERT INTO training_one_rm_answers VALUES ('${student}','${lift}',now())`);
  };
  answer('squat');
  answer('bench');
  expect(() => {
    answer('squat');
  }).toThrow();
  expect(() => {
    answer('press');
  }).toThrow();
  expect(() => {
    db.none(`INSERT INTO training_one_rm_answers VALUES ('${student}','deadlift',NULL)`);
  }).toThrow();
  db.none(`DELETE FROM users WHERE id='${student}'`);
  expect(db.many('SELECT * FROM training_one_rm_answers')).toEqual([]);
});
