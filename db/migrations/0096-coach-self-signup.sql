BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM (
      SELECT phone, (role = 'coach') AS is_coach, count(*) AS n
      FROM users WHERE phone IS NOT NULL GROUP BY phone, (role = 'coach')
    ) AS grouped WHERE n > 1
  ) THEN
    RAISE EXCEPTION 'DUPLICATE_PHONE_IN_ROLE_GROUP';
  END IF;
END;
$$;

ALTER TABLE users DROP CONSTRAINT users_phone_key;
CREATE UNIQUE INDEX users_phone_role_key ON users (phone, (role = 'coach'));

ALTER TABLE coach_profiles ADD COLUMN tour_completed_at TIMESTAMPTZ;
UPDATE coach_profiles SET tour_completed_at = CURRENT_TIMESTAMP;
-- Later profile creation by legacy paths must also skip the signup-only tour.
ALTER TABLE coach_profiles ALTER COLUMN tour_completed_at SET DEFAULT CURRENT_TIMESTAMP;

-- No user FK: deleting the account must not erase first use of a trial.
CREATE TABLE coach_trial_ledger (
  phone_digest TEXT PRIMARY KEY,
  first_trial_on DATE NOT NULL
);

-- One locked row per number shares cooldown and day quota across all purposes.
CREATE TABLE coach_signup_otps (
  phone_digest TEXT PRIMARY KEY,
  purpose TEXT CHECK (purpose IS NULL OR purpose IN ('register', 'login', 'reset', 'bind')),
  account_id UUID,
  code_hash TEXT,
  expires_at TIMESTAMPTZ,
  last_sent_at TIMESTAMPTZ,
  send_day DATE,
  daily_count INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0
);
COMMIT;
