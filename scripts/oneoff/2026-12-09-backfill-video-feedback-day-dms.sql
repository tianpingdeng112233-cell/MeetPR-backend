-- 2026-12-09 存量视频反馈的日期回填：改成视频上传那天的训练日。
-- 在新镜像部署之后跑。DMS 按分号拆句，一句一句执行，不用 DO 块。
-- 训练日口径与后端 trainingDay 一致：学员时区，凌晨 4 点前算前一天。

-- 1) 预览：会改多少条（只读）
SELECT count(*) AS video_feedback_total,
       count(*) FILTER (
         WHERE f.day_date IS DISTINCT FROM ((a.created_at AT TIME ZONE u.timezone) - interval '4 hours')::date
       ) AS will_change
FROM feedback f
JOIN attachments a ON a.id = f.video_id
JOIN users u ON u.id = a.owner_id;

-- 2) 备份：所有视频反馈的原日期
CREATE TABLE feedback_day_date_fix_20261209_before AS
SELECT f.id, f.day_date
FROM feedback f
WHERE f.video_id IS NOT NULL;

-- 3) 回填
UPDATE feedback f
SET day_date = ((a.created_at AT TIME ZONE u.timezone) - interval '4 hours')::date
FROM attachments a
JOIN users u ON u.id = a.owner_id
WHERE a.id = f.video_id
  AND f.day_date IS DISTINCT FROM ((a.created_at AT TIME ZONE u.timezone) - interval '4 hours')::date;

-- 4) 复核：应为 0（只读）
SELECT count(*) AS still_mismatched
FROM feedback f
JOIN attachments a ON a.id = f.video_id
JOIN users u ON u.id = a.owner_id
WHERE f.day_date IS DISTINCT FROM ((a.created_at AT TIME ZONE u.timezone) - interval '4 hours')::date;

-- 撤销（需要时）：
-- UPDATE feedback f SET day_date = b.day_date
-- FROM feedback_day_date_fix_20261209_before b WHERE b.id = f.id;
