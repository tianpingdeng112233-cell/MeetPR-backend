SELECT $sql$
 attempts AS (
   SELECT a.*,lower(p->>'visit_id') visit FROM activity a WHERE action='message'
 ), receipts AS (
   SELECT DISTINCT ON (m.id)
       a.actor,a.visit,a.at_time,a.day_key,a.platform,a.version,a.build,a.kind,
       CASE WHEN a.kind='note' THEN md5(coalesce(e.canonical_exercise_id,e.id)::text) END exercise,
       a.p->>'phase' phase,(a.p->>'offset_min')::int AS offset_min,
       m.id AS msg,m.created_at AS sent,m.conversation_id,m.seq,b.bond,b.coach,b.ended,
       lower(m.set_ref->>'set_log_id') AS shared_log,
       lower(m.set_ref->>'plan_set_id') AS shared_slot,
       CASE WHEN a.kind='share' THEN
         CASE WHEN m.video_id IS NOT NULL THEN 'logged_video'
              WHEN m.set_ref->>'source'='logged' THEN 'logged'
              WHEN m.set_ref->>'source'='planned' THEN 'planned' ELSE 'unknown' END
       END AS shared
   FROM attempts a JOIN messages m ON a.actor=m.sender_id AND
     CASE WHEN a.p ? 'message_id' THEN m.id::text=lower(a.p->>'message_id')
          ELSE lower(m.client_id)=lower(a.p->>'client_id') END
   JOIN conversations c ON c.id=m.conversation_id AND c.student_id=a.actor
   JOIN bonds b ON b.student=c.student_id AND b.coach=c.coach_id
     AND m.created_at>=b.bound AND m.created_at<b.ended
   LEFT JOIN plan_exercises x ON a.kind='note' AND x.id::text=lower(m.exercise_ref->>'plan_exercise_id')
   LEFT JOIN exercises e ON a.kind='note' AND (
     e.id=x.exercise_id OR (m.exercise_ref->>'plan_exercise_id' IS NULL
                            AND e.id::text=lower(m.exercise_ref->>'exercise_id')))
   WHERE a.stage='accepted' AND m.created_at<=(SELECT cutoff FROM win)
     AND (m.removed_at IS NULL OR m.removed_at>(SELECT cutoff FROM win))
     AND a.kind=CASE WHEN m.set_ref IS NOT NULL THEN 'share'
                     WHEN m.exercise_ref IS NOT NULL THEN 'note' ELSE 'chat' END
   ORDER BY m.id,a.at_time,a.event_id
 ), signals AS (
   SELECT r.*,n.following,n.same_set,f.feedback_at
   FROM receipts r
   CROSS JOIN LATERAL (
     SELECT min(m.created_at) following,
            min(m.created_at) FILTER
              (WHERE lower(m.set_ref->>'set_log_id')=r.shared_log
                  OR lower(m.set_ref->>'plan_set_id')=r.shared_slot) same_set
     FROM messages m WHERE m.conversation_id=r.conversation_id AND m.sender_id=r.coach
       AND m.seq>r.seq AND m.created_at>=r.sent AND m.created_at<r.ended
       AND m.created_at<=(SELECT cutoff FROM win)
       AND (m.removed_at IS NULL OR m.removed_at>(SELECT cutoff FROM win))
   ) n
   CROSS JOIN LATERAL (
     SELECT min(c.posted) feedback_at FROM content c
     JOIN attachments a ON c.video=a.id AND a.set_log_id::text=r.shared_log
     WHERE c.bond=r.bond AND c.posted>r.sent
   ) f
 )
$sql$ AS messages \gset

WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity, :feedback, :messages,
visits AS (
  SELECT DISTINCT ON (actor,visit) actor,visit,at_time,platform,version,build
  FROM attempts WHERE kind='share' AND stage='open' AND visit IS NOT NULL
  ORDER BY actor,visit,at_time,event_id
), outcomes AS (
  SELECT v.*,coalesce(a.coverage,'unknown') coverage,a.exited,a.confirmed,
         EXISTS(SELECT FROM receipts r WHERE r.actor=v.actor AND r.visit=v.visit) sent
  FROM visits v CROSS JOIN LATERAL (
    SELECT (array_agg(p->>'coverage' ORDER BY at_time DESC,event_id DESC)
              FILTER (WHERE stage='coverage'))[1] coverage,
           bool_or(stage='exit') exited,bool_or(stage='confirm') confirmed
    FROM attempts a WHERE a.actor=v.actor AND a.visit=v.visit AND a.kind='share'
  ) a WHERE v.at_time>=:'since' AND v.at_time<:'until'
)
SELECT jsonb_build_object('metric','picker','platform',platform,'version',version,'build',build,
  'coverage',coverage,'opens',count(*),'sent',count(*) FILTER (WHERE sent),
  'exits_without_send',count(*) FILTER (WHERE exited AND NOT sent AND NOT confirmed),
  'pending_or_unknown',count(*) FILTER (WHERE NOT sent AND (NOT exited OR confirmed)),
  'rate',round((count(*) FILTER (WHERE exited AND NOT sent AND NOT confirmed))::numeric/count(*),4)
) FROM outcomes GROUP BY platform,version,build,coverage;

WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity, :feedback, :messages,
m AS (
  SELECT *,following IS NOT NULL next_message,
         CASE WHEN feedback_at IS NOT NULL THEN 'feedback'
              WHEN same_set IS NOT NULL THEN 'same_set_message' ELSE 'unknown' END AS matched
  FROM signals WHERE sent>=:'since' AND sent<:'until'
)
SELECT jsonb_build_object('metric','message_outcome','platform',platform,'version',version,'build',build,
  'kind',kind,'phase',phase,'exercise',exercise,'shared',shared,'sent',count(*),'students',count(DISTINCT actor),
  'next_message',next_message,'matched',matched,
  'same_set_messages',count(same_set),'same_set_feedback',count(feedback_at),
  'median_seconds',percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM following-sent))
) FROM m GROUP BY platform,version,build,kind,phase,exercise,shared,next_message,matched;
