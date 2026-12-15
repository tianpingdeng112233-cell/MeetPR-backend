-- Only allowlisted categorical dimensions and numeric aggregates leave the DB.
-- An unknown set key never collapses unrelated rows into one set.
WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity,
actions AS (
  SELECT a.*,coalesce(lower(p->>'set_id'),line_key||':'||(p->>'set_index'),
                     day_key||':'||lower(p->>'exercise_id')||':'||(p->>'set_index'),
                     lower(p->>'set_log_id')) slot
  FROM activity a WHERE name='student_action'
), scoped AS (
  SELECT * FROM actions WHERE at_time>=:'since' AND at_time<:'until'
), edits AS (
  SELECT *,row_number() OVER w AS rn,
         count(*) FILTER (WHERE NOT bulk_edit) OVER w_all AS edits,
         count(*) FILTER (WHERE bulk_edit) OVER w_all AS bulk,
         bool_or(p->>'is_reverted'='true') OVER w_all AS reverted,
         bool_or(p->>'is_corrected'='true' AND NOT bulk_edit) OVER w_all AS corrected
  FROM (
    SELECT e.*, EXISTS (SELECT FROM actions f WHERE f.actor=e.actor AND f.op=e.op
                        AND f.action='fill') AS bulk_edit
    FROM scoped e WHERE e.action='field_edit'
  ) fields
  WINDOW w_all AS (PARTITION BY actor,platform,version,build,coalesce(slot,event_id::text),p->>'field'),
         w AS (w_all ORDER BY at_time DESC,(p->>'count')::numeric DESC,event_id)
), outcomes AS (
  SELECT *,row_number() OVER (PARTITION BY actor,coalesce(slot,event_id::text)
                             ORDER BY at_time,event_id) rn
  FROM actions WHERE action='set_result' AND p->>'outcome' IS DISTINCT FROM 'cleared'
), timers AS (
  SELECT platform,version,build,actor,day_key,kind,
         count(*) FILTER (WHERE stage='start') starts,
         count(*) FILTER (WHERE stage='add') adjusted_up,
         count(*) FILTER (WHERE stage='subtract') adjusted_down,
         count(*) FILTER (WHERE stage='start' AND p->>'preset_sec'<>p->>'start_sec') different,
         count(*) FILTER (WHERE stage='start' AND NOT p ?& ARRAY['preset_sec','start_sec']) unknown
  FROM scoped WHERE action='timer' AND day_key IS NOT NULL
  GROUP BY platform,version,build,actor,day_key,kind
), cameras AS (
  SELECT a.platform,a.version,a.build,a.actor,a.day_key,count(DISTINCT a.slot) switched_sets
  FROM scoped a WHERE action='camera' AND stage='start' AND p->>'lens'='front'
    AND day_key IS NOT NULL AND slot IS NOT NULL
    AND EXISTS(SELECT FROM actions f WHERE f.actor=a.actor AND f.op=a.op AND f.action='camera'
                AND f.stage='flip' AND f.p->>'lens'='front' AND f.at_time<=a.at_time)
  GROUP BY a.platform,a.version,a.build,a.actor,a.day_key
), stages AS (
  SELECT *,jsonb_strip_nulls(jsonb_build_object(
    'entry',p->'entry','phase',p->'phase','attachment',p->'attachment','is_logged',p->'is_logged',
    'setting',p->'setting','enabled',p->'is_enabled','preset_sec',p->'preset_sec',
    'start_sec',p->'start_sec','delta_sec',p->'delta_sec','lens',p->'lens',
    'source',p->'source','edge',p->'edge','removed',p->'removed','reverted',p->'is_reverted'
  )) dimensions
  FROM scoped WHERE action IN ('timer','camera','trim','feedback','message','delivery')
)
SELECT jsonb_build_object('metric','field_edit','platform',platform,'version',version,'build',build,
  'field',p->>'field','source',p->>'source','direction',p->>'direction',
  'fields',count(slot),'unkeyed',count(*)-count(slot),'edits',sum(edits),'bulk',sum(bulk),
  'reverted',count(*) FILTER (WHERE reverted),
  'corrected',count(*) FILTER (WHERE corrected))
FROM edits WHERE rn=1 GROUP BY platform,version,build,p->>'field',p->>'source',p->>'direction'
UNION ALL
SELECT jsonb_build_object('metric',action,'platform',platform,'version',version,'build',build,
  'method',p->>'method','direction',p->>'direction','field',p->>'field',
  'operations',count(*) FILTER (WHERE coalesce(p->>'method','fill') NOT IN ('silent','backfill','unknown')),
  'events',count(*),'affected',sum((p->>'affected')::numeric))
FROM scoped WHERE action IN ('completion','fill')
GROUP BY action,platform,version,build,p->>'method',p->>'direction',p->>'field'
UNION ALL
SELECT jsonb_build_object('metric','set_result','platform',platform,'version',version,'build',build,
  'method',p->>'method','outcome',p->>'outcome',
  'initial',count(slot) FILTER (WHERE rn=1 AND p->>'is_corrected' IS DISTINCT FROM 'true'),
  'unkeyed',count(*)-count(slot),'corrected',count(*) FILTER (WHERE p->>'is_corrected'='true'))
FROM outcomes WHERE at_time>=:'since' AND at_time<:'until'
GROUP BY platform,version,build,p->>'method',p->>'outcome'
UNION ALL
SELECT jsonb_build_object('metric','timer_training','platform',platform,'version',version,'build',build,
  'kind',kind,'starts',starts,'adjusted_up',adjusted_up,'adjusted_down',adjusted_down,
  'different',different,'unknown',unknown,'sessions',count(*))
FROM timers GROUP BY platform,version,build,kind,starts,adjusted_up,adjusted_down,different,unknown
UNION ALL
SELECT jsonb_build_object('metric','timer_extension','platform',platform,'version',version,'build',build,
  'kind',kind,'sessions',sessions,'extended_sessions',extended,'students',count(*))
FROM (SELECT actor,platform,version,build,kind,count(*) sessions,
             count(*) FILTER (WHERE adjusted_up>0) extended
      FROM timers WHERE starts>0 GROUP BY actor,platform,version,build,kind) t
GROUP BY platform,version,build,kind,sessions,extended
UNION ALL
SELECT jsonb_build_object('metric','front_camera','platform',platform,'version',version,'build',build,
  'switched_sets',switched_sets,'sessions',count(*))
FROM cameras GROUP BY platform,version,build,switched_sets
UNION ALL
SELECT jsonb_build_object('metric','album','platform',platform,'version',version,'build',build,
  'saved',count(*) FILTER (WHERE stage='saved'),'attempts',count(*),
  'denied',count(*) FILTER (WHERE stage='denied'),
  'rate',round((count(*) FILTER (WHERE stage='saved'))::numeric/count(*),4))
FROM scoped WHERE action='album' GROUP BY platform,version,build
UNION ALL
SELECT jsonb_build_object('metric','stage','platform',platform,'version',version,'build',build,
  'action',action,'stage',stage,'kind',kind,'n',count(*),'students',count(DISTINCT actor),
  'edits',sum((p->>'count')::numeric),
  'median_ms',percentile_cont(0.5) WITHIN GROUP (ORDER BY (p->>'duration_ms')::numeric))||dimensions
FROM stages GROUP BY platform,version,build,action,stage,kind,dimensions;
