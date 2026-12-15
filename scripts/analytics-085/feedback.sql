-- One exercise in a training day, regardless of how many plan lines or sets it spans.
SELECT $sql$
 lines AS (
   SELECT DISTINCT bond,student,coach,ended,day_id,line,exercise,family FROM evidence
 ), starts AS (
   SELECT DISTINCT ON (l.bond,l.day_id,l.exercise)
          l.bond,l.day_id,l.exercise,a.at_time AS started,a.platform,a.version,a.build,
          (a.p->>'offset_min')::int AS offset_min
   FROM lines l JOIN activity a ON a.actor=l.student AND a.line_key=l.line::text
   JOIN bonds b ON b.bond=l.bond AND a.at_time>=b.bound AND a.at_time<b.ended
   WHERE (a.action='camera' AND a.stage='start')
      OR (a.action='set_result' AND a.p->>'method'='single'
          AND a.p->>'outcome' IN ('completed','failed') AND a.p->>'is_corrected' IS DISTINCT FROM 'true')
   ORDER BY l.bond,l.day_id,l.exercise,a.at_time,a.event_id
 ), workouts AS (
   SELECT w.*,s.started,s.platform,s.version,s.build,
          CASE WHEN abs(s.offset_min)<=840 THEN
            date_trunc('day',s.started + make_interval(mins=>s.offset_min) - interval '4 hours')
            - make_interval(mins=>s.offset_min) + interval '4 hours' END AS gym_start
   FROM (SELECT student,bond,day_id,exercise,family,min(logged) AS logged
         FROM logs GROUP BY student,bond,day_id,exercise,family) w
   LEFT JOIN starts s USING (bond,day_id,exercise)
 ), videos AS (
   SELECT l.bond,l.student,l.coach,l.day_id,l.exercise,l.line,l.ended,
          a.id AS video,a.ready_at AS ready,a.coach_viewed_at AS viewed
   FROM evidence l JOIN attachments a ON a.set_log_id=l.log_id AND a.owner_id=l.student
     AND a.source_plan_id=l.plan AND a.source_coach_id=l.coach
   WHERE a.kind='set_video' AND a.status='ready' AND NOT a.is_unlinked_explicit
     AND a.ready_at < l.ended AND a.ready_at<=(SELECT cutoff FROM win)
 ), markers AS (
   -- Match visibleVideoMarkers, including the removal cutoff. An image also
   -- needs a visible source message from this coach in this conversation.
   SELECT v.bond,v.student,v.ended,v.day_id,v.exercise,v.video,m.created_at AS posted,
          m.id AS marker, m.attachment_id AS annotation
   FROM videos v JOIN video_markers m ON m.video_id=v.video AND m.coach_id=v.coach
   WHERE m.created_at>=v.ready AND m.created_at<v.ended AND m.created_at<=(SELECT cutoff FROM win)
     AND NOT EXISTS (SELECT FROM feedback f WHERE f.coach_id=m.coach_id AND f.video_id=v.video
                     AND f.removed_at>=m.created_at AND f.removed_at<=(SELECT cutoff FROM win))
 ), content AS (
   SELECT x.bond,x.student,x.ended,x.day_id,x.exercise,f.video_id AS video,f.posted_at AS posted,
          'text' AS kind,f.id AS item,f.id AS content_key
   FROM feedback f LEFT JOIN videos v ON v.video=f.video_id
   JOIN lines x ON x.line=coalesce(v.line,f.plan_exercise_id)
     AND x.student=f.student_id AND x.coach=f.coach_id
   JOIN bonds b ON b.bond=x.bond
   WHERE f.posted_at>=b.bound AND f.posted_at<x.ended AND f.posted_at<=(SELECT cutoff FROM win)
     AND (f.removed_at IS NULL OR f.removed_at>(SELECT cutoff FROM win))
     AND (f.video_id IS NULL OR f.posted_at>=v.ready)
   UNION ALL
   SELECT bond,student,ended,day_id,exercise,video,posted,'marker',marker,marker FROM markers
   UNION ALL
   SELECT m.bond,m.student,m.ended,m.day_id,m.exercise,m.video,m.posted,
          'annotation',m.annotation,m.marker
   FROM markers m JOIN attachments a ON a.id=m.annotation AND a.status='ready'
   JOIN bonds b ON b.bond=m.bond
   WHERE EXISTS (
     SELECT FROM messages msg JOIN conversations c ON c.id=msg.conversation_id
     WHERE c.student_id=m.student AND c.coach_id=b.coach AND msg.sender_id=c.coach_id
       AND msg.attachment_id=m.annotation AND msg.created_at<=(SELECT cutoff FROM win)
       AND (msg.removed_at IS NULL OR msg.removed_at>(SELECT cutoff FROM win))
   )
 ), interactions AS (
   SELECT a.*,lower(p->>'open_id') AS opening,
          lower(CASE WHEN stage='opened' THEN p->>'feedback_id' ELSE p->>'marker_id' END) AS ref
   FROM activity a WHERE action='feedback' AND p ? 'open_id'
 ), active AS (
   SELECT DISTINCT ON (c.bond,c.kind,c.item,i.opening)
          c.*,i.at_time,i.platform,i.version,i.build,i.opening,i.p->>'entry' AS entry
   FROM interactions i JOIN content c ON i.actor=c.student AND i.ref=c.content_key::text
     AND i.at_time>=c.posted AND i.at_time<c.ended
   WHERE (c.kind='text' AND i.kind='text' AND i.stage='opened')
      OR (c.kind='marker' AND i.stage='marker')
      OR (c.kind='annotation' AND i.stage='displayed'
          AND EXISTS (SELECT FROM interactions x WHERE x.actor=i.actor AND x.opening=i.opening
                      AND x.ref=i.ref AND x.stage='marker' AND x.at_time<=i.at_time))
   ORDER BY c.bond,c.kind,c.item,i.opening,i.at_time,i.event_id
 ), views AS (
   SELECT a.*,min(at_time) OVER (PARTITION BY bond,kind,item) AS first_seen
   FROM active a
 )
$sql$ AS feedback \gset

WITH win AS (SELECT :'observed'::timestamptz cutoff, :'history'::timestamptz history),
:business, :activity, :feedback
SELECT jsonb_build_object('metric','active_feedback','platform',platform,'version',version,'build',build,
  'kind',kind,'entry',entry,
  'first_seen',count(*) FILTER (WHERE at_time=first_seen AND posted>=:'history'),
  'history_unknown',count(*) FILTER (WHERE at_time=first_seen AND posted<:'history'),
  'reopens',count(*) FILTER (WHERE at_time>first_seen)
) FROM views WHERE at_time>=:'since' AND at_time<:'until'
GROUP BY platform,version,build,kind,entry;
