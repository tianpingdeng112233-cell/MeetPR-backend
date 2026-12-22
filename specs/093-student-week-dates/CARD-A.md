# 093 卡 A · 后端：学员调整本周训练日期

先读仓内 `CLAUDE.md`、`AGENTS.md`、`CONTEXT.md`，再读同目录 `SPEC.md`（规则、契约、验收清单、测试 seam 都以它为准）。

## 目标

实现 SPEC 第 1–4 节全部内容：迁移、`plan_shift_batches.kind`、`coach_date`、`week_date_options`、`PUT /plans/:id/weeks/:week_number/dates`、`/me/intros`、开关 `STUDENT_WEEK_DATES_ENABLED`。

## 现场线索（自行核对，行号可能已变）

- `src/domain/plan-calendar.ts` 的 `effectivePlanDays` 是有效日期的唯一出口，5 个消费方自动跟随；学员调整作为 `plan_day_shifts` 行叠进去，不要另开一条日期来源。
- `src/routes/plans/index.ts`：教练撤销要排除 `kind='student_week'`；`total_shift_days` / `latest_shift` 要排除；教练改 `start_date` / 起始星期的两条路径与改某天位置的路径要清学员调整；教练改内容的更新路径要保留。
- 教练动日期就清掉没完成那些天的学员调整、从教练日期算，见 SPEC 第 1 节第 6 条；删除必须在校验通过之后，被拒的操作不能留下删除；后移与撤销的组合用例要逐步断言日期与 `coach_date`。
- 迁移号：动手前查 `db/migrations/` 与其他工作树。0111 已被 spec 091 占用，本卡预计 0112。
- spec 091、092 的实装在别的工作树同时进行，也会改 `plans/index.ts`。改动尽量集中，写接口的主体放到新文件，别顺手重排旧代码。

## 约束

- 不改老学员接口 `POST/DELETE /plans/:id/shift` 的行为与返回。
- 不碰生产、staging 数据库与任何真实账号；不写密钥。
- 不 commit、不 push、不开 PR。

## 测试 seam

按 SPEC「测试 seam」四处，先红后绿，不新开测试层。

## 交付

- `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build` 的结果。本机同时有多个作业，平时只跑相关测试文件，全量只在收尾跑一次，`pnpm test` 限制到 3 个 worker。沙箱里跑不了的如实写明。
- 记录写进 `docs/journal/2026-12-22-093-A.md`：改动文件、红绿对照、迁移与回滚 SQL、拿不准的地方。
- 最终回复是完整报告，回合结束即终止。
