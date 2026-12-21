# 090-A · 追踪按天明细

2026-12-21 · [卡片](../../specs/090-tracking-daily/CARD-A.md) · [接口正典](../../specs/090-tracking-daily/SPEC.md) · T2 / P1 · `feat/090-tracking-daily` · 基线 `12d292f`。SPEC 已确认，状态为 `Ready`，按本次明确委派实装，未改正典或分支。

## 红测

在修改 handler 前运行以下命令。原有字段快照已通过，含 90 天窗口外的实练、窗口内的补记和实练、同一学员在另一教练计划中的实练。新增 6 项纯函数测试和 1 项路由测试按预期失败。路由使用仓内 `supertestApp` 和 pg-mem。

```sh
pnpm exec vitest run tests/unit/exercise-stats-aggregates.test.ts tests/exercise-stats.test.ts -t 'buildTrackingDaily|adds tracking_daily|returns the overview scoped' --reporter=verbose
```

Vitest 原始输出节选（省略堆栈与对象差异）：

```text
 × tests/unit/exercise-stats-aggregates.test.ts > buildTrackingDaily > counts a backfill with filled_by=hold without real RPE
   → buildTrackingDaily is not a function
 × tests/unit/exercise-stats-aggregates.test.ts > buildTrackingDaily > counts a backfill with filled_by=silent without real RPE
   → buildTrackingDaily is not a function
 × tests/unit/exercise-stats-aggregates.test.ts > buildTrackingDaily > counts a backfill with filled_by=null without real RPE
   → buildTrackingDaily is not a function
 × tests/unit/exercise-stats-aggregates.test.ts > buildTrackingDaily > prefers the best eligible real e1RM and separates top sets, volume and effective RPE
   → buildTrackingDaily is not a function
 × tests/unit/exercise-stats-aggregates.test.ts > buildTrackingDaily > keeps history beyond 90 days and carries the latest eligible backfill forward only
   → buildTrackingDaily is not a function
 × tests/unit/exercise-stats-aggregates.test.ts > buildTrackingDaily > omits warm-ups, incomplete, weightless, unclassified and future sets
   → buildTrackingDaily is not a function
 ✓ tests/exercise-stats.test.ts > GET /coach/students/:id/exercise-stats > returns the overview scoped to an accepted coach bond and owned plan logs 337ms
 × tests/exercise-stats.test.ts > GET /coach/students/:id/exercise-stats > adds tracking_daily for all owned dates including backfills and excludes other coaches
   → expected undefined to deeply equal { squat: [ …(3) ], bench: [], …(1) }
 Test Files  2 failed (2)
      Tests  7 failed | 1 passed | 55 skipped (63)
```

## 实装与验收

- [handler](../../src/handlers/exercise-stats.ts) 只在 overview 末尾追加 `tracking_daily`。复用 `fetchScopedLogs` 和学员时区的训练日，不增加查询或起始日期。按主项和日期分组，逐项按日期升序计算。没有当天 e1RM 时，仅强度分母沿用上次的值。
- [纯函数测试](../../tests/unit/exercise-stats-aggregates.test.ts) 覆盖验收 1–5、8。三种来源均按 `assumed` 区分。混合日实练 e1RM 优先，实练无合格值时回退到补记。容量用百分之一公斤整数累加，RPE 只累计实练，`rpe_sum_real` 沿用两位小数字符串。强度和次数分桶包含补记。
- [路由测试](../../tests/exercise-stats.test.ts) 覆盖验收 3、6、7，已有 SPEC 068 用例复验热身不影响回包。沿用仓内 `supertestApp` 走真实 Express、HTTP 解析及 pg-mem，避免监听 TCP 端口。基线与改后使用相同造数，另一教练的组未出现。最早一组为今天往前 90 天，计入历史 `session_count` 和新字段，不进入旧 90 天图表。
- 额外用临时 Vitest 配置分别加载 `git show 12d292f:src/handlers/exercise-stats.ts` 和工作区版本，记录相同路由用例的原始 HTTP 正文。核对顶层键仅多最后的 `tracking_daily`，去掉该字段、恢复末尾右花括号后与基线逐字节相同（1,675 字节）。
- 未改详情接口、补记写入、PR 判定、迁移或依赖。未 commit、push、开 PR 或部署。

## 自检

- `pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm format:check` 和 `git diff --check` 通过。
- 上述红测命令改后 8/8 通过。直接运行 `pnpm test tests/unit/exercise-stats-aggregates.test.ts tests/exercise-stats.test.ts`，纯函数 16 项、路由 47 项，共 63/63 通过，无跳过。
- 基线 `pnpm typecheck`、`pnpm lint` 通过。原样 `pnpm test` 基线 2,177 通过、569 失败、13 跳过。其中 563 项 Supertest 无法读取监听端口、5 项 WebSocket 报 `listen EPERM`，另 1 项 SPEC 068 超过 5 秒，限制并发后通过。沙箱外重跑的审批请求未成功。未验证真实 TCP 下的全量测试。
- 全量用仓外临时 Vitest 配置将需要监听端口的 Supertest 和 WebSocket 传输改为进程内 `supertestApp` / `duplexPair`，保留原断言和仓库配置。命令为 `pnpm run test --config /tmp/meetpr-090-a.hlQBMo/memory.mjs`，最多 4 个 worker。最终 2,753 通过、0 失败、13 跳过。

## 未跑的数据库测试

未配置专用本地 PostgreSQL，以下 13 项与基线一样按原条件跳过。090-A 无依赖真实数据库的未跑用例。

| 文件                                                | 跳过数 |
| --------------------------------------------------- | -----: |
| `tests/migrations/0071-body-weight-records.test.ts` |      5 |
| `tests/injury-consent-postgres.test.ts`             |      4 |
| `tests/coach-applications.test.ts`                  |      1 |
| `tests/events-v2-postgres.test.ts`                  |      1 |
| `tests/plans/plan-groups-postgres.test.ts`          |      1 |
| `tests/plans/plan-templates-postgres.test.ts`       |      1 |
