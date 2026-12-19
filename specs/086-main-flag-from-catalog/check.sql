-- 只读。按计划实际引用的动作分组，保留教练叫法。无结果即差异为 0。
WITH classified AS (
  SELECT e.id, e.name, e.canonical_exercise_id,
         CASE WHEN c.id IS NOT NULL THEN c.exercise_type ELSE e.exercise_type END AS effective_type
  FROM public.exercises e
  LEFT JOIN public.exercises c ON c.id = e.canonical_exercise_id
)
SELECT e.id AS exercise_id, e.name, e.canonical_exercise_id, e.effective_type,
       count(*) AS mismatched_rows, sum(count(*)) OVER () AS total_mismatched_rows
FROM public.plan_exercises p
JOIN classified e ON e.id = p.exercise_id
WHERE p.is_main_lift IS DISTINCT FROM (e.effective_type <> 'accessory')
GROUP BY e.id, e.name, e.canonical_exercise_id, e.effective_type
ORDER BY mismatched_rows DESC, e.id;
