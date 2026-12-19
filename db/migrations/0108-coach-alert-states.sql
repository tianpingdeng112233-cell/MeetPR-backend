-- Additive only: record the first time each coach saw or dismissed an alert.
-- Down: DROP TABLE IF EXISTS coach_alert_states;
BEGIN;
SET search_path TO public;

CREATE TABLE IF NOT EXISTS coach_alert_states (
  coach_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  alert_key TEXT NOT NULL CHECK (char_length(alert_key) BETWEEN 1 AND 200),
  shown_at TIMESTAMPTZ,
  dismissed_at TIMESTAMPTZ,
  PRIMARY KEY (coach_id, alert_key)
);

COMMIT;
