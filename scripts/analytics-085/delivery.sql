-- A send may span sessions, reboots or versions. Attribute once to its first confirmation.
SELECT $sql$
 changes AS (
   SELECT a.*, lower(p->>'send_id') send
   FROM activity a WHERE action='delivery' AND p ? 'send_id'
 ), sends AS (
   SELECT DISTINCT ON (actor,send) actor,send,platform,version,build,at_time confirmed,
          line_key,day_key,lower(p->>'exercise_id') AS exercise_key,lower(p->>'set_log_id') target_log, p->>'set_index' target_idx
   FROM changes WHERE stage='confirm'
   ORDER BY actor,send,at_time,event_id
 ), receipts AS (
   SELECT s.actor,s.send,min(a.ready_at) ready
   FROM sends s JOIN changes r USING (actor,send)
   JOIN attachments a ON a.id::text=lower(r.p->>'attachment_id') AND a.owner_id=s.actor
     AND a.kind='set_video' AND a.status='ready' AND NOT a.is_unlinked_explicit
     AND a.set_log_id::text=lower(r.p->>'set_log_id')
   JOIN set_logs l ON l.id=a.set_log_id AND l.student_id=s.actor
   LEFT JOIN plan_exercises x ON x.id=l.plan_exercise_id
   WHERE r.stage='linked' AND a.ready_at BETWEEN s.confirmed AND (SELECT cutoff FROM win)
     AND (s.target_log IS NOT NULL OR (s.line_key IS NOT NULL AND s.target_idx IS NOT NULL)
          OR (l.adhoc AND s.line_key IS NULL AND s.target_idx IS NOT NULL
              AND s.day_key=l.plan_day_id::text AND s.exercise_key=l.exercise_id::text))
     AND (s.target_log IS NULL OR s.target_log=l.id::text)
     AND (s.line_key IS NULL OR s.line_key=l.plan_exercise_id::text)
     AND (s.day_key IS NULL OR s.day_key=coalesce(x.plan_day_id,l.plan_day_id)::text)
     AND (s.target_idx IS NULL OR s.target_idx=l.set_index::text)
   GROUP BY s.actor,s.send
 ), interventions AS (
   SELECT s.actor,s.send,
          min(at_time) FILTER (WHERE stage='retry') retried,
          min(at_time) FILTER (WHERE stage='removed') removed,
          min(at_time) FILTER (WHERE stage='replaced') replaced
   FROM sends s JOIN changes c USING (actor,send)
   WHERE c.at_time>=s.confirmed GROUP BY s.actor,s.send
 ), deliveries AS (
   SELECT s.*,r.ready,i.retried,i.removed,i.replaced
   FROM sends s LEFT JOIN receipts r USING (actor,send)
   LEFT JOIN interventions i USING (actor,send)
 )
$sql$ AS delivery \gset
WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity, :delivery,
windows AS (
  SELECT d.*, hours, confirmed+hours*interval '1 hour' deadline
  FROM deliveries d CROSS JOIN (VALUES(1),(24)) h(hours)
  WHERE confirmed>=:'since' AND confirmed<:'until'
), states AS (
  SELECT w.*,
         CASE WHEN deadline>cutoff THEN 'immature'
              WHEN least(removed,replaced)<=deadline
                   AND (ready IS NULL OR least(removed,replaced)<ready)
                   THEN CASE WHEN least(removed,replaced)=removed THEN 'removed' ELSE 'replaced' END
              WHEN ready IS NULL THEN 'unknown'
              WHEN ready>deadline THEN 'late'
              WHEN retried<=ready THEN 'manual' ELSE 'automatic' END state
  FROM windows w CROSS JOIN win
)
SELECT jsonb_build_object('metric','delivery','platform',platform,'version',version,'build',build,
  'hours',hours,'confirmed',count(*),
  'immature',count(*) FILTER (WHERE state='immature'),
  'mature',count(*) FILTER (WHERE state<>'immature'),
  'removed',count(*) FILTER (WHERE state='removed'),
  'replaced',count(*) FILTER (WHERE state='replaced'),
  'unknown',count(*) FILTER (WHERE state='unknown'),
  'late',count(*) FILTER (WHERE state='late'),
  'manual',count(*) FILTER (WHERE state='manual'),
  'automatic',count(*) FILTER (WHERE state='automatic'),
  'rate',round((count(*) FILTER (WHERE state='automatic'))::numeric /
               nullif(count(*) FILTER (WHERE state<>'immature'),0),4),
  'median_ready_seconds',percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM ready-confirmed))
       FILTER (WHERE state IN ('manual','automatic'))
) FROM states GROUP BY platform,version,build,hours;
