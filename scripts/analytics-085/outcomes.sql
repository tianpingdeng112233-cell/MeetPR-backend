-- Account-level business facts have no trustworthy client or build.
WITH win AS (SELECT :'since'::timestamptz lo, :'until'::timestamptz hi, :'observed'::timestamptz cutoff),
:business,
per_student AS (
  SELECT coach,student,min(bound) bound FROM bonds GROUP BY coach,student
), ordered AS (
  SELECT coach,bound,row_number() OVER (PARTITION BY coach ORDER BY bound,student) rn
  FROM per_student
), first_real AS (
  SELECT coach,min(logged) first_set FROM logs WHERE NOT extra GROUP BY coach
), first_plan AS (
  SELECT coach,min(published) first_pub FROM published GROUP BY coach
), next_cycle AS (
  -- Continued coaching requires a later non-overlapping plan AND real sets in both.
  SELECT a.bond,min(b.first_set) resumed
  FROM (SELECT DISTINCT bond,plan FROM logs WHERE NOT extra) trained
  JOIN published a USING (bond,plan)
  JOIN (SELECT p.bond,p.start_date,min(l.logged) first_set
        FROM published p JOIN logs l USING (bond,plan)
        WHERE NOT l.extra GROUP BY p.bond,p.start_date) b
       ON b.bond=a.bond AND b.start_date>a.end_date
  GROUP BY a.bond
), orders AS (
  SELECT paid_at,refunded_at,status,needs_refund
  FROM vip_orders o JOIN people c ON c.id=o.coach_user_id
  WHERE provider='live' AND status IN ('paid','refunded')
)
SELECT jsonb_build_object('metric','coach_outcomes',
  'binds', (SELECT count(*) FROM bonds WHERE bound>=lo AND bound<hi),
  'first_student', (SELECT count(*) FROM ordered WHERE rn=1 AND bound>=lo AND bound<hi),
  'second_student', (SELECT count(*) FROM ordered WHERE rn=2 AND bound>=lo AND bound<hi),
  'first_publication', (SELECT count(*) FROM first_plan WHERE first_pub>=lo AND first_pub<hi),
  'first_real_set', (SELECT count(*) FROM first_real WHERE first_set>=lo AND first_set<hi),
  'next_cycle', (SELECT count(*) FROM next_cycle WHERE resumed>=lo AND resumed<hi),
  'real_sets', (SELECT count(*) FROM logs WHERE NOT extra AND logged>=lo AND logged<hi),
  'extra_sets', (SELECT count(*) FROM logs WHERE extra AND logged>=lo AND logged<hi),
  'paid', (SELECT count(*) FROM orders WHERE paid_at>=lo AND paid_at<hi),
  'refunded', (SELECT count(*) FROM orders WHERE status='refunded' AND refunded_at>=lo AND refunded_at<hi),
  'pending_refund', (SELECT count(*) FROM orders WHERE needs_refund AND refunded_at IS NULL AND paid_at>=lo AND paid_at<hi)
) FROM win;

WITH win AS (SELECT :'observed'::timestamptz cutoff), :business
SELECT jsonb_build_object('metric','day_completion','source',c.source,'days',count(*))
FROM plan_day_completions c JOIN plan_days d ON d.id=c.plan_day_id
JOIN published p ON p.plan=d.plan_id AND p.student=c.student_id
WHERE c.completed_at>=p.published AND c.completed_at<p.ended
  AND c.completed_at>=:'since' AND c.completed_at<:'until'
GROUP BY c.source;

-- Current business evidence. An overwritten assumption is not reconstructed.
WITH win AS (SELECT :'observed'::timestamptz cutoff), :business
SELECT jsonb_build_object('metric','system_sets','source',l.filled_by,'groups',count(*))
FROM set_logs l JOIN plan_exercises x ON x.id=l.plan_exercise_id
JOIN plan_days d ON d.id=x.plan_day_id
JOIN published p ON p.plan=d.plan_id AND p.student=l.student_id
WHERE l.assumed AND l.filled_by IN ('hold','silent')
  AND l.logged_at>=p.published AND l.logged_at<p.ended
  AND l.logged_at>=:'since' AND l.logged_at<:'until'
GROUP BY l.filled_by;
