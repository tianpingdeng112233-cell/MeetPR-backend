BEGIN;
CREATE TABLE IF NOT EXISTS coach_entitlements (
  coach_user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  trial_started_on DATE,
  trial_until DATE,
  vip_tier TEXT CHECK (vip_tier IS NULL OR vip_tier IN ('starter', 'growth', 'senior', 'custom')),
  vip_student_limit INTEGER CHECK (vip_student_limit IS NULL OR vip_student_limit BETWEEN 1 AND 500),
  vip_until DATE,
  legacy_free_until DATE,
  CHECK (vip_until IS NULL OR vip_tier IS NOT NULL),
  CHECK ((vip_tier IS NULL) = (vip_student_limit IS NULL)),
  CHECK (vip_tier IS NULL OR vip_tier <> 'custom' OR vip_student_limit BETWEEN 51 AND 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS coach_entitlement_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  coach_user_id UUID NOT NULL REFERENCES coach_entitlements(coach_user_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('trial_started','admin_set','legacy_backfill')),
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  "before" JSONB,
  "after" JSONB NOT NULL,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coach_entitlement_events_coach_time ON coach_entitlement_events (coach_user_id, created_at DESC);

INSERT INTO coach_entitlements (coach_user_id)
SELECT id FROM users WHERE role = 'coach'
ON CONFLICT (coach_user_id) DO NOTHING;
COMMIT;

