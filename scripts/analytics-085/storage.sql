-- Operational diagnostics use ingest time. Compare like versions across two
-- adjacent windows. A missing event amid other traffic warrants investigation.
WITH win AS (SELECT :'since'::timestamptz lo, :'until'::timestamptz hi),
stored AS (
  SELECT platform,CASE WHEN app_version ~ '^[0-9][0-9A-Za-z.+_-]{0,31}$' THEN app_version END version,
         CASE WHEN build ~ '^[0-9A-Za-z.+_-]{1,40}$' THEN build END build,
         schema_version,name,ts_server>=lo AS current_period
  FROM events CROSS JOIN win
  WHERE ts_server>=lo-(hi-lo) AND ts_server<hi AND platform IN ('ios','android','web')
), versions AS (
  SELECT platform,version,build,schema_version,
         count(*) FILTER (WHERE current_period) total,
         count(*) FILTER (WHERE NOT current_period) prior_total
  FROM stored GROUP BY platform,version,build,schema_version
), variants AS (
  SELECT v.*,e.name FROM versions v CROSS JOIN unnest(CASE WHEN v.platform='web' THEN
     ARRAY['coach_action','invite_landing_open','install_clicked']
  ELSE ARRAY['workout_log_start','set_logged','workout_log_save','onboarding_step',
             'onboarding_complete','bind_coach_action','flow_cancel','student_action'] END) e(name)
)
SELECT to_jsonb(v)||jsonb_build_object('metric','storage',
       'inserted',count(*) FILTER (WHERE s.current_period),
       'previous',count(*) FILTER (WHERE NOT s.current_period))
FROM variants v LEFT JOIN stored s ON s.platform=v.platform AND s.schema_version=v.schema_version
  AND s.name=v.name AND s.version IS NOT DISTINCT FROM v.version AND s.build IS NOT DISTINCT FROM v.build
GROUP BY v;
