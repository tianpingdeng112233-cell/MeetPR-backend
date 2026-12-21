# 卡 089-A · 有一天星期认不出时不再整周失败（T1 / P1）

先读仓根 `CONTEXT.md`、`CLAUDE.md`，再读 `specs/089-import-partial-weekdays/SPEC.md`（正典）和 `specs/052-plan-import-ai/SPEC.md`。

## 目标

`POST /plan-imports/:import_id/weeks` 带 `partial_weekdays: true` 时，一周里有一天星期没认出来、或两天星期相同，不再整周 `BAD_OUTPUT`；返回里标出是哪一天、日标签在哪一格。不带这个字段时行为与今天完全一样。

## 文件范围

- `src/services/plan-import/`：`model.ts`、`week-skeleton.ts`、`parse-weeks.ts`、`ground-week.ts`、`deepseek.ts`、`prompts.ts`、`input.ts`，按需要改，不新增模块以外的东西。
- `src/routes/plan-imports.ts`：只把新字段传下去。
- 测试：新建 `tests/services/plan-import-partial-weekdays.test.ts`；补 `tests/services/plan-import-deepseek.test.ts`、`tests/plan-imports.test.ts`。
- 回归基线 `specs/089-import-partial-weekdays/fixtures/weekend-week.json` 已在仓里，直接读，不要改它。

## 约束

- 不带 `partial_weekdays` 时，发给 DeepSeek 的请求体逐字节不变，校验结果不变。先写这条测试（现状应为绿），再动代码，全程保持绿。
- 无迁移、无新依赖、无新环境变量。
- 日标签原文只进返回体，不进日志。
- 不要顺手改 `dayBlocks` 对合写标签的识别（见 SPEC 的 Out of Scope）。
- 不需要、也不要去拿 DeepSeek key；全部用假模型和假 `fetch` 测。

## 测试 seam

见 SPEC「测试 seam」。主 seam 是 `parseWeeks` + 假 `PlanImportModel`。验收 1、3、4 必须先看到红（现状：`BAD_OUTPUT` 或 `REGION_SUSPECT`），再改绿，红的输出贴进 JOURNAL。

## 验收

SPEC 验收清单第 1–11 条。第 12 条由主代理收货时做。

## 交付

- 分支 `feat/089-import-partial-weekdays`，从 `origin/staging` 开。
- JOURNAL 写在 `docs/journal/2026-12-21-089-A.md`：先红后绿的命令与输出摘要、改了哪些文件、没做的事。
- 不 commit、不 push，由主代理收货后提交。
