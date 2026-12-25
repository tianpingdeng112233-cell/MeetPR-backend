# 096 · 静默完成不再补齐没勾的组（两端 135）

Ready · 2026-12-25 · T2 / P1。界面与共识见 iOS / Android 仓 `specs/135-finish-later/SPEC.md`。本仓只改静默完成，不加迁移。

## 现状（已核实，`178640a`）

- `POST /plans/days/:dayId/complete` 不带 `fill`、`fill_remaining` 时只写完成记录、不补组。两端的「以后补」直接用它，**不需要新接口**。
- `src/handlers/automatic-day-completion.ts` 的 `completeEarlierDays`：学员在后面的训练日记下第一组时，把前面记过组、没完成的训练日写成 `source='silent'`，再用 `fillDaySets(source: 'silent')` 按处方补齐。
- 写组不拒绝已完成的训练日；请求带 `logged_date` 时 upsert 会更新日期。

## 改动

1. 新开关 `SILENT_COMPLETION_LEAVES_OPEN`（默认 `false`）。打开后，静默完成**只写完成记录，不调用 `fillDaySets`**。关闭时与现在完全一致。
2. 只在 `DAY_COMPLETION_V2_ENABLED` 打开时有意义；单独打开没有任何效果。
3. 学员点「全部完成」（`fill_remaining: true`）的补齐不受影响。
4. 已完成的训练日再写入一组：不新增或修改完成记录，不重发完成推送，不把更早的训练日静默完成（这天已经有组，现有 `first` 判断保证），不改变 `currentPlanId`。已有行为，用测试钉住。
5. 撤销规则不变：只删 `filled_by IS NOT NULL` 的组。

## 为什么要开关

旧客户端（iOS ≤ 1.0(54)、安卓 ≤ CN30）过了凌晨 4 点整天只读。先打开的话，没升级的学员会看到留空的组却补不了。所以先部署、开关关着，等带 135 的两端包发出后由 David 放行打开。

## 数据

- 无迁移、无回填。已经补齐的组（`filled_by` 不为空）不动。
- 回退：关掉开关即可。开着期间留空的组保持留空，不追补。

## 教练端读数

- 网页日头标签只看组数，留空时自然显示「部分完成 x/y」，补完变「全部完成」。
- 总览提醒在 `DAY_COMPLETION_V2_ENABLED` 打开时只发失败组，留空不产生提醒。用测试钉住。
- 名单与总览里按完成记录算的「练了几节」不变：留空的一天仍算练了一节。

## 验收清单

- [ ] 开关关：现有 `tests/sets/day-completion.test.ts` 全部不改就通过。
- [ ] 开关开：前面记过组的天写 `silent` 完成，`completed_at` 与 `actual_completion_date` 同现在；没勾的组在 `set_logs` 里没有记录。
- [ ] 开关开：跨计划、一组没记的天不动、第二组起不再触发，与现在一致。
- [ ] 开关开时 `fill_remaining: true` 仍补齐。
- [ ] 不带补齐参数完成后，隔天写入留空的组：成功，`logged_date` 是写入那天，完成记录一行不变，没有新推送，正在练的计划不变。
- [ ] 原来有 `completed=false` 的行，隔天带新 `logged_date` 打勾后，日期更新。
- [ ] 总览提醒不出现留空的组。

## 测试 seam

HTTP 层，扩 `tests/sets/day-completion.test.ts` 与 `tests/plans/day-completion-fill.test.ts`，复用现有夹具；开关参数化。

## Out of Scope

新接口、新字段、迁移、回填、教练网页界面、Global 上线、补组的提醒或统计。
