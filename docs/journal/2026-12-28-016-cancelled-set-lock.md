# 2026-12-28 · 016 卡 A · 取消后编辑处方与硬拉 e1RM 上限

P1 · `fix/cancelled-set-lock` · 基线 `61e5b3f`。在指定工作树本地实装，未提交、推送或部署。

## 行为与约束

- [016](../../specs/016-published-plan-exercise-mutability/SPEC.md) 的历史判定由 `planExercisesWithLogs` 一处聚合。完成、失败、系统补齐、教练 RPE（含 0）、附件或聊天引用（忽略 UUID 大小写）任一项成立，仍冻结整个动作。批量保存一次检查所有相关动作，训练日完成和学员自加动作保留原有保护条件。
- 0031 允许空关联，0034 后删除受 `RESTRICT` 约束。通过检查后，改处方或删除父级时在同一事务内将目标动作残留行的 `plan_exercise_id` 置 NULL。原记录和重量保留。普通备注、排序、原值保存、挪天不脱开。
- **热身组例外**。0088 的 `set_logs_warmup_plan_check` 禁止热身组脱开。保留其写保护，按 068 继续对教练隐藏。只有学员热身组时，教练可能看到 `has_logs=false`，写入仍返回 409。
- [062](../../specs/062-e1rm-extended-rpe-table/SPEC.md) 硬拉最多 6 次，深蹲和卧推最多 10 次。统计曲线、追踪和详情均走 `calculateEligibleE1RM`。建议重量按相同次数、RPE 和动作位置匹配，无单独的 5 次限制。公式、表、窗口和阈值未改，实测重量 PR 仍按 031。

## 并发

教练先锁计划，按需锁训练日，再锁动作和关联的全部组记录，动作及记录各按 id 升序。先取计划锁让系统按组序补齐和撤销补齐与编辑串行，避免两边按不同顺序各持一条记录。加完记录锁后用新语句检查历史，再决定是否写入。

学员按既有顺序取学员范围锁（启用自动完成时）、计划和训练日锁，再对动作取 `FOR KEY SHARE`，复核事务前解析的动作身份和适用的 RIR 校验，再执行原有 upsert。同一计划两边不会持有组记录锁再争对方的父锁。学员先提交时教练看到历史并返回 409。教练先提交时旧行已脱开，重新打勾以当前动作写入新行。接口字段和取消写回行为未变。

## 本地证据

使用 Node v25.9.0、pnpm 9.15.9、仓内内存 HTTP 和 pg-mem 模拟。基线两文件 124 项通过。逐项先红后绿。

- `pnpm test tests/unit/e1rm.test.ts` 首次硬拉 100 kg × 6 得到 null，修正后得到 120，115 项通过。统计接口 150 kg × 6 @9 返回 184.96，7 次不进汇总。
- `pnpm test tests/plans/plan-exercise-mutability.test.ts` 先复现取消后仍锁、视频和大写聊天引用漏锁、缺记录锁、旧 170 仍覆盖 150、删除触发外键错误、两天重复聚合及换动作后写入旧动作 id。复审补测先报 3 项失败（缺计划锁和批量预校验重复聚合），修复后 30 项通过。覆盖旧行仅关联变化、重新勾选新建行、只改备注保留以及两种并发顺序。
- 最终相关测试 23 个文件共 711 项通过。以下命令在工作树根目录运行。

```sh
pnpm exec vitest run tests/plans/{plan-exercise-mutability,plan-day-shifts,plans,plans-batch,plan-extension,plan-dates-overlap,student-week-dates,imported-history,plan-intensity-api,load-types-api,day-completion-fill,warmup-days,tempo}.test.ts tests/{sets-log,sets-fetch,sets-rir,sets-student-added,sequence-progression-auto,plan-day-completions,exercise-stats,weight-suggestions}.test.ts tests/unit/{e1rm,exercise-stats-aggregates}.test.ts --maxWorkers=4 --minWorkers=1
pnpm typecheck && pnpm lint
pnpm format:check
pnpm build
```

按卡片限制未连数据库或远端，未跑全量测试，未加迁移或改写线上数据。`queryGate` 验证语句顺序和交错结果，pg-mem 不模拟 PostgreSQL 真实锁等待与死锁检测。

## 独立审查

本地 `review-loop` 以卡 A 和基线 `61e5b3f` 为准。两个只读审查各一轮初审、一轮定向复审。

- **Standards** 初审指出逐条写入和批量补齐可能反向取锁，允许空训练日的批量预校验还重复读取历史。逐条写入统一从计划锁开始，预校验复用已锁动作树，只另查组归属。复审通过。
- **Spec** 初审同样指出补齐锁序，还发现 018 可能让人把 e1RM 上限误解为实测重量 PR 的门槛。补齐上述锁序和测试，并在 018 标明 031 取代旧 PR 规则。复审通过。

## 核心改动节选

```diff
--- a/src/routes/plans/index.ts
+++ b/src/routes/plans/index.ts
@@
+async function detachCancelledLogs(trx: Transaction<Database>, exerciseIds: string[]) {
+  if (!exerciseIds.length) return;
+  await trx
+    .updateTable('set_logs')
+    .set({ plan_exercise_id: null })
+    .where('plan_exercise_id', 'in', exerciseIds)
+    .execute();
+}
@@
+        if (!isDeepStrictEqual({ ...existing, coach_note: saved.coach_note }, saved)) {
+          await detachCancelledLogs(trx, [existing.plan_exercise_id]);
+        }
--- a/src/domain/e1rm.ts
+++ b/src/domain/e1rm.ts
@@
-  maximumDeadliftReps: 5,
+  maximumDeadliftReps: 6,
```

## 返修 · 第 1 轮 · 教练动作历史

网页验收发现，学员取消全部组后，未完成训练日的 170 × 8 仍在历史面板上划线显示，还挤掉了第 5 次有效训练。

- `src/handlers/exercise-stats.ts` 在现有计划动作批量查询中按 `plan_day_id` 左联 `plan_day_completions`，不增加查询次数。未完成日只保留完成、失败、系统补齐或带视频的组。视频沿用 051 的判定，须为该学员的 `ready` 状态 `set_video`。已完成日仍返回未做组。
- `recent_sessions`、`recent_bricks`、`filtered_sessions` 和 `by_set_count` 共用过滤后的组，再分组和截取。保留原组号和完整处方。响应字段不变，`rep_prs` 和 `e1rm` 仍使用原始记录。
- `tests/exercise-stats.test.ts` 新增 6 个接口用例。先红 4 项，分别复现全取消仍出现、混合组多出第 0 组、同一日期误留未完成训练日的组、取消挤占近 5 次。另 2 项前后均通过，覆盖视频、失败、系统补齐，以及改处方脱开旧记录后视频才到达的情况。修复后 6 项全绿，3 个相关文件共 99 项通过。

```sh
pnpm exec vitest run tests/exercise-stats.test.ts -t 'cancelled sets in exercise history'
pnpm test tests/exercise-stats.test.ts tests/unit/exercise-stats-aggregates.test.ts tests/plans/plan-exercise-mutability.test.ts
pnpm typecheck && pnpm lint
pnpm format:check
```

`typecheck`、`lint`、`format:check` 和 `git diff --check` 均通过。**Standards** 只读审查通过，确认无逐条查询，统计输入和响应字段未改。**Spec** 只读审查通过，确认四处历史都先过滤再截取。仅做本地内存接口与单元验证，未连接数据库或远端，未跑全量或浏览器复验，未提交。
