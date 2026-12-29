-- Spec 103. Run with psql -v ON_ERROR_STOP=1 -f db/migrations/0118-batch-import.sql
-- against the intended schema. Do not wrap the file in a single transaction.
-- Retry: each numbered phase commits independently. On error, close the
-- failed session or ROLLBACK, verify the last COMMIT and fix the cause.
-- Resume at the first uncommitted phase, including its BEGIN. For example:
-- sed -n '/^-- Phase 3:/,$p' db/migrations/0118-batch-import.sql | psql -v ON_ERROR_STOP=1 -f -
-- Never repeat committed ADD/CREATE phases or drop data to retry.
-- Keep the old backend until every phase, including validation, succeeds.

-- Phase 1: release the plans lock before touching any other table.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE plans
  ADD COLUMN imported_history boolean NOT NULL DEFAULT false,
  ADD COLUMN date_estimated boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT plans_imported_history_check
    CHECK (NOT imported_history OR (status = 'completed' AND published_at IS NULL)) NOT VALID;
COMMIT;

-- Phase 2: existing runs are single and already have trainees.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE plan_import_runs
  ADD COLUMN mode text NOT NULL DEFAULT 'single',
  ADD COLUMN week_call_limit integer NOT NULL DEFAULT 8,
  ALTER COLUMN trainee_id DROP NOT NULL,
  ADD CONSTRAINT plan_import_runs_mode_check CHECK (mode IN ('single', 'batch')) NOT VALID,
  ADD CONSTRAINT plan_import_runs_week_call_limit_check CHECK (week_call_limit >= 8) NOT VALID,
  ADD CONSTRAINT plan_import_runs_single_trainee
    CHECK (mode <> 'single' OR trainee_id IS NOT NULL) NOT VALID;
COMMIT;

-- Phase 3: scan existing plans without the ADD COLUMN lock.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE plans VALIDATE CONSTRAINT plans_imported_history_check;
COMMIT;

-- Phase 4: validate existing runs separately.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE plan_import_runs
  VALIDATE CONSTRAINT plan_import_runs_mode_check,
  VALIDATE CONSTRAINT plan_import_runs_week_call_limit_check,
  VALIDATE CONSTRAINT plan_import_runs_single_trainee;
COMMIT;

-- Phase 5: ordinary index build can block writes to runs, but holds no
-- ALTER TABLE lock. Schedule this phase during low write traffic.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE INDEX plan_import_batch_quota_idx ON plan_import_runs (coach_id, created_at)
  WHERE mode = 'batch';
COMMIT;

-- Phase 6: only the new, empty table needs these indexes.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE plan_import_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  coach_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_key uuid NOT NULL,
  student_label text NOT NULL CHECK (length(student_label) BETWEEN 1 AND 60),
  trainee_id uuid REFERENCES users(id) ON DELETE CASCADE,
  plan_id uuid UNIQUE REFERENCES plans(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  start_date date NOT NULL,
  plan_weeks smallint NOT NULL CHECK (plan_weeks BETWEEN 1 AND 12),
  date_estimated boolean NOT NULL,
  content_hash text NOT NULL CHECK (length(content_hash) <= 64),
  content jsonb,
  review jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  assigned_at timestamptz,
  UNIQUE (coach_id, client_key),
  CHECK ((trainee_id IS NULL AND plan_id IS NULL AND assigned_at IS NULL AND content IS NOT NULL)
      OR (trainee_id IS NOT NULL AND plan_id IS NOT NULL AND assigned_at IS NOT NULL
          AND content IS NULL AND review IS NULL))
);
CREATE INDEX plan_import_unassigned_idx ON plan_import_items (coach_id, student_label)
  WHERE trainee_id IS NULL;
CREATE INDEX plan_import_assigned_idx ON plan_import_items (coach_id, assigned_at);
CREATE INDEX plan_import_trainee_idx ON plan_import_items (trainee_id);
COMMIT;

-- Roll back the web client first. Keep the schema and all data.
-- Do not roll back just the backend if any of these exist:
--   plans WHERE imported_history
--   plan_import_runs WHERE mode = 'batch'
--   plan_import_items WHERE plan_id IS NULL (even without a batch run)
-- Old code can expose history, miscount quota or delete exercises required
-- by unassigned items. Retain the compatible backend and deletion guard
-- until a backup is verified and David approves the data handling plan.
