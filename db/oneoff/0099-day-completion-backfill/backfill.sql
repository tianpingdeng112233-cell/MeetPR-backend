BEGIN;
LOCK TABLE plan_day_completions IN SHARE ROW EXCLUSIVE MODE;
-- Keep the first pre-backfill snapshot on same-day retries.
DO $backup$
BEGIN
  EXECUTE format('CREATE TABLE IF NOT EXISTS public.%I AS TABLE public.plan_day_completions',
                 'plan_day_completions_backup_' || to_char(current_date, 'YYYYMMDD'));
END
$backup$;

WITH logged_days AS (
  SELECT l.student_id, coalesce(e.plan_day_id, l.plan_day_id) AS day_id,
         max(l.logged_at) AS last_at, bool_or(NOT l.assumed) AS has_real_set
  FROM set_logs l
  LEFT JOIN plan_exercises e ON e.id = l.plan_exercise_id
  GROUP BY l.student_id, coalesce(e.plan_day_id, l.plan_day_id)
), ordered AS (
  SELECT l.*, u.timezone, c.id AS completion_id,
         lead(d.id) OVER (
           PARTITION BY p.trainee_id, p.coach_id
           ORDER BY p.start_date, p.created_at, p.id, d.week_number, d.day_of_week, d.sort_order, d.id
         ) AS later_logged_day
  FROM logged_days l
  JOIN plan_days d ON d.id = l.day_id AND NOT d.is_rest AND NOT d.is_placeholder
  JOIN plans p ON p.id = d.plan_id AND p.trainee_id = l.student_id AND p.status = 'published'
  JOIN users u ON u.id = p.trainee_id
  JOIN bind_requests b ON b.student_id = p.trainee_id AND b.coach_id = p.coach_id AND b.status = 'accepted'
  LEFT JOIN plan_day_completions c ON c.plan_day_id = d.id
), candidates AS (
  SELECT * FROM ordered WHERE has_real_set AND completion_id IS NULL AND later_logged_day IS NOT NULL
)
INSERT INTO plan_day_completions (plan_day_id, student_id, source, completed_at, actual_completion_date)
SELECT day_id, student_id, 'backfill', last_at,
       ((last_at AT TIME ZONE timezone) - interval '4 hours')::date
FROM candidates
ON CONFLICT (plan_day_id) DO NOTHING;
COMMIT;
