-- Opportunity = one subsequent workout x target exercise. Never count the
-- same launch twice when both the original and a variation occur that day.
WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity, :feedback,
pairs AS (
  SELECT s.bond,s.day_id source_day,s.exercise source_exercise,t.day_id,t.exercise,
         t.started,t.gym_start,t.platform,t.version,t.build,s.logged,
         CASE WHEN s.exercise=t.exercise THEN 'same' ELSE 'variant' END relation,
         min(t.logged) OVER (PARTITION BY s.bond,s.day_id,s.exercise) next_log,
         t.logged target_log
  FROM workouts s JOIN workouts t ON t.bond=s.bond AND t.day_id<>s.day_id AND t.logged>s.logged
    AND (t.exercise=s.exercise OR t.family=s.family)
), candidates AS (
  SELECT p.*,count(*) OVER (PARTITION BY bond,source_day,source_exercise) choices,
         row_number() OVER (PARTITION BY bond,source_day,source_exercise
                            ORDER BY target_log,exercise) pick
  FROM pairs p WHERE EXISTS (SELECT FROM pairs q WHERE q.bond=p.bond
    AND q.source_day=p.source_day AND q.source_exercise=p.source_exercise
    AND q.target_log=q.next_log AND q.day_id=p.day_id)
), opportunities AS (
  SELECT p.bond,p.day_id,p.exercise,p.platform,p.version,p.build,
         CASE WHEN max(choices)>1 OR count(DISTINCT relation)>1 THEN 'mixed' ELSE min(relation) END relation,
         bool_or(p.gym_start IS NULL OR p.started<=p.logged) AS uncertain,
         bool_or(v.first_seen<p.started) eligible,
         count(DISTINCT (v.kind,v.item)) FILTER
           (WHERE v.at_time>v.first_seen AND v.at_time>=p.gym_start AND v.at_time<p.started) reviewed_items,
         bool_or(v.at_time>v.first_seen AND v.at_time<p.gym_start) early,
         count(DISTINCT (v.kind,v.item)) FILTER
           (WHERE v.first_seen>=p.gym_start AND v.first_seen<p.started AND v.posted>=:'history') first_today
  FROM candidates p JOIN views v ON v.bond=p.bond AND v.day_id=p.source_day
    AND v.exercise=p.source_exercise AND v.posted>=p.logged
  WHERE p.pick=1 AND p.target_log>=:'since' AND p.target_log<:'until'
  GROUP BY p.bond,p.day_id,p.exercise,p.platform,p.version,p.build
)
SELECT jsonb_build_object('metric','pre_workout_review','platform',platform,'version',version,'build',build,
  'relation',relation,'timing_unknown',count(*) FILTER (WHERE uncertain),
  'eligible',count(*) FILTER (WHERE eligible AND NOT uncertain),
  'reviewed',count(*) FILTER (WHERE reviewed_items>0 AND NOT uncertain),
  'first_today',sum(first_today) FILTER (WHERE NOT uncertain),
  'reviewed_items',sum(reviewed_items) FILTER (WHERE NOT uncertain),
  'early',count(*) FILTER (WHERE early AND NOT uncertain),
  'rate',round((count(*) FILTER (WHERE reviewed_items>0 AND NOT uncertain))::numeric /
               nullif(count(*) FILTER (WHERE eligible AND NOT uncertain),0),4)
) FROM opportunities GROUP BY platform,version,build,relation;

WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity, :feedback, :delivery,
targets AS (
  SELECT w.*,
         lead(logged) OVER next_same AS next_log,
         lead(gym_start) OVER next_same AS next_gym,
         lead(started) OVER next_same AS boundary
  FROM workouts w WINDOW next_same AS (PARTITION BY bond,exercise ORDER BY logged,day_id)
), timing AS (
  SELECT t.*,c.first_posted,c.first_open,c.reviewed,c.first_today,v.ready_videos,v.delivered,v.with_feedback,v.first_delay,v.has_view,
         s.sent,
         CASE WHEN next_log IS NULL THEN 'no_opportunity'
              WHEN boundary IS NULL OR boundary<=logged OR next_log=logged THEN 'timing_unknown'
              WHEN c.first_posted<boundary THEN
                CASE WHEN c.first_open<boundary THEN 'viewed_feedback' ELSE 'no_active_view_record' END
              WHEN v.delivered=0 AND v.ready_videos=0 THEN 'delivery_unknown'
              WHEN v.delivered=0 THEN 'not_delivered'
              WHEN v.has_view THEN 'view_no_feedback' ELSE 'no_coach_view_record' END state
  FROM targets t
  CROSS JOIN LATERAL (
    SELECT min(c.posted) first_posted,min(v.at_time) first_open,
           bool_or(v.first_seen<v.at_time AND v.at_time>=next_gym AND v.at_time<boundary) reviewed,
           bool_or(v.first_seen>=next_gym AND v.first_seen<boundary AND c.posted>=:'history') first_today
    FROM content c LEFT JOIN views v USING (bond,day_id,exercise,kind,item)
    WHERE c.bond=t.bond AND c.day_id=t.day_id AND c.exercise=t.exercise
  ) c
  CROSS JOIN LATERAL (
    SELECT count(*) ready_videos, count(*) FILTER (WHERE ready<boundary) delivered,
           count(*) FILTER (WHERE ready<boundary AND first_post<boundary) with_feedback,
           min(extract(epoch FROM first_post-ready)) first_delay,
           bool_or(viewed<boundary AND viewed>=ready) has_view
    FROM videos a CROSS JOIN LATERAL (
      SELECT min(posted) first_post FROM content WHERE video=a.video
    ) f WHERE a.bond=t.bond AND a.day_id=t.day_id AND a.exercise=t.exercise
  ) v
  CROSS JOIN LATERAL (
    SELECT count(*) sent FROM deliveries d JOIN lines x ON x.line::text=d.line_key
    WHERE d.actor=t.student AND x.bond=t.bond AND x.day_id=t.day_id AND x.exercise=t.exercise
  ) s
  WHERE t.logged>=:'since' AND t.logged<:'until'
), grouped AS (
  SELECT platform,version,build,state,count(*) exercises,
         count(*) FILTER (WHERE state NOT IN ('no_opportunity','timing_unknown','delivery_unknown')) eligible,
         count(*) FILTER (WHERE state IN ('viewed_feedback','no_active_view_record')) covered,
         count(*) FILTER (WHERE first_posted>=boundary) late_feedback,
         count(*) FILTER (WHERE boundary>logged AND reviewed) reviewed_before_next,
         count(*) FILTER (WHERE boundary>logged AND first_today) first_today,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM boundary-first_posted))
           FILTER (WHERE reviewed AND boundary>logged) lead_reviewed_seconds,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM boundary-first_posted))
           FILTER (WHERE first_posted<boundary AND boundary>logged AND next_gym IS NOT NULL AND NOT coalesce(reviewed,false)) lead_no_review_record_seconds,
         count(*) FILTER (WHERE first_posted IS NULL) no_feedback_yet,
         sum(delivered) FILTER (WHERE boundary>logged) delivered,
         sum(with_feedback) FILTER (WHERE boundary>logged) with_feedback,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY first_delay) first_delay_seconds,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM boundary-first_posted))
             FILTER (WHERE first_posted<boundary AND boundary>logged) lead_seconds
  FROM timing WHERE sent>0 OR first_posted IS NOT NULL OR ready_videos>0
  GROUP BY platform,version,build,ROLLUP(state)
)
SELECT to_jsonb(g)||jsonb_build_object('metric','feedback_timing',
  'state',coalesce(state,'all'),'coverage_rate',round(covered::numeric/nullif(eligible,0),4),
  'video_rate',round(with_feedback::numeric/nullif(delivered,0),4))
FROM grouped g;

-- Per-video distribution counts every distinct delivery once. No opportunity
-- for a follow-up workout is required to measure the first feedback delay.
WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity, :feedback,
per_video AS (
  SELECT w.platform,w.version,w.build,v.video,v.ready,min(c.posted) posted
  FROM videos v LEFT JOIN workouts w USING (bond,day_id,exercise)
  LEFT JOIN content c ON c.video=v.video
  WHERE v.ready>=:'since' AND v.ready<:'until'
  GROUP BY w.platform,w.version,w.build,v.video,v.ready
)
SELECT jsonb_build_object('metric','video_timing','platform',platform,'version',version,'build',build,
  'videos',count(*),'feedback',count(posted),
  'median_seconds',percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM posted-ready)))
FROM per_video GROUP BY platform,version,build;
