BEGIN;

ALTER TABLE plan_shift_batches
  ADD COLUMN kind TEXT NOT NULL DEFAULT 'shift'
  CHECK (kind IN ('shift', 'student_week'));

CREATE TABLE user_intro_views (
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  intro_key TEXT,
  seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, intro_key)
);

COMMIT;

-- Roll back the application first. Keep this schema to retain student edits.
-- Destructive schema rollback only after backup and approval:
-- BEGIN;
-- DELETE FROM plan_day_shifts WHERE batch_id IN
--   (SELECT id FROM plan_shift_batches WHERE kind = 'student_week');
-- DELETE FROM plan_shift_batches WHERE kind = 'student_week';
-- ALTER TABLE plan_shift_batches DROP COLUMN kind;
-- DROP TABLE user_intro_views;
-- COMMIT;
