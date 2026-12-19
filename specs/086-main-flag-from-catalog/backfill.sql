-- 仅供上线后经确认的人工回填。先跑 check.sql，有差异才执行。
-- 每批用新表名（下方所有引用一并替换），同名即报错，保留历次备份。
-- 在同一会话中执行。并发写导致序列化失败时回滚，重新核对差异。
BEGIN ISOLATION LEVEL REPEATABLE READ;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.plan_flag_086_before_01 AS
SELECT p.*, (CASE WHEN c.id IS NOT NULL THEN c.exercise_type ELSE e.exercise_type END
             <> 'accessory') AS corrected_flag
FROM public.plan_exercises p
JOIN public.exercises e ON e.id = p.exercise_id
LEFT JOIN public.exercises c ON c.id = e.canonical_exercise_id
WHERE p.is_main_lift IS DISTINCT FROM
      (CASE WHEN c.id IS NOT NULL THEN c.exercise_type ELSE e.exercise_type END <> 'accessory');

SELECT count(*) AS backed_up_rows FROM public.plan_flag_086_before_01;

UPDATE public.plan_exercises p
SET is_main_lift = b.corrected_flag
FROM public.plan_flag_086_before_01 b
WHERE p.id = b.id AND p.exercise_id = b.exercise_id
  AND p.is_main_lift IS NOT DISTINCT FROM b.is_main_lift;

DO $verify$
DECLARE
  remaining bigint;
BEGIN
  SELECT count(*) INTO remaining
  FROM public.plan_exercises p
  JOIN public.exercises e ON e.id = p.exercise_id
  LEFT JOIN public.exercises c ON c.id = e.canonical_exercise_id
  WHERE p.is_main_lift IS DISTINCT FROM
        (CASE WHEN c.id IS NOT NULL THEN c.exercise_type ELSE e.exercise_type END <> 'accessory');
  IF remaining <> 0 THEN
    RAISE EXCEPTION 'Remaining mismatches: %', remaining;
  END IF;
  RAISE NOTICE 'Remaining mismatches: %', remaining;
END;
$verify$;
COMMIT;
-- 提交后再跑 check.sql，核对最新数据也无差异。

-- 撤销（另行确认后单独执行）。备份与更新在同一事务，xmin 相同才恢复。
-- 跳过后续修改过的行，核对返回行数与备份数的差异，只还原标记，保留日志和备份。
-- BEGIN;
-- UPDATE public.plan_exercises p
-- SET is_main_lift = b.is_main_lift
-- FROM public.plan_flag_086_before_01 b
-- WHERE p.id = b.id AND p.exercise_id = b.exercise_id
--   AND p.xmin = b.xmin AND p.is_main_lift = b.corrected_flag
-- RETURNING p.id;
-- COMMIT;
