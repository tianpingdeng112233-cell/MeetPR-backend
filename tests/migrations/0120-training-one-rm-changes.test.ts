import { expect, it } from 'vitest';
import { createBaseUsers, makeMigrationDb, runMigration } from '../helpers/migrations';

it.each([false, true])(
  '0120 adds only two empty tables and preserves history (populated=%s)',
  (populated) => {
    const mem = makeMigrationDb();
    createBaseUsers(mem);
    const db = mem.public;
    db.none(`CREATE TABLE set_logs (id uuid PRIMARY KEY,weight_kg numeric,reps int);
 CREATE TABLE meet_results (id uuid PRIMARY KEY,deadlift_best_kg numeric);
 CREATE TABLE student_onboarding_profiles (squat_1rm_kg numeric);
 CREATE TABLE student_events (event_type text, payload jsonb);`);
    if (populated)
      db.none(`INSERT INTO set_logs VALUES('20000000-0000-4000-8000-000000000001',155,3);
 INSERT INTO meet_results VALUES(gen_random_uuid(),170);
 INSERT INTO student_onboarding_profiles VALUES(152.5);
 INSERT INTO student_events VALUES('pr_e1rm','{"weight_kg":155}');`);
    else db.none('DELETE FROM users');
    const snapshot = () =>
      [...db.listTables()].map((t) => [
        t.name,
        db.query('select * from ' + t.name + ' limit 0').fields.map((f) => f.name),
        db.many('select * from ' + t.name),
      ]);
    const before = snapshot();
    runMigration(mem, 'db/migrations/0120-training-one-rm-changes.sql');
    const added = ['training_one_rm_changes', 'training_one_rm_pending'];
    expect(snapshot().filter(([name]) => !added.includes(String(name)))).toEqual(before);
    for (const table of added) expect(db.many('select * from ' + table)).toEqual([]);
    if (!populated) return;
    db.none(`INSERT INTO training_one_rm_changes(student_id,lift,source,set_log_id,to_kg)
 VALUES ('10000000-0000-4000-8000-000000000003','squat','training','20000000-0000-4000-8000-000000000001',155);
 DELETE FROM set_logs;`);
    expect(
      db.many(
        'select history_best_kg, effective_at is not null as timed from training_one_rm_changes',
      ),
    ).toEqual([{ history_best_kg: null, timed: true }]);
    db.none("UPDATE training_one_rm_changes SET source='baseline'");
    // A plain id: deleting the set neither blocks on nor rewrites the audit row.
    expect(db.many('select set_log_id,to_kg from training_one_rm_changes')).toEqual([
      { set_log_id: '20000000-0000-4000-8000-000000000001', to_kg: 155 },
    ]);
    expect(() => {
      db.none("UPDATE training_one_rm_changes SET source='other'");
    }).toThrow();
    expect(() => {
      db.none("UPDATE training_one_rm_changes SET lift='other'");
    }).toThrow();
  },
);
