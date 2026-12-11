# 083-A · 计划模板存取接口

先读仓内 `CLAUDE.md`、`CONTEXT.md`（有则读）和 `specs/083-plan-templates/SPEC.md`。

- **目标**：按 SPEC 实装迁移 0103（编号开工现场核实）+ `/coach/plan-templates` 五个接口。
- **文件范围**：`db/migrations/0103-plan-templates.sql`、`src/db/types.ts`、新路由文件（挂在 `src/routes/index.ts`，教练鉴权）、zod 校验（复用 `src/routes/plans/schemas.ts` 的 set 字段校验，不另写一套）、`tests/` 新测试、`docs/journal/2026-12-11-083-A.md`。
- **约束**：纯新增；不改现有表与响应；不加任何环境开关（新接口老客户端不会调用）；错误体 `{ error: '<code>' }`；守仓内 lint / prettier / typecheck。不做生产迁移、不部署。
- **验收标准**：SPEC §3 每个接口按表格行为工作；§5 列出的用例全部先红后绿；`pnpm lint`、`pnpm typecheck`、`pnpm build`、定向测试通过；JOURNAL 写清跑过的命令与结果、沙箱里跑不了的命令原样列出。
- **测试 seam**：supertest HTTP 合约（`tests/plans/` 下现有写法）+ 迁移测试（`tests/migrations/` 现有写法）+ 一条真库 postgres 用例（照 `tests/plans/plan-groups-postgres.test.ts`）。
