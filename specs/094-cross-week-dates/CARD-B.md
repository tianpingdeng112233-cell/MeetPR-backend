# 094 卡 B：已练完的训练日不再挡住没练的

先读仓根 `CLAUDE.md`、`CONTEXT.md` 和本目录 `SPEC.md`。T1 修复，不加迁移，不改响应形状。

## 问题（2026-12-28，线上真实学员）

学员把 W1 最后一练挪到 12/27 并在当天练完，W2 第一练仍在 12/16。`trainingDateWindow` 的 `from` 取「前面已完成训练日的最晚有效日期 + 1」，得到 12/28；客户端一次最多翻一周，最晚只能放 12/27，于是没有一天能放，学员端完全拖不动。

## 新规则（David 12/28 拍板）

`date_window.from` 一律等于计划 `start_date`。已完成的训练日只占住自己那一天，不再限制没练的训练日能往前放到哪。

不变的：`to` 的算法；没有未完成训练日时不返回 `date_window`；没练的之间先后严格递增；不能放到任何训练日（含已完成）占用的日期；已完成的不能动；旧接口 `/plans/:id/weeks/:week_number/dates` 与 `week_date_options`。

## 范围

- `src/domain/plan-calendar.ts` 的 `trainingDateWindow`：删掉 `latestCompleted` 相关计算与 9999-12-31 分支，`from` 直接用 `start`。不留死代码。
- `tests/domain/plan-calendar.test.ts`、`tests/plans/training-dates.test.ts`：先写红测，再改实现；原来断言旧 `from` 的用例按新规则改，不许只删。
- `specs/094-cross-week-dates/SPEC.md` 第 1 节第 3 条与相关验收项改成新规则，注明取代日期。
- 新建 `docs/journal/2026-12-28-094-B.md`：根因、改法、测试输出。

## 必须有的测试（走 HTTP，`tests/plans/training-dates.test.ts`）

1. 复现线上：前一练挪到两周后并完成，下一练仍在原日期。GET 详情 `date_window.from` 等于 `start_date`；PUT 把下一练挪到「那次完成日期之前」的空日子成功。先确认它在旧代码上是红的。
2. 仍然拒绝：挪到已完成训练日占用的那天；早于 `start_date`；越过后面没练的训练日。均为 `DATE_NOT_ALLOWED`。

## 闸门

`pnpm exec vitest run --maxWorkers=2 tests/domain/plan-calendar.test.ts tests/plans/training-dates.test.ts`、`pnpm typecheck`、`pnpm lint`、`pnpm exec prettier --check` 改动的文件。本机负载高，不跑全量测试（主代理跑）。不 commit、不 push。最后回复写：改了哪些文件、红测输出、绿测输出、没做的事。回合结束即终止，最终回复必须是完整报告。
