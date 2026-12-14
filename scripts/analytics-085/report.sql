-- All statements run on a single read-only snapshot. See README for window semantics.
\set ON_ERROR_STOP on
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path TO pg_catalog, public;
SET LOCAL TIME ZONE 'UTC';
SET LOCAL statement_timeout = '60s';
SET LOCAL jit = off;

-- Quote all four caller parameters as literals. The SQL fragments below are fixed
-- source text, never constructed from input, user fields or database records.
SELECT :'history'::timestamptz <= :'since'::timestamptz
   AND :'since'::timestamptz < :'until'::timestamptz
   AND :'until'::timestamptz <= :'observed'::timestamptz
   AND :'observed'::timestamptz <= transaction_timestamp() AS valid_window \gset
\if :valid_window
\else
  \echo Invalid observation window
  SELECT 1/0;
\endif
SELECT $sql$
 people AS (
   SELECT id FROM users WHERE NOT is_test
 ), bonds AS (
   SELECT b.id bond, b.student_id student, b.coach_id coach, b.responded_at bound,
          coalesce(b.ended_at,'infinity') ended
   FROM bind_requests b
   JOIN people c ON c.id=b.coach_id JOIN people s ON s.id=b.student_id
   WHERE b.status IN ('accepted','ended') AND b.responded_at < (SELECT cutoff FROM win)
     AND (b.status='accepted' OR b.ended_at IS NOT NULL)
 ), published AS (
   SELECT b.*, p.id plan, p.published_at published, p.start_date, p.end_date
   FROM bonds b JOIN plans p ON p.coach_id=b.coach AND p.trainee_id=b.student
   WHERE p.published_at >= b.bound AND p.published_at < b.ended
     AND p.published_at < (SELECT cutoff FROM win)
 ), slots AS (
   -- Set index is the zero-based prescription position, even with gaps.
   SELECT plan_exercise_id, set_type, row_number() OVER
     (PARTITION BY plan_exercise_id ORDER BY set_number)-1 AS idx
   FROM plan_sets
 ), evidence AS (
   SELECT p.bond,p.student,p.coach,p.ended,p.plan,d.id AS day_id,x.id AS line,
          coalesce(e.canonical_exercise_id,e.id) exercise,
          coalesce(c.main_lift_family,e.main_lift_family) family,
          l.id log_id,l.set_index,l.logged_at logged,l.logged_date,
          s.idx IS NULL AS extra, (l.completed OR l.failed) AND NOT l.assumed AND l.filled_by IS NULL AS actual
   FROM published p JOIN plan_days d ON d.plan_id=p.plan
   JOIN plan_exercises x ON x.plan_day_id=d.id
   JOIN set_logs l ON l.plan_exercise_id=x.id AND l.student_id=p.student
   JOIN exercises e ON e.id=x.exercise_id
   LEFT JOIN exercises c ON c.id=e.canonical_exercise_id
   LEFT JOIN slots s ON s.plan_exercise_id=x.id AND s.idx=l.set_index
   WHERE l.logged_at >= p.published AND l.logged_at < p.ended
     AND l.logged_at < (SELECT cutoff FROM win)
     AND NOT l.is_warmup AND NOT l.adhoc AND s.set_type IS DISTINCT FROM 'warmup'
 ), logs AS (SELECT * FROM evidence WHERE actual)
$sql$ AS business \gset

SELECT $sql$
 activity AS (
   SELECT e.event_id,e.user_id AS actor,e.name,e.ts_client AS at_time,
          e.props AS p,e.props->>'action' AS action,e.props->>'stage' AS stage,
          e.props->>'kind' AS kind,lower(e.props->>'operation_id') AS op,
          lower(e.props->>'plan_day_id') AS day_key,
          lower(e.props->>'plan_exercise_id') AS line_key,
          e.platform,
          CASE WHEN e.app_version ~ '^[a-zA-Z0-9._+-]{1,40}$' THEN e.app_version END AS version,
          CASE WHEN e.build ~ '^[a-zA-Z0-9._+-]{1,64}$' THEN e.build END AS build
   FROM events e JOIN people u ON u.id=e.user_id CROSS JOIN win w
   WHERE e.schema_version=2 AND e.ts_server<=w.cutoff AND e.ts_client<=w.cutoff
     AND e.ts_client>=w.history
     AND ((e.name='student_action' AND e.role='coached_student' AND e.platform IN ('android','ios'))
       OR (e.name='coach_action' AND e.platform='web' AND e.role='coach'))
 )
$sql$ AS activity \gset

\ir outcomes.sql
\ir delivery.sql
\ir feedback.sql
\ir review.sql
\ir messages.sql
\ir reuse.sql
\ir operations.sql
\ir workspace.sql
\ir storage.sql
COMMIT;
