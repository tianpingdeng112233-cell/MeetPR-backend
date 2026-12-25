# 097 卡 A · 后端：节奏的存取、老版本提示行、模板与填过的阶段

先读仓根 `CONTEXT.md`、`CLAUDE.md`，再读同目录 `SPEC.md` 全文与 `contract-samples.json`。本卡 = SPEC §2 与 §3 全部。

- **级别 / 节奏**：T2 / P1。分支 `feat/097-tempo-field`，base `origin/staging`。PR 等 David「放行」，不自合。
- **文件范围**：`db/migrations/`（一个新文件）、`src/db/types.ts`、`src/routes/plans/`（schemas、serialization、index、templates）、一个生成整句的纯函数文件、`GET /coach/tempo-phases` 的路由、对应测试与 API 文档（仓内若有）。
- **先做**：全仓找出所有写入、复制、克隆 `plan_exercises` 与返回计划动作的出口，列进 `docs/journal/2026-12-25-097-A.md`，再动手。
- **顺手可复用**：`row_key` 查重与 `replacedExerciseIds`（`src/routes/plans/index.ts` 的 batch）、`X-MeetPR-Caps` 解析（`src/handlers/set-log-serialization.ts`）、只在响应里加提示行的写法（088 `stripDropHint` 一带）。
- **约束**：迁移号开工现场核实三处（staging 头、open PR、`db/MIGRATIONS-APPLIED.md`），不一致就停下报告。不碰 spec 096（PR 640）正在改的完成规则。不加新依赖。教练视图不得出现提示行。
- **测试**：按 SPEC §4 的四个 seam 先写红测试再实装；JOURNAL 记下红、绿各一次输出摘要。
- **交付**：Codex 不 commit、不 push。最终回复写清改动文件、测试结果、没做完的项。

## 不做

SPEC 的 Out of Scope。对生产或 staging 库执行迁移。
