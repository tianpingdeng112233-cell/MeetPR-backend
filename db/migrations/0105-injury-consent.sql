-- Spec 126: no implied grant for existing injury information.
BEGIN;

ALTER TABLE student_onboarding_profiles
  ADD COLUMN injury_consent_at TIMESTAMPTZ,
  ADD COLUMN injury_consent_version TEXT,
  ADD COLUMN injury_consent_platform TEXT
    CHECK (injury_consent_platform IS NULL OR injury_consent_platform IN ('ios', 'android'));

-- Append only. Account deletion still cascades per spec 011.
CREATE TABLE injury_consent_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL CHECK (action IN ('grant', 'withdraw', 'reject')),
  notice_version TEXT,
  platform TEXT CHECK (platform IS NULL OR platform IN ('ios', 'android')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (action <> 'grant' OR (notice_version IS NOT NULL AND platform IS NOT NULL))
);

COMMIT;
