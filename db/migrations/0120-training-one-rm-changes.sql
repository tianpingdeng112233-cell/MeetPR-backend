-- Spec 107. No historical writes on upgrade.
BEGIN;
SET LOCAL search_path TO public;

CREATE TABLE training_one_rm_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  lift TEXT NOT NULL CHECK (lift IN ('squat', 'bench', 'deadlift')),
  from_kg NUMERIC(6,2),
  to_kg NUMERIC(6,2),
  -- coach / baseline rows are anchors. training / meet / backfill rows are
  -- automatic: recomputed from what the anchor had not seen yet (see the two
  -- columns below). backfill is the launch-time adoption, never shown as news.
  source TEXT NOT NULL CHECK (source IN ('training', 'meet', 'coach', 'backfill', 'baseline')),
  source_date DATE,
  -- Plain ids on purpose. A foreign key would make every recompute lock the
  -- set, meet or coach row and deadlock with a delete of that row.
  set_log_id UUID,
  meet_result_id UUID,
  actor_id UUID,
  -- Orders rows written in one transaction, where created_at can tie.
  revision BIGSERIAL NOT NULL,
  effective_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  -- Anchor rows only: the heaviest qualifying set already logged when the
  -- anchor was written. Only a heavier set counts. Set logs allow up to 9999.99.
  history_best_kg NUMERIC(7,2),
  -- Anchor rows only: {meet_result_id: kg} for every meet that already held
  -- this lift. Only a new meet, or one edited above this, counts.
  known_meets JSONB,
  -- Retired raises and correction entries. Never shown to the coach.
  reverted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX training_one_rm_changes_latest
  ON training_one_rm_changes (student_id, lift, revision DESC);

-- Athletes whose training 1RMs must be recomputed. Written with (or right
-- after) the change that calls for it, cleared by the recompute that has seen
-- it. seq tells a recompute whether another change arrived while it ran.
CREATE TABLE training_one_rm_pending (
  student_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  seq BIGINT NOT NULL DEFAULT 1,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;

/* ROLLBACK
DROP TABLE training_one_rm_pending;
DROP TABLE training_one_rm_changes;
*/
