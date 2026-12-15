-- A session/operation identifies intent. A published plan must also exist for
-- the authenticated coach and the stated student in the same binding.
WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity,
web AS (
  SELECT a.*,p->>'source' AS source,(p->>'active_ms')::bigint ms,
         lower(p->>'plan_id') plan_key,lower(p->>'student_id') student_key
  FROM activity a WHERE name='coach_action'
), scoped AS (
  SELECT * FROM web WHERE at_time>=:'since' AND at_time<:'until'
), starts AS (
  SELECT DISTINCT ON (actor,op) * FROM web
  WHERE action='plan_start' AND stage IN ('click','success','shown') AND op IS NOT NULL
  ORDER BY actor,op,at_time,event_id
), attempts AS (
  SELECT s.actor,s.op,s.version,s.build,s.source,
         bool_or(w.action='publish' AND w.stage='success' AND p.plan IS NOT NULL) confirmed,
         bool_or(w.action='abandon' AND w.stage='exit') exited,
         bool_or(w.action='publish' AND w.stage='blocked') blocked,
         max((w.p->>'unmatched')::bigint) FILTER (WHERE w.action='modify') unmatched_peak,
         max((w.p->>'incomplete')::bigint) FILTER (WHERE w.action='modify') incomplete_peak,
         min(ms) FILTER (WHERE w.action='publish' AND w.stage='success' AND p.plan IS NOT NULL) elapsed
  FROM (SELECT actor,op,at_time,version,build,source FROM starts) s
  JOIN web w ON w.actor=s.actor AND w.op=s.op AND w.at_time>=s.at_time
  LEFT JOIN published p ON p.coach=w.actor AND p.plan::text=w.plan_key
       AND (w.student_key IS NULL OR w.student_key=p.student::text)
       AND p.published>=s.at_time AND p.published<=w.at_time
  WHERE s.at_time>=:'since' AND s.at_time<:'until'
  GROUP BY s.actor,s.op,s.version,s.build,s.source
), progress AS (
  SELECT v.version,v.build,v.action,v.student_key IS NOT NULL OR v.plan_key IS NOT NULL AS known,
         EXISTS(SELECT FROM web w WHERE w.actor=v.actor AND w.at_time>v.at_time
                AND w.action='modify' AND w.stage='success'
                AND (w.plan_key=v.plan_key OR (v.plan_key IS NULL AND w.student_key=v.student_key))) modified
  FROM scoped v WHERE action IN ('progress','incomplete') AND stage IN ('shown','success')
), plays AS (
  SELECT DISTINCT ON (actor,op) * FROM web
  WHERE action='video' AND stage='click' AND op IS NOT NULL ORDER BY actor,op,at_time,event_id
), results AS (
  SELECT p.version,p.build,result.stage,result.ms
  FROM plays p LEFT JOIN LATERAL (
    SELECT w.stage,w.ms FROM web w WHERE w.actor=p.actor AND w.op=p.op AND w.action='video'
       AND w.stage IN ('first_frame','failed','exit','blocked') AND w.at_time>=p.at_time
    ORDER BY w.at_time,w.event_id LIMIT 1
  ) result ON true WHERE p.at_time>=:'since' AND p.at_time<:'until'
)
SELECT jsonb_build_object('metric','coach_stage','platform','web','version',version,'build',build,
  'action',action,'stage',stage,'source',source,'kind',kind,'events',count(*),
  'coaches',count(DISTINCT actor),'median_active_ms',percentile_cont(0.5) WITHIN GROUP (ORDER BY ms),
  'unmatched',sum((p->>'unmatched')::numeric) FILTER (WHERE action<>'modify'),
  'incomplete',sum((p->>'incomplete')::numeric) FILTER (WHERE action<>'modify'),
  'changes',sum((p->>'changes')::numeric),'repeated',sum((p->>'repeated')::numeric),
  'undos',sum((p->>'undos')::numeric))
FROM scoped GROUP BY version,build,action,stage,source,kind
UNION ALL
SELECT jsonb_build_object('metric','plan_work','platform','web','version',version,'build',build,
  'source',source,'starts',count(*),'confirmed',count(*) FILTER (WHERE confirmed),
  'abandoned',count(*) FILTER (WHERE exited AND NOT confirmed),
  'abandon_rate',round((count(*) FILTER (WHERE exited AND NOT confirmed))::numeric/count(*),4),
  'unresolved',count(*) FILTER (WHERE NOT confirmed AND NOT exited),
  'blocked',count(*) FILTER (WHERE blocked),
  'unmatched_peak_total',sum(unmatched_peak),'incomplete_peak_total',sum(incomplete_peak),
  'median_active_ms',percentile_cont(0.5) WITHIN GROUP (ORDER BY elapsed))
FROM attempts GROUP BY version,build,source
UNION ALL
SELECT jsonb_build_object('metric','progress_adjustment','platform','web','version',version,'build',build,
  'action',action,'shown',count(*),'unknown',count(*) FILTER (WHERE NOT known),
  'then_modified',count(*) FILTER (WHERE modified))
FROM progress GROUP BY version,build,action
UNION ALL
SELECT jsonb_build_object('metric','coach_video','platform','web','version',version,'build',build,
  'clicks',count(*),'first_frames',count(*) FILTER (WHERE stage='first_frame'),
  'failed',count(*) FILTER (WHERE stage='failed'),'exit',count(*) FILTER (WHERE stage='exit'),
  'blocked',count(*) FILTER (WHERE stage='blocked'),'unknown',count(*) FILTER (WHERE stage IS NULL),
  'median_ms',percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) FILTER (WHERE stage='first_frame'))
FROM results GROUP BY version,build;

-- Public counts stay separate, even from other anonymous traffic.
SELECT jsonb_build_object('metric','site','platform','web','build',build,
  'visits',sum(total) FILTER (WHERE name='visit'),'trials',sum(total) FILTER (WHERE name='trial'))
FROM site_daily_counts WHERE day::timestamptz>=:'since' AND (day+1)::timestamptz<=:'until'
  AND build ~ '^cn-[0-9]{3,8}$' GROUP BY build;

SELECT jsonb_build_object('metric','public_invite','platform','web','name',name,'n',count(*),
  'version',CASE WHEN app_version ~ '^[0-9][a-zA-Z0-9._+-]{0,31}$' THEN app_version END,
  'build',CASE WHEN build ~ '^[a-zA-Z0-9._+-]{1,40}$' THEN build END)
FROM events WHERE platform='web' AND name IN ('invite_landing_open','install_clicked')
  AND user_id IS NULL AND ts_client>=:'since' AND ts_client<:'until' AND ts_server<=:'observed'
GROUP BY name,app_version,build;
