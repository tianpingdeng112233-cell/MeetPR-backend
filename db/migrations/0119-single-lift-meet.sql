BEGIN;
SET search_path TO public;

ALTER TABLE meet_results
  ADD COLUMN IF NOT EXISTS event TEXT NOT NULL DEFAULT 'three_lift'
    CHECK (event IN ('three_lift', 'bench', 'deadlift'));

ALTER TABLE student_onboarding_profiles
  ADD COLUMN IF NOT EXISTS competition_event TEXT NOT NULL DEFAULT 'three_lift'
    CHECK (competition_event IN ('three_lift', 'bench', 'deadlift'));

COMMIT;
