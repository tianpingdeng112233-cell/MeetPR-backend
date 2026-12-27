# 101 · 学员自己的组记录带上「第几周第几练」· 两端 141

InProgress · 2026-12-27 · T2 / P1。David 当天同意。无迁移。

## 背景

编号（W4D3）现在由客户端从计划里算。学员只拿得到当前教练、`published` 状态的计划，所以解绑后、换教练前、计划停用后，练过的训练日没有编号。组记录仍连着 `plan_exercises` / `plan_days`，编号算得出来。

## 做什么

1. `GET /students/:id/sets?scope=all`，**学员查自己**时，每条多三个可空字段：`plan_week_number`、`plan_day_number`（整数）、`plan_session_id`（所属训练日的 id，2026-12-27 审查后加：换教练当天两边都是 W1D1 时，只靠编号会并成一次训练）。
   - 计划内的组：`plan_exercise_id → plan_days`；自加的组：`plan_day_id → plan_days`。都没有就是 `null`。
   - `plan_week_number` = `plan_days.week_number`。
   - `plan_day_number` = 该计划该周内的序号，从 1 起。**必须与客户端现在算出来的一致**：参与排序的行与学员看计划时返回的相同（学员看计划的接口去掉 `is_rest` 和 `is_placeholder`，两者都不占序号；2026-12-27 独立审查更正，原文误写成休息日占序号），排序 `day_of_week`、`sort_order`、`id`（UUID 按字节比较，不受数据库排序规则影响）。
   - 不看计划状态、不看绑定关系：只要这条组记录是学员本人的就给。
   - `plan_session_id` 只用来把同一训练日的组归在一起；学员拿它查不到计划（计划接口照旧校验绑定）。不返回计划 id、计划名、教练、其他训练日、备注、处方。
   - 一次查询解决，不逐条查。全历史（上万条）响应时间不能明显变慢：给出改前改后的查询计划或耗时。
2. `scope=plan`、教练查学员、`POST /sets/log` 的响应形状**不变**。
3. `PUT /me/intros/:key` 多允许 `student_history_picker`。原来的键不变，其他键仍是 400。`GET /me/intros` 不用改。

## 测试 seam

HTTP 接口（supertest），沿用 `tests/` 现有写法。

## 验收

- [ ] 当前计划、已解绑教练的计划、`paused` 计划三种，编号都对
- [ ] 一周里删过、占位、休息日、同一星期两练（`sort_order` 不同）时，编号与 iOS `StudentPlanSequence.dayNumbers`、安卓 `weekDayOrdinals` 的结果一致，用同一组样例
- [ ] 自加的组有编号；没有归属的自加组是 `null`
- [ ] 学员 A 拿不到学员 B 的；教练的响应里没有这两个字段；`scope=plan` 的响应逐字节不变
- [ ] 新的 intro 键能写、能读、重复写不报错；乱写的键 400
- [ ] `npm run lint`、`npm run typecheck`、全量测试通过

## Out of Scope

教练端、网页、计划接口、解绑后的计划可见性。

## 上线

代码可随时单独部署和回退。旧 App 不认识新字段，会忽略。
