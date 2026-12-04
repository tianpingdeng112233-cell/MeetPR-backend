BEGIN;

ALTER TABLE users ADD COLUMN suspended_at timestamptz,
                  ADD COLUMN suspended_by uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX users_suspended_idx ON users(id) WHERE suspended_at IS NOT NULL;
ALTER TABLE messages ADD COLUMN removed_at timestamptz,
                     ADD COLUMN removed_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE feedback ADD COLUMN removed_at timestamptz,
                     ADD COLUMN removed_by uuid REFERENCES users(id) ON DELETE SET NULL;

CREATE TABLE content_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reported_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  reason text NOT NULL CHECK (reason IN ('harassment','sexual','ad_fraud','illegal','other')),
  explanation varchar(500),
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz,
  decision text CHECK (decision IS NULL OR decision IN ('keep','delete','close')),
  decided_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX content_reports_quota_idx ON content_reports(reporter_id, created_at);
CREATE INDEX content_reports_open_idx ON content_reports(created_at) WHERE closed_at IS NULL;
CREATE TABLE content_report_items (
  report_id uuid NOT NULL REFERENCES content_reports(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('message','feedback')),
  item_id uuid NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (report_id, kind, item_id)
);

COMMIT;
