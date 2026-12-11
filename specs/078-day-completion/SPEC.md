# 121 — 训练日完成改为三种来源（backend 078）

- **状态**：Confirmed（2026-12-07 /grill，David「确认」）+ 定稿（屏幕稿 v2 与可交互稿，2026-12-07 David「定稿」）。可派四仓卡。
- **来源**：2026-11-01 至 12-07 线上 377 个训练日里漏按「长按完成」68 天（18%），最近两周 24–26%。漏按让学员卡在旧训练日，教练晚一天左右才看到。
- **分级**：T3（推翻 2026-08-08「结算权只在长按」与 spec 110 的只读预览）/ P1，目标下一班车（iOS 1.0(46)、安卓 CN21）。四仓：backend / iOS / Android / plan-web。
- **正典范围**：本文件管训练日怎么完成、游标默认打开哪一节、正在练的计划怎么切换、系统补齐的组怎么记和怎么显示。取代 spec 115（下线）、spec 110 规则 4（只读翻看）与 ③ 提示条；110 其余规则（服务端推导正在练、日期不重叠）继续有效。单计划内记录、视频、撤销仍遵守 102 / 101 / 104。
- **决策记录**：backend `docs/adr/0001-training-day-completion.md`。词汇见各仓 CONTEXT.md：训练日完成、静默完成、系统补齐、全部完成 / 部分完成 / 未练、正在练的计划、游标日、蓄力完成。

先读各仓根 CONTEXT.md、AGENTS.md / CLAUDE.md。

## 已核实的现状（2026-12-07，各集成分支）

- 完成记录只有两处写：学员 `POST /plans/days/:dayId/complete`（`source='manual'`，可带 `actual_completion_date`），和教练导入历史（`'backfill'`）。`'auto'` 在 CHECK 里但没有代码写。服务端没有任何自动完成。
- 两端长按都在客户端把没勾的行按当前显示值写成普通已完成组（`assumed=false`），再调 complete。iOS 见 `TodayWorkoutViewModel.finishAllDay`，安卓见 `TodayWorkoutView.tsx completeDay` + `all-day-sheet.ts completionWrites`。
- `set_logs.assumed` 只由导入历史写 true；学员任何一次写组都会把它改回 false；客户端不能传。e1RM、成绩统计、PR 触发、重量建议、活动账本都已排除 `assumed`；PR 基线查询（`pr-detection.ts:213-231`）故意不排除；`sets-delete` 不让学员删 assumed 行。安卓多处读取已把 assumed 当「不算」。
- 撤销：`DELETE /plans/days/:dayId/complete`，7 天内、同计划最近一条，只删完成记录不动组。
- 正在练的计划：`domain/plan-handoff.ts currentPlanId`，锚 = `latest_record_at` 最大的计划。服务端不拦截往非当前计划写组，只读是客户端规则。
- 游标：两端都是「按顺序第一个没有完成记录的训练日」，与时钟无关。
- 总览「未完成 n」：已完成训练日里没记或失败的处方组，时间戳取 `completed_at`，在教练上次查看之后才算新提醒。
- 网页编排「✓ 已练」：`BlockGrid.tsx:393`，有完成记录或每行都有记录就显示。`ActualSet` 丢掉了 `assumed`。

## 规则

### R1 训练日只有三种完成来源

1. **处方组全部有结果**（每个处方组都是完成或失败）→ 立刻完成，`source='auto'`。
2. **长按全部完成** → 没有结果的处方组由系统补齐，然后完成，`source='manual'`。
3. **静默完成**：学员在某个训练日记下第一组时，按顺序排在它前面、记过组但还没完成的训练日全部完成，没有结果的处方组由系统补齐，`source='silent'`。不弹任何界面，不推送教练。

「按顺序排在前面」= 同一学员同一次绑定的已发布计划，先按 110 的接续顺序（`start_date`、`created_at`、`id`）排计划，计划内按 `week_number, day_of_week, sort_order, id` 排训练日。休息日与占位日不参与。一组没记的训练日永远不会被系统完成。

过了凌晨 4 点本身不写任何完成。

### R2 系统补齐

- 补齐的组按处方写：次数、重量（处方为百分比 / RPE 时取客户端当时显示的建议值；服务端补齐时取处方目标值，没有重量就留空），`completed=true`、`failed=false`。
- 补齐的组标 `assumed=true`，并新增 `set_logs.filled_by`（`'hold' | 'silent'`，导入历史为 NULL），用来和导入历史区分。
- 继承 assumed 的全部现有排除：不进 e1RM、成绩统计与周总量、PR 触发、重量建议、活动账本。另外 **PR 基线也排除 `filled_by IS NOT NULL`**（导入历史照旧计入）。
- 教练端算作做了：计入「全部完成」与完成率。
- 学员改了某个补齐的组（改数、改成失败），这一组变回真实记录（`assumed=false`、`filled_by=NULL`），沿用现有 upsert 行为。
- 撤销一个训练日的完成时，同时删掉这一天 `filled_by IS NOT NULL` 的组。

### R3 完成以后

- 全部有结果触发完成时，客户端照常弹奖励页（与长按相同，自动关闭），关闭后**停在这一天**，不跳走。
- 训练日完成后，在完成当天的训练日（凌晨 4 点分界）内仍可改数、加组、标失败，不用先撤销；过了凌晨 4 点回到现有只读规则，要改先撤销。
- 撤销规则不变（7 天内、同计划最近一条）。撤销 `auto` 完成后，下一次改组若仍是全部有结果，会再次完成。

### R4 默认打开哪一节（纯显示规则，不存状态）

训练页默认打开：在正在练的计划里按顺序找第一个**未完成**的训练日；如果它**记过组、且最后一组的训练日（4 点分界）早于今天**，跳过它继续往后找；本计划找完，继续到下一份已发布计划按同样规则找；都没有则停在最后一个训练日（现有周期完成态不变）。

被跳过的训练日保持未完成，周条上照常是金底无勾，学员点回去能接着记。

### R5 正在练的计划

- 服务端 `currentPlanId` 的锚改为：**按接续顺序最后一份有组记录（含系统补齐以外的任何组）的计划**，不再按时间取最近记录。锚里还有未完成的训练日就是它；否则顺延到下一份有未完成训练日的计划；完全没有记录时取顺序最早且有未完成训练日的那份；都没有取最近发布的一份。
- 结果：旧计划里有一组没记的天时仍是旧计划；学员在下一份计划里记了组，就换成下一份。
- 下一份计划随时可看、可记（取消 110 规则 4 的只读）。在下一份计划里记组时，R1.3 会把旧计划里记过组的天静默完成；一组没记的天保持未完成、不挡任何东西，教练端显示「未练」。

### R6 「上次练完了吗」卡片（spec 115）两端下线

删卡片与入口，`WorkoutResumeVisits` / `SessionResumeSheet` 等本地记录一并移除。`actual_completion_date` 契约保留（静默完成与回填会用）。

### R7 教练网页标签

- 计划编排「显示实际」日头：`✓ 已练` 换成三种标签，只看组：
  - **全部完成**：处方组都有结果（完成、失败或系统补齐）。
  - **部分完成 x/y**：有结果的处方组 x、处方组总数 y，0 < x < y。
  - **未练**：一组没记，且学员已经在顺序更靠后的训练日记过组（同计划或之后的计划）。
  - 其他（还没轮到）不挂标签。
- 系统补齐的组在实际值里显示处方值，灰字加点线下划线，悬停提示「系统补齐」。
- 总览提醒「未完成 n」改为「失败 n」，只数失败组，颜色同「RPE 超标」。后端 `incomplete` 提醒在开关打开后只发 `reason='failed'`。
- 删除日、拖动日的锁定（`blockDayDeletionLocked` 等用 `completedAt || hasLogs` 的地方）口径不变。

### R8 推送与提醒

- `auto` 与 `manual` 完成的推送、事件与现在的长按完成一致。
- `silent` 完成不推送、不写学员可见事件；教练端只有标签变化。
- 补齐的组不触发任何提醒。

## 各端改动

### backend（spec 078）

- 迁移（开工核实空号，预计 0098，additive）：`set_logs.filled_by TEXT NULL CHECK (filled_by IN ('hold','silent'))`；`plan_day_completions.source` CHECK 增加 `'silent'`。`src/db/types.ts` 手动同步。
- 开关 `DAY_COMPLETION_V2_ENABLED`（默认 false）。打开后才执行 R1.1、R1.3 的服务端自动完成，以及 R7 的提醒口径。`POST .../complete` 的补齐参数不受开关限制（只有新客户端会传）。
- `POST /plans/days/:dayId/complete` 新增可选 body `fill: [{ plan_exercise_id, set_index, reps, weight_kg, rpe? }]` 与 `fill_remaining: true`：先按 `fill` 写客户端显示值，再把仍没有结果的处方组按处方目标补齐，全部 `assumed=true, filled_by='hold'`，与完成记录同一事务。不传时行为与现在一致（旧客户端）。
- 写组路径（`upsertSetLog` / `upsertAdhocSetLog` 之后，同事务或紧随其后可重试）：开关打开时，① 这一天若是本次第一次有组，执行 R1.3；② 这一天若所有处方组都有结果且没有完成记录，写 `source='auto'`。`completed_at=now()`，`actual_completion_date` 取这一天最后一组的训练日。
- 静默完成写入的组 `filled_by='silent'`；`completed_at` 取被完成那天最后一组的 `logged_at`（避免总览刷出旧提醒），`actual_completion_date` 同上。
- 撤销：同时删除这一天 `filled_by IS NOT NULL` 的组。
- `currentPlanId` 按 R5 改锚。`visibleToLegacyStudent` 不改。
- PR 基线排除 `filled_by IS NOT NULL`；总览 `incomplete` 在开关打开后只发 failed。
- `GET /students/:id/sets`、学员计划详情里的组记录带出 `filled_by`。
- 回填（R9）：只读影响面 SQL + 回填脚本，放 `db/oneoff/`，**不放进迁移目录、不自动执行**。

### iOS（release/1.0）

- 按钮文案 `student.todayWorkoutScreen.copy021` 改「长按全部完成」，`copy022`（无障碍）改「长按全部完成」；繁中「長按全部完成」，英文「Hold to finish all」。补记变体（quick log）不改。
- 长按：不再把没勾的行写成普通已完成组；改为调 complete 时带 `fill`（学员改过显示值但没勾的行，按显示值）与 `fill_remaining: true`。离线时沿用 102 的完成闸门排队。
- 本地判断处方组全部有结果 → 立刻按 R3 弹奖励页并调 complete（不带补齐），停在当天。服务端也会自动完成，complete 幂等。
- R3 完成当天可改：`FlexibleTrainingDay.canWrite` 等可写判断放宽到「未完成，或完成于今天这个训练日」。
- R4 默认日：改 `StudentPlanSequence.cursorDay` 的调用处，使用「最后一组训练日」跳过规则并能跨到下一份计划。
- R5：去掉 `isPreviewingPlan` 的只读与「仅预览」「练完当前周期后开始」「当前周期还有 N 节没练」；保留「新周期」标签与右上角「回到正在练」（仅当查看的不是正在练的计划）；周条用金底。去掉 `student.handoffStarted` 提示条。
- R6：删 `WorkoutResumeSheet`、`WorkoutResumeVisits` 及其接线与测试。
- 读取到 `filled_by` 不为空的组按已完成显示（学员端不区分）。

### Android（main）

与 iOS 同一套：`StudentKit.json copy021/022` 文案；`completeDay` / `completionWrites` 改为 complete 带 `fill` + `fill_remaining`；本地全部有结果即完成并弹奖励页；当天可改；`sequence.ts cursorDay` 调用处按 R4；`TodayWorkoutView.tsx` 去掉 `preview` 只读、预览底栏、`handoff-notice`；删 `SessionResumeSheet` 及接线；`exercise-progress.ts` / `all-day-sheet.ts` 里「assumed 不算结果」的判断改为：`filled_by` 不为空的组算结果（导入历史的 assumed 维持原判断）。

### plan-web（main）

- `ActualSet` 带上 `assumed` 与 `filled_by`；R7 三种日头标签（替换 `S.editor.blockDone` 的展示，字符串简繁英齐）；系统补齐的组的样式与悬停提示；总览 `incomplete` 文案「失败 n」与颜色。
- 「未练」需要的「学员已经练到后面」：用编排器已拿到的实际记录在前端判断，同计划内看后面的天，跨计划看接续状态（`handoff_status` 为 past 视为已越过）。

## 屏幕定稿转写

以 `prototype.html`（可交互稿，2026-12-07 定稿）为准，像素与颜色沿用现有设计 token。

1. 训练中：底部黑色长按按钮，文案「长按全部完成」，其余不变。
2. 最后一组勾上：弹奖励页，自动关闭后停在当天；周条当天出现绿勾；底部换成现有完成条「今日训练完成 · N 组 · 查看回顾 ›」+「↶ 撤销完成」；展开的动作下仍有「+ 加一组」。
3. 隔天打开（昨天记过组没完成）：默认打开下一节，标题「今天 · k 个动作」；昨天在周条上金底无勾；没有任何卡片或提示。
4. 在下一节记下第一组：上一节在周条上出现绿勾，无弹窗、无提示、无奖励页。
5. 翻到下一份计划：大标题 `W1`，右侧灰色「新周期」标签，最右「回到正在练」描边胶囊按钮；副标题「12.01 计划 · 共 12 周」；周条金底；动作可勾、可展开、可拍；底部「长按全部完成」。在这里记组后正在练的计划切过去，「新周期」与「回到正在练」消失，换回「整个周期 ›」。
6. 教练编排日头：右上角小标签，全部完成（绿底）、部分完成 x/y（黄底）、未练（灰底）；系统补齐的值灰字点线下划线。
7. 教练总览：「未完成 n」→「失败 n」（红底，同 RPE 超标）。

## R9 存量与上线

1. 上线前出只读影响面 SQL 给 David：会被回填的学员数、训练日数、每人最多几天，以及「最后一组距今」分布。
2. 回填对象：记过组（非 assumed）、没有完成记录、并且按 R1 顺序排在它后面的训练日里有组记录的训练日。写 `source='backfill'`、`completed_at` = 这一天最后一组的 `logged_at`、`actual_completion_date` = 其训练日；**只补完成，不补组**。
3. 顺序：先备份 `plan_day_completions`（表名带日期），再执行回填，再打开 `DAY_COMPLETION_V2_ENABLED`。三步都是 prod 门禁，等 David 放行。
4. 新客户端在开关关闭时也必须正常：长按补齐照常（补齐参数不受开关限制），只是没有服务端自动完成与静默完成；默认日规则仍能跳过记过组的旧天。
5. 旧客户端（iOS ≤45、安卓 ≤CN20）在开关打开后：会看到服务端自动 / 静默完成的天变成已完成；补齐的组在旧安卓上可能显示为未勾，可接受；不得崩溃、不得丢数。

## 验收清单

服务端（HTTP 层，开关开 / 关各跑一遍）：
- [ ] A1 全部处方组有结果（含失败）后，下一次写组即产生 `auto` 完成；开关关闭时不产生。
- [ ] A2 长按带 `fill` + `fill_remaining`：客户端值按传入写，其余按处方，全部 `assumed=true, filled_by='hold'`，完成与补齐同事务；不带参数时与现网一致。
- [ ] A3 在后面的训练日写第一组：前面记过组未完成的天全部 `silent` 完成并补齐；一组没记的天不动；第二组起不再触发；跨计划同样生效。
- [ ] A4 补齐的组不进 e1RM、周总量、PR 触发、PR 基线、重量建议；教练完成率计入。
- [ ] A5 学员改一个补齐的组后它变成真实记录；撤销完成删掉这一天所有补齐的组，真实组不动。
- [ ] A6 正在练的计划：旧计划有一组没记的天→旧计划；在新计划记一组→新计划；之后再记旧计划剩下的天不切回。
- [ ] A7 `silent` 完成不推送、无学员可见事件；`auto` 与长按一致。
- [ ] A8 开关打开后总览只出现失败提醒；回填后不出现大批新提醒。
- [ ] A9 回填 SQL 在临时库（全量迁移+夹具）上跑通，只读影响面 SQL 只有 SELECT。

学员端（iOS 用 `iPhone 17e`，安卓用验收专用模拟器，两端同批验）：
- [ ] B1 按钮文案「长按全部完成」，简繁英三种语言正确。
- [ ] B2 勾完所有处方组→弹奖励页→自动关闭→停在当天，周条有勾，完成条出现，仍能加组、改数、标失败。
- [ ] B3 只勾一部分长按→奖励页；没勾的组在本地与服务端都按 R2 补齐；教练端标「全部完成」。
- [ ] B4 记一部分不按完成，改设备时间过凌晨 4 点后冷启动：默认打开下一节；昨天金底无勾、点回去可记；没有「上次练完了吗」卡片。
- [ ] B5 在下一节记第一组：昨天出现勾，无任何弹窗或提示。
- [ ] B6 往后翻到下一份计划：可勾、可拍、可长按；有「新周期」与「回到正在练」；没有「仅预览」和「当前周期还有 N 节没练」；记一组后切到新计划，旧计划记过组的天有勾。
- [ ] B7 离线（飞行模式）勾完全部组：本地立刻完成与奖励页，联网后服务端一致，不重复完成、不丢组。
- [ ] B8 撤销完成：补齐的组消失，真实组保留；游标回到这一天。
- [ ] B9 带历史的老账号升级后第一屏：有漏按旧天的账号默认打开正确的下一节，没有卡片，不崩溃。
- [ ] B10 深浅色、大字模式下新文案与「回到正在练」不截断。

教练网页：
- [ ] C1 编排「显示实际」：全部完成 / 部分完成 x/y / 未练 / 无标签四种情况各有一例与 R7 一致。
- [ ] C2 系统补齐的值灰字点线、悬停「系统补齐」；导入历史的组样式不变。
- [ ] C3 总览「失败 n」计数只含失败组。

## 测试 seam（先红后绿，越少越好）

- **backend**：HTTP 层 `tests/plans`（complete / undo / plan-handoff）与 `tests/sets`（`POST /sets/log`），复用现有夹具；R1 顺序与 R5 锚抽纯函数单测。PR 基线与 e1RM 排除各一条。开关开 / 关参数化。
- **iOS**：`TodayWorkoutViewModel` 的公开入口（勾组、长按、默认日选择、翻计划）+ `StudentPlanRepository` HTTP fixture；默认日规则对 `StudentPlanSequence` 加纯函数测试（注入「今天」）。
- **Android**：`TodayWorkoutView` 的现有 screen 测试（`__tests__/all-day-view.test.tsx` 一带）+ `sequence.ts` 纯函数测试；与 iOS 共用同一组场景（B2–B6）。
- **plan-web**：`BlockGrid` / `blockGridModel` 的标签推导纯函数测试 + 一条渲染测试；`overviewBoard` 文案测试。
- 三端共用同一组后端 fixture（含 `filled_by`、`silent` 完成、跨计划）。

## Out of Scope

- 「查看回顾」的去留（进埋点卡，攒 4 周数据再定）；休息计时、周期走势、练完复盘的埋点。
- 热身组、计划外加组、自加动作（2027-03-07 复查）。
- 锁屏卡 / 常驻通知 / Live Activity。
- 补记（quick log，spec 081）入口与文案。
- 教练端 App（首发只上学员端，spec 120）。
- Global 环境上线；国内以外的回填。
- 改撤销窗口、改推荐日期算法、按日期推进。
