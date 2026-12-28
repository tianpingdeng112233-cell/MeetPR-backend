# 100 卡 A · 后端：训练模式、整次训练、训练日、PR 手动修改、反馈「动作库」

先读仓根 `CONTEXT.md`、`CLAUDE.md`，再读同目录 `SPEC.md` 全文。本卡 = SPEC 第 3、4 节全部。

- **级别 / 节奏**：T2 / P1。分支 `feat/100-self-train`，base `origin/staging`。PR 等 David「放行」，不自合。
- **文件范围**：`db/migrations/0117-self-train.sql`、`src/db/types.ts`、新的 `src/routes/self-train.ts` 与 `src/handlers/self-train/`、`src/routes/index.ts`（只加挂载）、`src/routes/app-feedback.ts` 与 `src/services/mail.ts`（只加 `catalog`）、对应测试、`specs/100-self-train/contract-samples.json`、`docs/journal/2026-12-27-100-A.md`。不改别的文件；确实要改先停下说明。
- **可复用**：`visibleExerciseQuery` 与 `toExercise`（动作可见范围与形状）、`trainingDay` / `localCalendarDate`、`validationEnvelope`、`route`、`warmup-templates` 的归属校验写法、`tests/injury-consent-postgres.test.ts` 的真实 PostgreSQL 做法。
- **约束**：迁移号开工现场核实三处（staging 头、open PR、`db/MIGRATIONS-APPLIED.md`），不一致就停下报告。所有写入先对本人 `users` 行取 `FOR KEY SHARE`，再锁本人 `self_train_profiles` 行（没有就先插入），最后动别的表。不加新依赖，不加开关，不写 `set_logs`、活动账本、信号、推送。错误体沿用 `{ error: '<machine_code>' }`。
- **契约样例**：`contract-samples.json` 覆盖每个接口的请求与响应（新用户、老学员、一天两次、含失败组与热身、墓碑、409、422、400），用虚构的 uuid 和数据。两端会原样拿去做解码测试。
- **测试**：按 SPEC 第 6 节先写红测试再实装；JOURNAL 记红、绿各一次输出摘要。验收清单逐条对应到测试名。全量测试只在最后跑一次，平时跑定向测试（本机内存紧）。最后跑 `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm test`。
- **交付**：Codex 不 commit、不 push。最终回复写清改动文件、测试结果、没做完的项、与 SPEC 不一致之处。

## 不做

SPEC 的 Out of Scope。对生产或 staging 库执行迁移。
