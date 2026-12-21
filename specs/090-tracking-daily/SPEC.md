# 090 — 追踪按天明细 `tracking_daily`（补记进图 + 网页自选范围的契约）

- **Status**: Ready（2026-12-21 /grill 两轮 9 题，David「确认」；网页稿同日「定稿」）
- **级别 / 节奏**: T2（接口契约）/ P1。合并与部署等 David 放行；部署先于网页 057。
- **界面 spec**: `meetpr-plan-web/specs/057-tracking-backfill-range/SPEC.md`（追踪页怎么画、怎么选日期）。本文是接口正典。
- **起因**: 教练「补记过去训练」后追踪页空白。现有统计（`exercise-stats.ts`）一律跳过 `assumed = true` 的组，并且只看最近 90 天。网页改成每张卡自选起止日期、补记的组浅色进图，需要一份不截窗口、带补记标记的按天明细。

## 1. 拍板摘要

- 补记（教练补记、导入时勾选补记）与系统补齐（学员长按全部完成、静默完成）都进追踪图，网页浅色区分。在后端都是 `set_logs.assumed = true`。
- 平均 RPE 只算实练的组。分布类（强度、次数、容量占比）补记的照常计入。
- 窗口由网页每张卡自选，默认 30 天；后端返回该教练名下这个学员的全部历史，网页本地截取。
- **现有字段一律不改语义**：`e1rm_series`、`weekly_volume`、`weekly_family_metrics`、`intensity_distribution`、`rep_distribution`、`recent_4w` 等仍按 90 天、仍排除补记。安卓教练端成长区与 iOS 学员端依赖它们（`meetpr-rn` `GrowthSection`、`MeetPR` `ProgressMetrics`）。

## 2. 接口

`GET /students/:id/exercise-stats`（overview，教练调用）回包**新增**一个字段，其余不动：

```ts
tracking_daily: Record<'squat' | 'bench' | 'deadlift', TrackingDay[]>

interface TrackingDay {
  date: string;                       // YYYY-MM-DD，组的 logged_date
  e1rm: { value: string; backfilled: boolean } | null;
  volume_real_kg: string;             // 实练组 Σ 重量×次数，两位小数字符串，与现有 volume 同格式
  volume_backfilled_kg: string;       // 补记组 Σ 重量×次数
  rpe_sum_real: string;               // 实练组 effectiveRpe 之和
  rpe_count_real: number;             // 实练组里有 RPE 的组数
  top_real: TopSet | null;            // 当天实练组里最重的一组
  top_backfilled: TopSet | null;      // 当天补记组里最重的一组
  intensity_buckets: { lt70: number; b70_80: number; b80_90: number; gte90: number };  // 含补记
  rep_buckets: number[];              // 长度 8，下标 0..7 对应 1..8+ 次，含补记
}

interface TopSet { weight_kg: string; reps: number; intensity: string | null } // intensity = 重量 ÷ 当日 e1RM × 100，一位小数
```

### 2.1 口径

- **取哪些组**：与现有 overview 相同的范围（`fetchScopedLogs`：这位教练给这个学员的、状态为 published/paused/completed 的计划下的组），`completed = true`、非热身、`weight_kg` 非空；到学员时区的今天为止，**不设起始窗口**。
- **分项**：与现有同口径。e1RM 用 `resolveCompetitionFamily`，容量、RPE、顶组、分布用 `main_lift_family`，与 `buildE1RMSeries` / `buildTrackingAggregates` 现在的取法一致。`other` 不返回。
- **只输出有组的天**：某项某天一组都没有就不出这一行；数组按日期升序。
- **`e1rm`**：当天实练组里 `calculateEligibleE1RM` 的最大值，`backfilled = false`；当天没有合格的实练组时，取补记组的最大值，`backfilled = true`；都没有为 `null`。
- **RPE**：只累计 `assumed = false` 的组，取值用现有 `effectiveRpe`。
- **强度分母**：该项「截至当天」最近一个非空 `e1rm.value`（含补记的值、含当天）。没有分母时这组不进 `intensity_buckets`，`TopSet.intensity` 为 `null`。与现有 `e1rmAtDate` 同样取法，只是序列里多了补记点。
- **次数分桶**：`max(1, min(8, reps))`，与现有 `rep_distribution` 相同。
- **补记来源不区分**：`filled_by` 为 `hold`、`silent` 或空的 `assumed` 组一视同仁。

### 2.2 量级

全量历史按天、三项，一年约 450 行。不做分页。若后续单个学员超过 2000 行再议。

## 3. 验收清单

1. 学员只有补记组的某天：该天出现在 `tracking_daily`，`e1rm.backfilled = true`，`volume_backfilled_kg` > 0，`volume_real_kg = "0.00"`，`rpe_count_real = 0`，`top_real = null`。
2. 同一天既有实练又有补记：`e1rm` 取实练最大值且 `backfilled = false`；两种容量分开；`top_real` 与 `top_backfilled` 都有。
3. 早于 90 天的组出现在 `tracking_daily`。
4. 强度分桶与次数分桶计入补记组；分母取截至当天最近的 e1RM（含补记值）。
5. 长按全部完成（`filled_by = 'hold'`）、静默完成（`'silent'`）、教练补记（`filled_by` 空）三种补记组都被计为补记。
6. 别的教练给同一学员的计划下的组不出现（与现有 overview 范围一致）。
7. **回归**：现有字段对同一份数据输出不变（补记仍不计、仍是 90 天）。
8. 热身组、未完成组、`weight_kg` 为空的组不出现。

## 4. 测试 seam

- **主 seam：纯函数**。在 `exercise-stats.ts` 新增 `buildTrackingDaily(logs, onboarding, endDate)`，在 `tests/unit/exercise-stats-aggregates.test.ts` 先红后绿覆盖验收 1、2、3、4、5、8。红的输出贴进 JOURNAL。
- **路由 seam**：`tests/exercise-stats.test.ts` 加一条，确认 overview 回包带 `tracking_daily`、范围与验收 6 一致，并对验收 7 做快照式回归（同一份造数，现有字段与改动前相同）。
- 不加迁移，不加索引。

## 5. Out of Scope

- 现有字段的语义、90 天窗口、`recent_4w` 完成率。
- 学员端接口、PR 判定、补记写入逻辑（`day-completion-sets.ts`、计划补记路由）。
- 按日期范围的服务端查询参数（网页本地截取）。
