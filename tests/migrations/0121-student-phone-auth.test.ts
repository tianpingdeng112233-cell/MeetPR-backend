import { createBaseUsers, makeMigrationDb, runMigration } from '../helpers/migrations';
import { migrateCoachSignup } from '../helpers/coachSignupMigration';
import { it, expect } from 'vitest';
import { migrateStudentPhone, studentPhonePostgres } from '../helpers/studentPhoneMigration';

it('A12 preserves old users and allows old writers after 0121 (pg-mem subset)', () => {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  runMigration(mem, 'db/migrations/0003.5-init-profile-tables.sql');
  runMigration(mem, 'db/migrations/0044-add-admin-role.sql');
  migrateCoachSignup(mem);
  mem.public.none(
    "INSERT INTO users(phone,role,password_hash) VALUES ('+8613800138001','admin','disabled')",
  );
  const users = () =>
    mem.public.many('select * from users order by id') as Record<string, unknown>[];
  const before = users();
  migrateStudentPhone(mem);
  expect(users()).toEqual(
    before.map((row) => ({ ...row, password_set: true, phone_verified_at: null })),
  );
  mem.public.none(
    "insert into users(phone,role,password_hash) values ('+8613800138000','coached_student','disabled')",
  );
  expect(() => {
    mem.public.none(
      "insert into users(phone,role,password_hash) values ('+8613800138001','coached_student','disabled')",
    );
  }).toThrow();
  expect(() => {
    mem.public.none(
      "insert into users(phone,role,password_hash,phone_verified_at) values ('+8613800138001','coached_student','disabled',now())",
    );
  }).toThrow();
  expect(
    mem.public.one("select password_set,phone_verified_at from users where phone='+8613800138000'"),
  ).toEqual({ password_set: true, phone_verified_at: null });
});

const postgres = it.skipIf(process.env.SPEC108_TEST_POSTGRES !== '1');
postgres(
  'A12 runs unmodified 0121 on populated PG17, including legacy password writers',
  async () => {
    const { client, migrate } = await studentPhonePostgres();
    await client.query(`
 INSERT INTO users(phone,role,password_hash) VALUES
 ('+8613800138000','admin','disabled'),('+8613800138000','coach','disabled'),
 ('+8613800138001','self_train_student','disabled');
 INSERT INTO coach_signup_otps(phone_digest,purpose,daily_count) VALUES ('fixture','bind',2);
 INSERT INTO coach_profiles(user_id,display_name) SELECT id,'fixture' FROM users WHERE role='coach';
 `);
    const snapshot = async () =>
      Promise.all(
        ['users', 'coach_profiles', 'coach_signup_otps'].map(
          async (table) =>
            (
              await client.query<{ row: unknown }>(
                "SELECT to_jsonb(t) - 'phone_verified_at' - 'password_set' AS row FROM " +
                  table +
                  ' t ORDER BY 1',
              )
            ).rows,
        ),
      );
    const phoneIndexes = async () =>
      (
        await client.query<{ indexdef: string }>(
          "SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND tablename='users' ORDER BY indexname",
        )
      ).rows;
    const beforeIndexes = await phoneIndexes();
    const before = await snapshot();
    await migrate('0121-student-phone-auth');
    expect(await snapshot()).toEqual(before);
    expect(await phoneIndexes()).toEqual(beforeIndexes);
    await client.query(
      "INSERT INTO users(phone,role,password_hash) VALUES ('+8613800138002','coached_student','disabled')",
    );
    expect((await client.query('select password_set, phone_verified_at from users')).rows).toEqual(
      Array(4).fill({ password_set: true, phone_verified_at: null }),
    );
    await expect(
      client.query(
        "INSERT INTO users(phone,role,password_hash) VALUES ('+8613800138000','coached_student','disabled')",
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'users_phone_role_key' });
    await expect(
      client.query(
        "INSERT INTO users(phone,role,password_hash,phone_verified_at) VALUES ('+8613800138000','coached_student','disabled',now())",
      ),
    ).rejects.toMatchObject({ code: '23505', constraint: 'users_phone_role_key' });
    await client.query(
      "UPDATE users SET password_set=false WHERE role='coached_student'; UPDATE users SET password_hash='rotated' WHERE role='coached_student'",
    );
    expect(
      (await client.query("SELECT password_set FROM users WHERE role='coached_student'")).rows,
    ).toEqual([{ password_set: false }]);
    await client.query(
      "INSERT INTO coach_signup_otps(phone_digest,purpose) VALUES ('legacy','reset'),('new','student_change')",
    );
    await expect(
      client.query("UPDATE coach_signup_otps SET purpose='invalid'"),
    ).rejects.toMatchObject({ code: '23514' });
  },
);
