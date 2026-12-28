-- Spec 100. Student-owned history stays separate from coaching and activity tables.
-- 只在上线前执行一次。重复执行不报错，但会把两次执行之间新注册、
-- 还没选模式且没有 profile 的学员标成「跟教练」。
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path TO public;

CREATE TABLE IF NOT EXISTS self_train_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  training_mode TEXT CHECK (training_mode IS NULL OR training_mode IN ('coached', 'self')),
  defaults_seeded_at TIMESTAMPTZ,
  sync_seq BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO self_train_profiles (user_id, training_mode)
SELECT id, 'coached' FROM users WHERE role IN ('coached_student', 'self_train_student')
ON CONFLICT (user_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS self_workouts (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision INT NOT NULL CHECK (revision >= 1),
  workout_date DATE NOT NULL,
  name TEXT,
  started_at TIMESTAMPTZ NOT NULL,
  finished_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  paused_seconds INT NOT NULL CHECK (paused_seconds >= 0),
  backfilled BOOLEAN NOT NULL,
  reflection JSONB,
  sync_seq BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  UNIQUE (user_id, sync_seq),
  CHECK ((finished_at IS NULL) = (ended_at IS NULL))
);

CREATE TABLE IF NOT EXISTS self_workout_exercises (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workout_id UUID NOT NULL REFERENCES self_workouts(id) ON DELETE CASCADE,
  position INT NOT NULL,
  exercise_id UUID NOT NULL,
  note TEXT,
  UNIQUE (workout_id, position)
);

-- Keep the student's custom lifts even after the workout or catalog entry disappears.
CREATE TABLE IF NOT EXISTS self_train_exercises (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exercise_id UUID NOT NULL,
  snapshot JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, exercise_id)
);

CREATE TABLE IF NOT EXISTS self_workout_sets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workout_exercise_id UUID NOT NULL REFERENCES self_workout_exercises(id) ON DELETE CASCADE,
  position INT NOT NULL,
  is_warmup BOOLEAN NOT NULL,
  weight_kg NUMERIC(6,2),
  reps INT NOT NULL,
  rpe NUMERIC(3,1),
  failed BOOLEAN NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL,
  UNIQUE (workout_exercise_id, position)
);

CREATE TABLE IF NOT EXISTS self_train_days (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  exercise_ids UUID[] NOT NULL,
  position INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS self_train_days_user_position_idx ON self_train_days (user_id, position);

CREATE TABLE IF NOT EXISTS self_pr_entries (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lift TEXT NOT NULL CHECK (lift IN ('squat', 'bench', 'deadlift')),
  entry_date DATE NOT NULL,
  weight_kg NUMERIC(6,2) NOT NULL CHECK (weight_kg BETWEEN 0 AND 999),
  recorded_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS self_pr_entries_user_lift_recorded_idx
  ON self_pr_entries (user_id, lift, recorded_at);

COMMIT;

/* ROLLBACK (destructive, only after backup and approval)
BEGIN;
DROP TABLE self_pr_entries;
DROP TABLE self_train_days;
DROP TABLE self_train_exercises;
DROP TABLE self_workout_sets;
DROP TABLE self_workout_exercises;
DROP TABLE self_workouts;
DROP TABLE self_train_profiles;
COMMIT;
*/
