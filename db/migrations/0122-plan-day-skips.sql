-- Spec 109. Additive: leave the table in place on an application rollback.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE plan_day_skips (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  plan_day_id UUID NOT NULL UNIQUE REFERENCES plan_days(id) ON DELETE CASCADE,
  student_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id UUID NOT NULL,
  reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 200 AND NOT (reason ~ '^\s|\s$')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
  message_id UUID REFERENCES messages(id) ON DELETE SET NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  decided_at TIMESTAMPTZ,
  CHECK ((status = 'pending') = (decided_at IS NULL))
);

CREATE INDEX plan_day_skips_student_status_idx ON plan_day_skips (student_id, status, requested_at DESC);
CREATE INDEX plan_day_skips_message_idx ON plan_day_skips (message_id);
COMMIT;
