import { readFileSync } from 'node:fs';
import { ids } from './bindEval';

export const squat = ids.exercise;
export const bench = '70000000-0000-4000-8000-000000000002';
export const deadlift = '70000000-0000-4000-8000-000000000003';
export const custom = '70000000-0000-4000-8000-000000000004';
export const migration = () => readFileSync('db/migrations/0117-self-train.sql', 'utf8');

export const beforeMigration = `
CREATE TABLE users(id uuid primary key, role text, suspended_at timestamptz, timezone text default 'Asia/Shanghai');
INSERT INTO users(id,role) VALUES ('${ids.coach}','coach'),('${ids.otherCoach}','admin'),
('${ids.boundStudent}','coached_student'),('${ids.selfTrainStudent}','self_train_student');
CREATE TABLE user_identities(user_id uuid,provider text,apple_refresh_token text);
CREATE TABLE exercises(id uuid primary key, name text, name_en text, created_by_coach_id uuid,
 canonical_exercise_id uuid, exercise_type text default 'main_lift', main_lift_family text,
 is_competition_lift boolean default false, competition_stance text, muscle_groups text[] default '{}',
 equipment text[] default '{}', movement_pattern text[] default '{}', created_at timestamptz default now());
INSERT INTO exercises(id,name,created_by_coach_id) VALUES
 ('${squat}','竞技深蹲',null), ('${bench}','竞技卧推',null), ('${deadlift}','传统硬拉',null), ('${custom}','教练动作','${ids.coach}');
CREATE TABLE bind_requests(student_id uuid,coach_id uuid,status text);
INSERT INTO bind_requests VALUES ('${ids.boundStudent}','${ids.coach}','accepted');
CREATE TABLE plans(id uuid primary key,trainee_id uuid,status text);
CREATE TABLE plan_days(id uuid primary key,plan_id uuid);
CREATE TABLE plan_exercises(plan_day_id uuid,exercise_id uuid);
CREATE TABLE set_logs(student_id uuid,exercise_id uuid,completed boolean,failed boolean default false,assumed boolean default false,filled_by text,is_warmup boolean default false);
CREATE TABLE plan_import_items(coach_id uuid,trainee_id uuid,plan_id uuid,content jsonb);
CREATE TABLE student_events(id uuid);
CREATE TABLE training_sessions(id uuid);
CREATE TABLE student_signals(id uuid);
CREATE TABLE notification_outbox(id uuid);
`;
export const afterMigration = `INSERT INTO users(id,role) VALUES ('${ids.freeStudent}','coached_student')`;
