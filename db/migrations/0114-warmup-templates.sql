-- Spec 098. Existing training history needs no backfill.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path TO public;

CREATE TABLE warmup_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coach_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  families TEXT[] NOT NULL,
  content JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX warmup_templates_coach_created_idx ON warmup_templates (coach_id, created_at);

CREATE TABLE plan_day_warmups (
  plan_day_id UUID PRIMARY KEY REFERENCES plan_days(id) ON DELETE CASCADE,
  overrides JSONB,
  frozen JSONB,
  frozen_at TIMESTAMPTZ,
  done_at TIMESTAMPTZ,
  CHECK (done_at IS NULL OR frozen IS NOT NULL)
);

COMMIT;

/* ROLLBACK
BEGIN;
SET search_path TO public;
DROP TABLE plan_day_warmups;
DROP TABLE warmup_templates;
COMMIT;
*/
