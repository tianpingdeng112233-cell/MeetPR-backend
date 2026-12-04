import { expect, it } from 'vitest';
import {
  createBaseUsers,
  createPlanSchema,
  makeMigrationDb,
  runMigration,
} from '../helpers/migrations';
import { migrateCoachSignup } from '../helpers/coachSignupMigration';

function populated() {
  const mem = makeMigrationDb();
  createBaseUsers(mem);
  runMigration(mem, 'db/migrations/0003.5-init-profile-tables.sql');
  mem.public.none(
    "insert into coach_profiles(user_id,display_name) select id,'original' from users where role='coach'",
  );
  return mem;
}

it('preserves populated users and profiles, skips the old tour, and groups phone uniqueness by coach status', () => {
  const mem = populated();
  const users = () => mem.public.many('select * from users order by id') as unknown[];
  createPlanSchema(mem);
  runMigration(mem, 'db/migrations/0003.6-init-bind-requests.sql');
  mem.public.none(
    "insert into bind_requests(coach_id,student_id,status,expired_at) values('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000003','accepted',now())",
  );
  const history = () =>
    ['plans', 'plan_days', 'plan_exercises', 'bind_requests'].map(
      (table) => mem.public.many('select * from ' + table + ' order by id') as unknown[],
    );
  const beforeHistory = history();
  const before = users();
  migrateCoachSignup(mem);
  expect(users()).toEqual(before);
  expect(history()).toEqual(beforeHistory);
  const profiles = mem.public.many('select display_name,tour_completed_at from coach_profiles');
  expect(profiles).toEqual(
    Array(2).fill({ display_name: 'original', tour_completed_at: expect.any(Date) }),
  );
  const insert = (role: string) => {
    mem.public.none(
      `insert into users(phone,role,password_hash) values ('+8613800010001','${role}','disabled')`,
    );
  };
  insert('coached_student');
  expect(() => {
    insert('self_train_student');
  }).toThrow();
  expect(() => {
    insert('coach');
  }).toThrow();
});

it('aborts before any schema or user changes when two non-coaches share a phone', () => {
  const mem = populated();
  mem.public.none(
    "alter table users drop constraint users_phone_key; insert into users(phone,role,password_hash) values ('+8613800010003','self_train_student','disabled')",
  );
  const before = mem.public.many('select * from users order by id');
  expect(() => {
    migrateCoachSignup(mem);
  }).toThrow('DUPLICATE_PHONE_IN_ROLE_GROUP');
  expect(mem.public.many('select * from users order by id')).toEqual(before);
  expect(() => {
    mem.public.many('select tour_completed_at from coach_profiles');
  }).toThrow();
});
