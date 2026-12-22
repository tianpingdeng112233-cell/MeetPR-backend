# 卡 092-A · 读不出来时按天拆开重读，剩下的说清原因（T2 / P1）

先读仓根 `CONTEXT.md`（有则读）、`CLAUDE.md`，再读 `specs/092-import-detailed-failures/SPEC.md`（正典）、`specs/089-import-partial-weekdays/SPEC.md`、`specs/052-plan-import-ai/SPEC.md`。

## 目标

`POST /plan-imports/:import_id/weeks` 带 `detailed_failures: true` 时：整周读不出来先按天拆开重读；仍读不出来的给出具体原因；单个动作不合格时把已经读到的字段带回来。不带时，除 401/402/403 的归类外，行为与今天完全一样。

## 文件范围

- `src/services/plan-import/`：`model.ts`、`parse-weeks.ts`、`deepseek.ts`、`prompts.ts`、`retry.ts`、`input.ts`、`validate-exercises.ts`、`ground-week.ts`、`week-skeleton.ts`，按需要改。按天拆、找日标签、找第二个周标签放新文件。
- `src/routes/plan-imports.ts`：传新字段、日志计数。
- 测试：新建 `tests/services/plan-import-detailed-failures.test.ts`；补 `tests/services/plan-import-deepseek.test.ts`、`tests/plan-imports.test.ts`。

## 约束

- 先确认 089 的请求体摘要测试是绿的，全程保持绿。
- 不改 `dayBlocks` 认标签的规则。
- 无迁移、无新依赖、无新环境变量。
- 日志不得出现任何单元格原文。
- 仓库是公开的，测试数据全部合成。不需要、也不要去拿 DeepSeek key。

## 测试 seam

见 SPEC「测试 seam」。验收 2、4、5、7、9、10、11、12 必须先看到红，再改绿，红的输出摘要贴进 JOURNAL。

## 验收

SPEC 验收清单第 1–18 条。第 19 条由主代理收货时做。

## 交付

- 分支 `feat/092-import-detailed-failures`，从 `origin/staging` 开。
- JOURNAL 写在 `docs/journal/2026-12-22-092-A.md`：先红后绿的命令与输出摘要、改了哪些文件、没做的事、与 SPEC 不一致的地方及原因。
- 不 commit、不 push，由主代理收货后提交。
