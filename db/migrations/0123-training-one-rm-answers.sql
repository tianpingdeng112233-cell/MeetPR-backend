-- Spec 111: only the last answer per student and lift, shared across coaches.
BEGIN;
SET search_path TO public;

CREATE TABLE IF NOT EXISTS training_one_rm_answers (
  student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lift TEXT NOT NULL CHECK (lift IN ('squat', 'bench', 'deadlift')),
  answered_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (student_id, lift)
);

COMMIT;

/* ROLLBACK
BEGIN;
SET search_path TO public;
DROP TABLE IF EXISTS training_one_rm_answers;
COMMIT;
*/
