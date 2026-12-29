-- Spec 107. No historical writes on upgrade.
BEGIN;
SET LOCAL search_path TO public;

CREATE TABLE training_one_rm_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lift TEXT NOT NULL CHECK (lift IN ('squat', 'bench', 'deadlift')),
  from_kg NUMERIC(6,2),
  to_kg NUMERIC(6,2),
  -- coach / backfill / baseline rows are anchors: later automatic values are
  -- recomputed from evidence that settled after effective_at.
  source TEXT NOT NULL CHECK (source IN ('training', 'meet', 'coach', 'backfill', 'baseline')),
  source_date DATE,
  set_log_id UUID REFERENCES set_logs(id) ON DELETE SET NULL,
  meet_result_id UUID REFERENCES meet_results(id) ON DELETE SET NULL,
  actor_id UUID REFERENCES users(id) ON DELETE SET NULL,
  -- Orders rows written in one transaction, where created_at can tie.
  revision BIGSERIAL NOT NULL,
  effective_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  -- Anchor rows only: heaviest qualifying set that was not evidence when the
  -- anchor took effect. Set logs allow up to 9999.99.
  history_best_kg NUMERIC(7,2),
  -- Retired raises and correction entries. Never shown to the coach.
  reverted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX training_one_rm_changes_latest
  ON training_one_rm_changes (student_id, lift, revision DESC);

COMMIT;

/* ROLLBACK
DROP TABLE training_one_rm_changes;
*/
