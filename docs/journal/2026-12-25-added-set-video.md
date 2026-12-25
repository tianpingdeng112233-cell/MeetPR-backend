# 自加动作视频上传 404

基于 `6ee9a8a`。自加组没有 `plan_exercise_id`，原内连接在校验归属时就丢了这行。现改为左连接计划动作，用 `coalesce(pe.plan_day_id, sl.plan_day_id)` 内连接训练日和计划。仍校验组归本人，保存该计划的 `source_plan_id`、`source_coach_id`，`is_unlinked_explicit=false`。无迁移，响应不变。

## 红绿对照

- 修前 `tests/student-videos.test.ts:43:27` 的 initiate 断言失败，原文 `AssertionError: expected 404 to be 201 // Object.is equality`。
- 修后 initiate 201、complete 200。别人的组、纯 adhoc、删日后脱钩均 404 `SET_LOG_NOT_FOUND`，不建附件。热身组 409 `SET_WARMUP_NO_VIDEO`。
- 本地 `pnpm exec vitest run --no-file-parallelism` 两批 189 + 57 项通过。沙箱监听端口报 EPERM，initiate 测试复用 inMemoryRequest。第二批 URL、markers、反馈旧测试临时用仓内 supertestApp，原断言未改。

## 下游核对

- complete 只给所属教练入队一条 `video_pending`，动作名取自组记录。未实发推送。
- 视频列表和回放 URL 对本人、所属教练可用，列表带自加动作名。另一位已绑定教练列表为空，URL 404。
- 所属教练可标已看、写打点，双方可读打点。另一位教练均 404。只传 `video_id` 的视频反馈返回 201，另一位有计划的教练返回 400 `FEEDBACK_VIDEO_NOT_OWNED`。
- 本人 sets 在 `scope=all` 下返回对应 `ready_video_id`。带视频直接删组返回 409 `SET_HAS_ATTACHMENT`。按任务卡保留 `?videoId=` 联删仅限额外组，普通自加动作不适用。
- `coach-students.ts` 未看计数从 1 变 0，另一位教练为 0。`exercise-stats.ts` 无未看计数，按 spec 051 保持处方历史筛选排除自加动作。
