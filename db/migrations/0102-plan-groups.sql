BEGIN;

CREATE TABLE plan_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coach_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  trainee_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE plans ADD COLUMN group_id UUID REFERENCES plan_groups(id) ON DELETE SET NULL;
CREATE INDEX plans_group_id ON plans(group_id) WHERE group_id IS NOT NULL;

COMMIT;
