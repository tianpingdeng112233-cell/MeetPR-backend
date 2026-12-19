# 卡：上传名额只数最近 24 小时（后端，T1 / P1）

先读仓根 CONTEXT.md（有则读）与 CLAUDE.md。工作树 `/Users/david/Projects/apps/MeetPR-backend-wt-upload-quota`，分支 `fix/upload-quota-window`，基于 origin/staging@cc2b775。

## 背景

`POST` 发起上传时，`src/routes/uploads/index.ts`（约 248–256 行）统计同一 owner 状态在 `uploading/completing/aborting` 的 attachments 行数，≥ `MAX_ACTIVE_UPLOADS_PER_OWNER`（10）即回 429 `UPLOAD_QUOTA_EXCEEDED`。统计不限时间，而后端没有清理陈旧 `uploading` 行的任务。客户端一旦把某次上传判为终态失败又没通知中止，那一行永远占一个名额；攒满 10 行后该用户所有新上传永久被拒，客户端把 429 当网络问题静默重试，学员没有任何提示。2026-12-16 排障报告见 iOS 仓 `docs/journal/2026-12-16-diag-upload-stuck.md`。David 12/19 拍板方案 A，本卡是其中第 1 条。

## 目标

名额统计只数 `created_at` 在最近 24 小时内的未完成行。超过 24 小时的陈旧行不再占名额。

## 文件范围

- `src/routes/uploads/index.ts`：统计加时间窗；新增常量（如 `ACTIVE_UPLOAD_WINDOW_HOURS = 24`）并写一行注释说明原因。
- `tests/uploads-initiate.test.ts`（必要时 `tests/helpers/uploads.ts`）。
- 定义这条名额规则的 spec（在 `specs/` 里 grep `UPLOAD_QUOTA_EXCEEDED` 找到）补一行修订说明。
- `docs/journal/2026-12-19-upload-quota-window.md`。

## 约束

- 不加迁移，不改、不删任何存量数据，不新增定时任务。
- 只改发起上传时的名额判断。sign-parts / complete / abort 对超过 24 小时的旧会话行为保持不变（旧会话仍可被客户端续传完成或中止）。
- 上限 10 不变；`PART_URL_TTL_SECONDS` 等不动。
- 测试库是 pg-mem，时间窗用应用层算出的截止时间做参数比较，不要依赖 `now() - interval` 这类 pg-mem 可能不支持的写法；测试里时间要可控，不用真实 sleep。
- 不 commit、不 push、不开 PR（收货方做）。

## 验收标准

1. 同一 owner 名下有 10 行 `uploading` 且 `created_at` 均早于 24 小时前：再发起上传成功（不再 429）。
2. 同一 owner 名下有 10 行 24 小时内的未完成行：仍回 429 `UPLOAD_QUOTA_EXCEEDED`（现有行为不变）。
3. 混合：9 行 24 小时内 + 5 行更早 → 成功；10 行 24 小时内 + 若干更早 → 429。
4. 三种状态 `uploading/completing/aborting` 都按同一时间窗计。
5. 现有上传相关测试全部仍绿；`npm test`、类型检查、lint 全过。

## 测试 seam

`tests/uploads-initiate.test.ts`，经 HTTP 路由打 `initiate`（现有 seam，最高层）。先加验收 1 的用例并跑红，再改实现跑绿。

## Out of Scope

- 清理陈旧行或 OSS 上未完成的分片会话（另议）。
- 客户端改动（iOS、安卓各有一张卡）。
- 管理后台展示。

## 交付

最终回复必须是完整报告（回合结束作业即终止）：红、绿两次测试输出各一行事实 + 命令；改了哪些文件；spec 修订的原文；有无与现有设计冲突需要 David 定的点。同样内容写进 journal。
