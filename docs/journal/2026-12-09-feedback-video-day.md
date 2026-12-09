# 2026-12-09 · 视频反馈的日期按视频上传日算（backend，T1）

> Codex 额度用尽，本卡明示降级由 Claude 排障并实装。配套网页改动见 plan-web `fix/video-feedback-day-by-set`。

## 现象

学员端教练反馈卡显示的日期是一个没有训练的日子，实际训练在两天后。

## 根因（线上数据定的，未做本地复现）

- `feedback.day_date` 由发反馈的客户端传入；教练网页两处、iOS 与安卓教练端都取视频所属组的 `set_logs.logged_at`（该行最后一次写入的时刻）。
- 这位学员先把整个训练日一次写完（20 组在 3 秒内按动作顺序写入，训练日选了前一天），两天后真练时所有组已勾选，没有任何一组被重写，只上传了视频并完成训练日。
- 所以 `logged_at` 停在提前写入的那天，反馈卡跟着显示那天。`logged_date` 同样不是真实训练日，改用它也不对。

## 改动

- `POST /coach/feedback` 带 `video_id` 时，`day_date` 由后端按视频 `attachments.created_at` 在学员时区的训练日（凌晨 4 点前算前一天）计算，不再采信客户端传值。不带视频的反馈行为不变，响应结构不变。
- 红 → 绿：`tests/feedback-post.test.ts` 新增两例（客户端传错日期被纠正；UTC 跨日与 4 点分界），改前分别得到客户端日期和 `null`，改后通过。两条旧用例原先断言「原样存客户端日期／不传则为空」，按新口径更新。
- 存量：`scripts/oneoff/2026-12-09-backfill-video-feedback-day-dms.sql`，含预览、备份表、回填、复核与撤销语句；部署后由 David 在 DMS 执行。

## 验证

- `pnpm typecheck`、`pnpm lint`、`pnpm format:check` 通过。
- 全量 `pnpm test`：2492 通过、1 失败、6 跳过。失败的是 `tests/coach-entitlement-routes.test.ts`，每次倒在不同断言上；在未改动的 `origin/staging` 上单跑 20 次失败 4 次，属既有不稳定用例，与本卡无关，未修。

## 未做

- 学员的训练历史与 e1RM 里，这类「先整天写入、后真练」的训练仍记在提前写入的日期；是否处理是产品问题，未动。
