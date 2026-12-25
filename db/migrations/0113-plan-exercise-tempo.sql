BEGIN;
SET search_path TO public;

ALTER TABLE plan_exercises
  ADD COLUMN tempo JSONB,
  ADD CONSTRAINT plan_exercises_tempo_check CHECK (
    tempo IS NULL OR CASE WHEN jsonb_typeof(tempo) = 'array'
      THEN jsonb_array_length(tempo) BETWEEN 1 AND 5
      ELSE FALSE
    END
  );

COMMIT;

/* ROLLBACK
-- Revert writers and back up any new tempo values first.
BEGIN;
SET search_path TO public;
ALTER TABLE plan_exercises
  DROP CONSTRAINT plan_exercises_tempo_check,
  DROP COLUMN tempo;
COMMIT;
*/
