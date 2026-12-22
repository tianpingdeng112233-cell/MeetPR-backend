BEGIN;
SET search_path TO public;

-- Keys survive editor rebuilds. Uniqueness is scoped to the parent plan.
ALTER TABLE plan_exercises ADD COLUMN row_key UUID;
UPDATE plan_exercises SET row_key = id;
ALTER TABLE plan_exercises ALTER COLUMN row_key SET DEFAULT gen_random_uuid();
ALTER TABLE plan_exercises ALTER COLUMN row_key SET NOT NULL;

-- A deleted target is a valid unresolved reference, so there is no FK.
ALTER TABLE plan_sets
  ADD COLUMN ref_row_key UUID,
  ADD COLUMN ref_set_number INT,
  ADD COLUMN pct_lift TEXT,
  ADD CONSTRAINT plan_sets_reference_check CHECK (
    (ref_row_key IS NULL AND ref_set_number IS NULL) OR
    (ref_row_key IS NOT NULL AND ref_set_number IS NOT NULL AND ref_set_number >= 1)
  ),
  ADD CONSTRAINT plan_sets_pct_lift_check CHECK (pct_lift IS NULL OR pct_lift IN ('squat', 'bench', 'deadlift'));

COMMIT;

/* ROLLBACK
-- Revert writers first and back up any new prescriptions before dropping keys.
BEGIN;
SET search_path TO public;
ALTER TABLE plan_sets
  DROP CONSTRAINT plan_sets_reference_check,
  DROP CONSTRAINT plan_sets_pct_lift_check,
  DROP COLUMN ref_row_key,
  DROP COLUMN ref_set_number,
  DROP COLUMN pct_lift;
ALTER TABLE plan_exercises DROP COLUMN row_key;
COMMIT;
*/
