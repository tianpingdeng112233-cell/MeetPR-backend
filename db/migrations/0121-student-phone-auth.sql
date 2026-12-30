BEGIN;
-- Fail fast instead of queueing every login behind the users lock.
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path TO public;

ALTER TABLE users
  ADD COLUMN phone_verified_at TIMESTAMPTZ,
  ADD COLUMN password_set BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE coach_signup_otps DROP CONSTRAINT coach_signup_otps_purpose_check;
ALTER TABLE coach_signup_otps ADD CONSTRAINT coach_signup_otps_purpose_check
  CHECK (purpose IS NULL OR purpose IN (
    'register', 'login', 'reset', 'bind',
    'student_login', 'student_register', 'student_reset',
    'student_bind', 'student_change', 'student_current'
  ));

CREATE TABLE student_sms_daily (
  day DATE PRIMARY KEY,
  sent INTEGER NOT NULL DEFAULT 0,
  alerted_at TIMESTAMPTZ,
  -- Track each tier separately even when the cap changes during a rollout.
  cap_alerted_at TIMESTAMPTZ
);

COMMIT;
