BEGIN;
ALTER TABLE set_logs ADD COLUMN filled_by TEXT CHECK (filled_by IN ('hold', 'silent'));
ALTER TABLE plan_day_completions DROP CONSTRAINT plan_day_completions_source_check;
ALTER TABLE plan_day_completions ADD CONSTRAINT plan_day_completions_source_check
  CHECK (source IN ('auto', 'manual', 'backfill', 'silent'));
COMMIT;
