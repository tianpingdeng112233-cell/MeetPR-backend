# 109-A 后端：跳过训练日

先读 `CONTEXT.md`、`CLAUDE.md`、`specs/109-day-skip/SPEC.md`。SPEC 是唯一契约，有矛盾先停下写明，不自行改口径。

**目标**：按 SPEC 完整实装后端，A1–A15 全绿。

**可参考**：`src/routes/plans/student-week-dates.ts`（学员写计划的事务与锁）、`src/handlers/plan-day-completions.ts`（`lockCompletionContext`）、`src/handlers/sets-log.ts`（`withWritablePlanDay` 是记组的共同入口）、`src/domain/plan-handoff.ts`、`src/domain/overview-alerts.ts`、`src/routes/conversations/index.ts`（消息写入）、`src/jobs/activity-settlement.ts`（漏练信号）。

**约束**
- 先在约定 seam 写红测试，再实装。
- 只加字段、只加表；现有返回形状与会话路由对外行为不变。
- 迁移只写文件，不连任何远程数据库。真 PostgreSQL 测试用仓内现有做法起本机临时库，跑完关掉。
- 不碰 `web/`、不改 `db/MIGRATIONS-APPLIED.md`。
- 守仓内 eslint 与 prettier。
- 不 commit、不 push。

**交付**：代码、测试、`.env.example` 的开关、`docs/journal/2026-12-30-109-A.md`（改了哪些读取点、红转绿的测试名、没做到的项）。

**自检**：`pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm test`。回合结束即终止，最终回复必须是完整报告，不要以「接下来会」收尾。
