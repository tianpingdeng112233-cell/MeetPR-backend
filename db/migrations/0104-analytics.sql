-- 085. Preserve the first verified upload time independently of later updates.
-- No historical inference. Roll back the binaries only, retaining nullable data.
BEGIN;
ALTER TABLE attachments ADD COLUMN ready_at TIMESTAMPTZ;
CREATE TABLE site_daily_counts (
  day DATE NOT NULL,
  build TEXT NOT NULL CHECK (length(build) BETWEEN 1 AND 32),
  name TEXT NOT NULL CHECK (name IN ('visit', 'trial')),
  total BIGINT NOT NULL DEFAULT 1 CHECK (total > 0),
  PRIMARY KEY (day, build, name)
);
COMMIT;
