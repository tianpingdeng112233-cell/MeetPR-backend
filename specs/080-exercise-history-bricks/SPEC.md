# 080 — 动作历史按动作块分条，并带回逐组计划值

- **状态**：Ready（2026-12-09 David「定稿」；屏幕稿在 plan-web `specs/042-profile-card-history-autoshow/design/`，本次没有另出可交互稿）。
- **来源**：教练网页端右栏「历史」。David 12/09 看到同一天多块同名动作的组被倒在一起，拍板「一次按动作块算」，并要求「所有历史都分别显示计划和实际的重量」。
- **分级**：T2（改已上线接口的返回，多端共用）/ P1。只加字段，不改旧字段，不加迁移。
- **产品正典**：plan-web `specs/042-profile-card-history-autoshow/SPEC.md` §4。本文件只管接口。
- **部署顺序**：本仓先合并、部署，plan-web 042 再合。

先读仓根 CONTEXT.md、AGENTS.md / CLAUDE.md。

## 已核实的现状（origin/staging，2026-12-09）

- 接口：`GET /coach/students/:id/exercise-stats?exercise_id=…[&sets=N[&reps=M]]`，`src/routes/exercise-stats.ts` → `fetchExerciseStatsDetail`（`src/handlers/exercise-stats.ts`）。
- `recent_sessions`：`groupedSessions(logs)` **只按 `logged_date` 归并**，取最近 5 个日期；每个日期下是这个动作当天的全部组记录，不分属于哪个计划动作，按 `set_index` 排序，没有处方信息。同一天排了两块同名动作时，两块的组混在一起、组号重复。
- `filtered_sessions`（带 `sets` 参数时才有）：先按 `plan_exercise_id` 分组，再按日期分，带 `prescribed { sets, reps }`，只保留处方组数（与次数）匹配的，取最近 5 条。它已经是「一个计划动作在一个训练日」的口径，但不带每组的计划重量与强度。
- `plan_sets` 上每组的计划值：`target_reps` / `target_reps_max`、`intensity_mode` / `target_value`、`target_rpe`、`rir_target`、`target_pct` / `pct_anchor`、`load_mode`、`target_weight`、`weight_low` / `weight_high`。
- **调用方不止一个**：plan-web 的右栏历史、追踪页（`StatsViews`）和 `ContextRail` 都读 `recent_sessions`；iOS `CoachKit`（`APIClient+Students.swift`）与 meetpr-rn 教练侧也调这个接口。已发布的 iOS 包对返回做解码，旧字段的形状和语义不能变。
- 测试：`tests/exercise-stats.test.ts`（HTTP 层集成测试）、`tests/unit/exercise-stats-aggregates.test.ts`。

## 1. 新增字段 `recent_bricks`

带 `exercise_id` 的详情返回里新增 `recent_bricks`（数组，始终返回，没有记录时为空数组）：

- **一条 = 一个计划动作（`plan_exercise_id`）在一个训练日（`logged_date`）的全部组记录**。
- 范围与 `recent_sessions` 相同：同一批 `fetchScopedLogs` 结果（含 canonical 动作归并、计划状态过滤、教练读权限）。
- 排序：`logged_date` 倒序；同一天内按这块动作在当天的先后（训练日顺序，再 `plan_exercises.sort_order`，最后 `plan_exercise_id` 兜底，保证稳定）。
- 取前 5 条（沿用 `EXERCISE_STATS_LIMITS.recentSessions`）。
- 每条的形状：

```jsonc
{
  "date": "2026-11-25",
  "plan_exercise_id": "…",
  "prescribed": { "sets": 3, "reps": 5 },   // 与 filtered_sessions 同义；该计划动作没有 plan_sets 时为 null
  "planned_sets": [ /* 见 §2 */ ],
  "sets": [ /* 与 recent_sessions[].sets 完全相同的对象，按 set_index 升序 */ ]
}
```

## 2. `planned_sets`

`recent_bricks` 与 `filtered_sessions` 的每一条都带 `planned_sets`：该计划动作的全部 `plan_sets`，按 `set_number` 升序。

- 每个元素的字段名、取值与序列化方式，**与教练读取计划的接口里每组对象保持一致，由同一个序列化函数产出**（含 `x-meetpr-caps` 对旧客户端的兼容处理），至少包含：`set_number`、`target_reps`、`target_reps_max`、`intensity_mode`、`target_value`、`target_rpe`、`rir_target`、`target_pct`、`pct_anchor`、`load_mode`、`target_weight`、`weight_low`、`weight_high`。不为这个接口另造一套字段名——网页要用同一个格式化函数把它写成和速记一样的文字。
- 没有 `plan_sets` 的计划动作（如学员自加动作）：`planned_sets` 为空数组，`prescribed` 为 `null`。
- 计划值取**当前**的 `plan_sets`，不回溯当时发布的快照（与 `filtered_sessions.prescribed` 现状一致）。

## 3. 不变的东西

- `recent_sessions`、`by_set_count`、`rep_prs`、`e1rm`、`one_rm_reference` 的形状与语义一律不动。
- `filtered_sessions` 的筛选规则、排序、条数、已有字段不动，只多一个 `planned_sets`。
- 不带 `exercise_id` 的总览返回不动。
- 权限、参数校验、错误码不动。
- 不加迁移，不改表。

## 4. 存量数据

只读接口、不改存储，没有回填。老数据里一个计划动作的组如果分两天打卡，会按日期成为两条，与 `filtered_sessions` 现状一致。

## 5. 验收清单

1. 同一天同一动作有两个计划动作且都有组记录：`recent_bricks` 返回两条，各自的 `plan_exercise_id`、`prescribed`、`planned_sets`、`sets` 互不串；两条的先后与当天动作顺序一致。同一请求里 `recent_sessions` 仍是按日期归并的一条，内容与改动前逐字段相同。
2. `planned_sets` 的条数等于该计划动作的 `plan_sets` 数，顺序按 `set_number`；按重量排的组带 `target_weight`，按 RPE 排的组带 `target_rpe`，字段名与读取计划接口一致。
3. 学员多练的组（`set_index` 超出计划组数）出现在 `sets` 里，`planned_sets` 不为它补元素。
4. 学员自加动作：`prescribed` 为 `null`，`planned_sets` 为 `[]`，`sets` 正常。
5. 记录超过 5 条时只返回最近 5 条；没有记录时 `recent_bricks` 为 `[]`。
6. 带 `sets` / `reps` 参数：`filtered_sessions` 的条目与改动前相同，另外每条多出 `planned_sets`。
7. 带旧版 `x-meetpr-caps`（或不带）请求：旧字段的返回与改动前一致；`planned_sets` 里的重量按读取计划接口的同一规则处理。
8. 非本人学员、已无读权限的教练：仍是 403；参数非法仍是 400。
9. 全量测试、lint、类型检查通过；已发布 iOS 包对这个接口的解码不受影响（新增字段，旧字段原样）。

## 6. 测试 seam

先红后绿，全部落在已有的 HTTP 层：`tests/exercise-stats.test.ts`。

- 新增用例：同日两块同名动作 → `recent_bricks` 两条且 `recent_sessions` 不变（验收 1）；`planned_sets` 的内容与顺序，含按重量 / 按 RPE 两种处方（验收 2）；多练的组与自加动作（验收 3、4）；条数上限与空数组（验收 5）；`filtered_sessions` 多出 `planned_sets` 而其余不变（验收 6）。
- 不为内部分组函数单独开单元测试 seam；接口层能覆盖。

## Out of Scope

- 修改或下线 `recent_sessions`。
- 追踪页、iOS、安卓改用新字段。
- 计划值的历史快照（当时发布的是多少）。
- 任何网页展示逻辑（见 plan-web 042）。
