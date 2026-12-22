# 094 卡 A · 后端：学员跨周调整训练日期

先读仓内 `CLAUDE.md`、`AGENTS.md`、`CONTEXT.md`，再读同目录 `SPEC.md` 与 `specs/093-student-week-dates/SPEC.md`。规则、契约、验收清单、测试 seam 都以 094 SPEC 为准。

## 目标

实现 094 SPEC 第 1–3 节：学员详情的 `date_window`、`PUT /plans/:id/training-dates`。不加迁移，不改旧接口。

## 现场线索（自行核对）

- `src/routes/plans/student-week-dates.ts` 是旧接口主体，写入、清理空批次、重试判断都在里面。新接口与它共用这些步骤，抽成同文件里的小函数即可；旧接口的外部行为不能变。
- `src/domain/plan-calendar.ts`：`planDayDates`、`weekDateOptions`。`date_window` 的纯函数放在旁边。
- `src/handlers/plan-dates.ts`：`readCalendar(..., 'student')` 的 `siblings` 含所有教练的计划，且没带 `coach_id`；新规则只看同一教练、排在后面的那份。`range()` 的 `occupiedStart` / `occupiedEnd` 是「第一个 / 最后一个训练日」的现成来源，但注意它把 `start_date` 也算进占用区间，取「下一份的第一个训练日」时要按训练日算。
- `src/routes/plans/index.ts` 约 415 行是详情拼装处，约 1404 行是旧路由挂载处。

## 约束

- 旧接口、`week_date_options`、老学员接口 `/plans/:id/shift` 的现有测试不改一行。
- 不碰生产、staging 数据库与任何真实账号；不写密钥。
- 不 commit、不 push、不开 PR。

## 交付

- `pnpm typecheck && pnpm lint && pnpm format:check && pnpm build` 与相关测试文件的结果。本机同时有多个作业：平时只跑相关测试文件，`pnpm test` 限制到 3 个 worker，全量只在收尾跑一次；沙箱里跑不了的如实写明，由我补。
- 记录写进 `docs/journal/2026-12-22-094-A.md`：改动文件、红绿对照、拿不准的地方。
- 最终回复是完整报告，回合结束即终止。
