-- Reuse is indexed by subsequent training, never by elapsed calendar days.
WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity, :feedback, :messages,
sessions AS (
  SELECT bond,student,day_id,min(logged) trained,min(logged_date) gym_date,
         row_number() OVER (PARTITION BY bond ORDER BY min(logged),day_id) seq
  FROM logs GROUP BY bond,student,day_id
), uses AS (
  SELECT actor,bond,kind feature,sent AS used,platform,version,build,day_key,offset_min,
         following,same_set,feedback_at
  FROM signals WHERE kind IN ('share','note')
  UNION ALL
  SELECT a.actor,b.bond,'timer',a.at_time,a.platform,a.version,a.build,
         a.day_key,(a.p->>'offset_min')::int,NULL,NULL,NULL
  FROM activity a JOIN bonds b ON b.student=a.actor AND a.at_time>=b.bound AND a.at_time<b.ended
  WHERE action='timer' AND stage='start'
), attributed AS (
  SELECT u.*,s.seq
  FROM uses u CROSS JOIN LATERAL (
    SELECT CASE WHEN count(*)=1 THEN min(seq) END seq
    FROM sessions t WHERE t.bond=u.bond AND
      CASE WHEN u.offset_min BETWEEN -840 AND 840 THEN
        t.gym_date=(u.used+make_interval(mins=>u.offset_min)-interval '4 hours')::date
      ELSE t.day_id::text=u.day_key END
  ) s
), cohort AS (
  SELECT DISTINCT ON (bond,feature) *
  FROM attributed ORDER BY bond,feature,used,seq
), followup AS (
  SELECT c.platform,c.version,c.build,c.feature,
         t.seq-c.seq AS opportunity,
         CASE WHEN c.seq IS NULL THEN 'unknown_training'
              WHEN t.seq IS NULL THEN 'no_further_training' ELSE 'eligible' END AS state,
         CASE WHEN c.feature<>'timer' THEN c.following<t.trained AND c.following IS NOT NULL END next_message,
         CASE WHEN c.feedback_at<t.trained THEN 'feedback'
              WHEN c.same_set<t.trained THEN 'same_set_message' ELSE 'unknown' END matched,
         EXISTS(SELECT FROM attributed u WHERE u.feature=c.feature AND u.bond=c.bond AND u.seq=t.seq) reused
  FROM cohort c LEFT JOIN sessions t ON c.bond=t.bond AND t.seq>c.seq AND t.trained>c.used
  WHERE c.used>=:'since' AND c.used<:'until'
)
SELECT jsonb_build_object('metric','reuse','platform',platform,'version',version,'build',build,
  'feature',feature,'opportunity',opportunity,'state',state,'next_message',next_message,'matched',matched,
  'cohort',count(*),'eligible',count(opportunity),
  'used',count(*) FILTER (WHERE reused),
  'rate',round((count(*) FILTER (WHERE reused))::numeric/nullif(count(opportunity),0),4)
) FROM followup GROUP BY platform,version,build,feature,opportunity,state,next_message,matched;
