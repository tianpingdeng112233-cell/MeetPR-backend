import { expect, it } from 'vitest';
import { makeMigrationDb, runMigration } from '../helpers/migrations';

it.each([false, true])(
  '0112 keeps old shifts and cascades intro views (populated=%s)',
  (populated) => {
    const mem = makeMigrationDb();
    const db = mem.public;
    db.none(`
    CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE plan_shift_batches (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), anchor_date DATE);
  `);
    if (populated) db.none("INSERT INTO plan_shift_batches(anchor_date) VALUES ('2026-12-22')");
    const before: { id: string; anchor_date: Date }[] = db.many('SELECT * FROM plan_shift_batches');
    runMigration(mem, 'db/migrations/0112-student-week-dates.sql');
    expect(db.many('SELECT * FROM plan_shift_batches')).toEqual(
      before.map((row) => ({ ...row, kind: 'shift' })),
    );
    db.none("INSERT INTO plan_shift_batches(kind) VALUES ('student_week')");
    expect(() => {
      db.none("INSERT INTO plan_shift_batches(kind) VALUES ('other')");
    }).toThrow();
    db.none(`
    INSERT INTO users(id) VALUES (gen_random_uuid());
    INSERT INTO user_intro_views(user_id, intro_key) SELECT id, 'student_week_dates' FROM users;
  `);
    expect(db.one('SELECT seen_at FROM user_intro_views').seen_at).toBeInstanceOf(Date);
    db.none('DELETE FROM users');
    expect(db.many('SELECT * FROM user_intro_views')).toEqual([]);
  },
);
