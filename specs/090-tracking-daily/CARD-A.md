# 卡 090-A · overview 新增 `tracking_daily`（T2 / P1）

先读仓根 `CONTEXT.md`、`CLAUDE.md`，再读 `specs/090-tracking-daily/SPEC.md`（正典）。

## 目标

`GET /students/:id/exercise-stats` 的 overview 回包新增 `tracking_daily`：三项各一组按天明细，全量历史、带补记标记，形状和口径照 SPEC 第 2 节。现有字段一个字节都不变。

## 文件范围

- `src/handlers/exercise-stats.ts`：新增 `buildTrackingDaily`，在 `fetchExerciseStatsOverview` 里接上；新增的类型就近声明。
- `tests/unit/exercise-stats-aggregates.test.ts`、`tests/exercise-stats.test.ts`：加用例。
- 不碰：`day-completion-sets.ts`、计划补记路由、PR 判定、迁移、其他回包字段。

## 约束

- 只加不改（`CLAUDE.md` 硬规则 8）：`e1rm_series`、`weekly_volume`、`weekly_family_metrics`、`intensity_distribution`、`rep_distribution`、`recent_4w` 的输出对同一份数据必须与改动前完全相同。安卓教练端和 iOS 学员端在读它们。
- 口径复用现有函数（`calculateEligibleE1RM`、`resolveCompetitionFamily`、`effectiveRpe`；按天汇总，不用按周），不要复制一份改了的公式。
- 金额式数字沿用现有的百分之一公斤整数累加，再转两位小数字符串，避免浮点误差。
- 不新增依赖、不加迁移。仓库公开：测试数据用合成内容。

## 测试 seam

见 SPEC 第 4 节。主 seam 是 `buildTrackingDaily` 纯函数；验收 1、2、3、5 必须先看到红再改绿，红的输出贴进本卡 JOURNAL。验收 7 在路由测试里对同一份造数比对现有字段。

## 验收

SPEC 验收清单第 1–8 条。`npm test` 与 `npm run typecheck`（或仓内等价命令）全绿。部署由主代理在 David 放行后做，本卡不部署。
