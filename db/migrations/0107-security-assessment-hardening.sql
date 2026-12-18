-- Forward only. 留存不少于 180 天，清理策略另定。No automatic expiry.
-- Audit identifiers are snapshots. Account deletion, report cascades and word
-- removal must neither erase these records nor be blocked by references here.
BEGIN;

CREATE TABLE user_operation_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid,
  role text,
  op_type text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  src_ip text,
  src_port integer CHECK (src_port BETWEEN 1 AND 65535),
  src_port_source text NOT NULL CHECK (src_port_source IN ('header', 'proxy')),
  dest_host text,
  dest_path text NOT NULL,
  http_method text NOT NULL,
  status_code integer NOT NULL,
  user_agent text,
  app_platform text,
  app_version text,
  request_id text NOT NULL
);
CREATE INDEX user_operation_logs_user_time_idx ON user_operation_logs(user_id, occurred_at);
CREATE INDEX user_operation_logs_request_idx ON user_operation_logs(request_id);

CREATE TABLE content_filter_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid,
  location text NOT NULL CHECK (location IN ('chat','feedback','marker','nickname')),
  event_type text NOT NULL CHECK (event_type IN ('hit','filter_unavailable')),
  word_id uuid,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  request_id text NOT NULL,
  CHECK ((event_type = 'hit') = (word_id IS NOT NULL))
);
CREATE INDEX content_filter_events_user_time_idx ON content_filter_events(user_id, occurred_at);
CREATE INDEX content_filter_events_time_idx ON content_filter_events(occurred_at);

CREATE TABLE account_action_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL,
  target_user_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('suspend','restore','delete','keep','close')),
  report_id uuid,
  review_id uuid,
  reason varchar(500),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  request_id text NOT NULL
);
CREATE INDEX account_action_history_target_time_idx ON account_action_history(target_user_id, occurred_at);
CREATE INDEX account_action_history_report_idx ON account_action_history(report_id);

COMMIT;
-- Rollback: revert the application first. Keep the tables and records in place
-- through retention and any evidence holds. Schema removal requires a separately
-- approved forward migration after backup. Do not drop data on application rollback.
