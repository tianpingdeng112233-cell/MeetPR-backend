import { expect, it } from 'vitest';
import { createBaseUsers, makeMigrationDb, runMigration } from '../helpers/migrations';

it('preserves existing accounts, conversations, messages and feedback during 0093', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  mem.public.none(`CREATE TABLE plan_exercises(id uuid PRIMARY KEY);
    CREATE TABLE attachments(id uuid PRIMARY KEY, kind text NOT NULL,
      CONSTRAINT attachments_kind_check CHECK (kind IN ('set_video','onboarding_video','onboarding_doc')))`);
  runMigration(mem, 'db/migrations/0006-init-feedback.sql');
  runMigration(mem, 'db/migrations/0045-init-chat.sql');
  const coach = '10000000-0000-4000-8000-000000000001';
  const student = '10000000-0000-4000-8000-000000000003';
  const conversation = '20000000-0000-4000-8000-000000000001';
  mem.public
    .none(`INSERT INTO conversations(id,coach_id,student_id) VALUES ('${conversation}','${coach}','${student}');
    INSERT INTO messages(conversation_id,seq,sender_id,kind,body,client_id)
      VALUES ('${conversation}',1,'${coach}','text','existing message','original');
    INSERT INTO feedback(coach_id,student_id,text) VALUES ('${coach}','${student}','existing feedback');`);
  const tables = ['users', 'conversations', 'messages', 'feedback'];
  const before = tables.map(
    (table) => mem.public.many(`SELECT * FROM ${table}`) as Record<string, unknown>[],
  );
  runMigration(mem, 'db/migrations/0093-report-unbind-suspend.sql');
  tables.forEach((table, i) => {
    const fields =
      table === 'users'
        ? { suspended_at: null, suspended_by: null }
        : table === 'conversations'
          ? {}
          : { removed_at: null, removed_by: null };
    expect(mem.public.many(`SELECT * FROM ${table}`)).toEqual(
      before[i]?.map((row) => ({ ...row, ...fields })),
    );
  });
});
