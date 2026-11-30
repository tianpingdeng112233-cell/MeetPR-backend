-- Holds storage cleanup intents only until the idempotent object delete succeeds.
-- Old clients and previous server versions can continue using the existing tables.
BEGIN;

CREATE TABLE IF NOT EXISTS public.set_video_object_deletions (
  oss_key TEXT PRIMARY KEY,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS set_video_object_deletions_next_attempt
  ON public.set_video_object_deletions (next_attempt_at);
COMMIT;

-- Application rollback: retain this table and drain outstanding keys with
-- the worker before considering its removal. No historical data is backfilled.
