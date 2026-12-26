# 098 卡 A · 后端：热身模板、自动带上、定格与热身完成

先读仓根 `CONTEXT.md`、`CLAUDE.md`，再读同目录 `SPEC.md` 全文与 `contract-samples.json`。本卡 = SPEC §2 与 §3 全部。

- **级别 / 节奏**：T2 / P1。分支 `feat/098-pre-training-warmup`，base `origin/staging`。PR 等 David「放行」，不自合。
- **文件范围**：`db/migrations/`（一个新文件）、`src/db/types.ts`、`src/routes/plans/`（schemas、serialization、index）、新的热身模板路由与挂载、一个规则纯函数文件、一个定格处理文件、打卡与训练日完成的现有写入处（只加定格调用）、对应测试与 API 文档（仓内若有）。
- **先做**：全仓找出 ① 所有新建、删除、重建 `plan_days` 的路径；② 所有写 `plan_day_completions` 与 `set_logs` 的路径；③ 所有返回计划树给学员或教练的出口，以及按 `plans.updated_at` 做的缓存或条件判断。列进 `docs/journal/2026-12-26-098-A.md`，再动手。
- **顺手可复用**：`src/routes/plans/templates.ts`（归属校验、上限、版本冲突）、`days/batch` 里 `plan_day_shifts` 改挂到新训练日的写法、`lockCompletionContext`、`X-MeetPR-Caps` 解析、`visibleExercisesForCoach`、`readCalendar`（usage 的日期）。
- **约束**：迁移号开工现场核实三处（staging 头、open PR、`db/MIGRATIONS-APPLIED.md`），不一致就停下报告。锁顺序沿用 plan → day。不加新依赖。学员不带 `warmup` 标记时响应不得多任何字段。
- **测试**：按 SPEC §4 的四个 seam 先写红测试再实装；JOURNAL 记下红、绿各一次输出摘要。全量测试只在最后跑一次，平时跑定向测试（本机内存紧）。
- **交付**：Codex 不 commit、不 push。最终回复写清改动文件、测试结果、没做完的项。

## 不做

SPEC 的 Out of Scope。对生产或 staging 库执行迁移。
