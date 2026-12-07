-- Read-only preview. Only days with logs participate in the successor window.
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
), per_student AS (
  SELECT student_id, count(*) AS days FROM candidates GROUP BY student_id
  ORDER BY days DESC, student_id LIMIT 20
)
SELECT count(DISTINCT student_id) AS affected_students, count(*) AS affected_days,
       coalesce((SELECT json_agg(per_student ORDER BY days DESC, student_id) FROM per_student), '[]') AS top_students,
       count(*) FILTER (WHERE last_at >= now() - interval '7 days') AS within_7_days,
       count(*) FILTER (WHERE last_at < now() - interval '7 days' AND last_at >= now() - interval '30 days') AS days_7_to_30,
       count(*) FILTER (WHERE last_at < now() - interval '30 days' AND last_at >= now() - interval '90 days') AS days_30_to_90,
       count(*) FILTER (WHERE last_at < now() - interval '90 days') AS over_90_days
FROM candidates;
