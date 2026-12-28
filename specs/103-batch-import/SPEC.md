# 103 · 批量导入：没学员也能存、旧周期直接进历史

Ready · 2026-12-28 · T2 / P1。网页配套是 meetpr-plan-web `specs/067-batch-import/SPEC.md`，**先于网页上线**。有迁移，编号开工时现场核实（写本文时 0115、0117 已被其他分支占用，暂定 0118）；国内生产迁移等 David 放行。

开工前先读 `CONTEXT.md`、`specs/052-plan-import-ai/SPEC.md`、`specs/092-import-detailed-failures/SPEC.md`。

## 1. 数据

1. 新表 `plan_import_items`，一行是一份读完的计划：
   - `id`、`coach_id`、`client_key`（uuid，`(coach_id, client_key)` 唯一）
   - `student_label`：教练确认的名字，1–60 字
   - `trainee_id`、`plan_id`：可空。没指给学员时都空
   - `name`、`start_date`、`plan_weeks`（1–12）、`date_estimated`
   - `content_hash`：网页算好的内容指纹，用来认出重复的周期，后端只存不验
   - `content` JSONB：计划内容；`review` JSONB：导入存疑标记
   - `created_at`、`assigned_at`
2. 计划建好后把这一行的 `content`、`review` 清空，内容只留在计划里，不存两份。
3. `plans` 加 `imported_history boolean not null default false` 和 `date_estimated boolean not null default false`。
4. `plan_import_runs` 加 `mode text not null default 'single'`（`single` / `batch`）和 `week_call_limit integer not null default 8`；`trainee_id` 改为可空，`single` 必须有值（CHECK）。
5. 外键：教练删除时级联；**学员注销必须仍能成功**（见 `docs/journal/2026-12-17-student-account-delete-fk.md`），他名下的条目一起删。删计划时条目一起删。
6. 沿用 052：不存文件名、不存原始表格内容；日志不出现名字、计划内容。

## 2. 识别接口

`POST /coach/plan-imports` 多一个可选的 `mode: 'batch'`：

1. 可以不带 `trainee_id`。带了仍在识别时验绑定关系，批量记录始终存 NULL。读周按教练鉴权，学员解绑或注销不影响批量记录、读周和额度。
2. 次数按教练算：每个自然日（上海）60 张表，超了回 429 `IMPORT_DAILY_LIMIT`。不占、也不看单个学员的次数；`single` 的次数不把 `batch` 算进去。
3. `/:import_id/weeks` 按 block 分别计次。每个 block 每 12 周拆一份，末份可不足 12 周，每份需要 `ceil(周数 / 4)` 次。把所有 block 的各份次数相加，额度为 `max(8, 总次数 × 2)`。9 个各 1 周的 block 共 18 次，1 个 26 周的 block 拆成 12、12、2 周，共 14 次。
4. 有效期从当天放宽到 7 天。
5. 到期教练照旧拦截。

`GET /coach/plan-imports/status`：不带 `trainee_id` 时返回批量的 `enabled`、`daily_limit`、`remaining_today`。

不带 `mode` 的请求，行为与响应逐字节不变。

## 3. 存计划

`POST /coach/plan-imports/items`

1. 请求：`client_key`、`student_label`、`trainee_id`（可空）、`name`、`start_date`、`plan_weeks`、`date_estimated`、`content_hash`、`content`、`review`。
2. `content` 的训练日形状与 `POST /plans/:id/days/batch` 的 `upsert_days` 相同，**复用同一个 schema 和同一段写入代码**，不另写一套。导入不接受 `warmup_overrides`，包括显式 null。动作必须对该教练可见。保存前校验整数字段的数据库范围。休息日开关与处方保留规则沿用原接口。
3. 没有 `trainee_id`：只存条目。
4. 有 `trainee_id`：验绑定，在一个事务里建计划并写入全部内容，规则见 §4。要么全有，要么全无。
5. 同一个 `client_key` 再来：返回已有的那一条，不重复建。`content_hash` 相同**不拦**：要不要导重复的由教练在网页上决定。
   一个学员（或一个名字）下不限条数，日期可以重叠。
6. 每位教练最多 500 条没指给学员的，超了 409 `IMPORT_ITEM_LIMIT`。
7. 权限与新建计划相同（`requirePlan`）。

`GET /coach/plan-imports/items`：返回全部没指给学员的，加最近 30 天已指的，带 `content_hash`，不带 `content`。
`GET /coach/plan-imports/items/:id`：带 `content`，已建成计划的返回 `plan_id`。
`DELETE /coach/plan-imports/items/:id`：没指的直接删；已指的连计划一起删，只允许草稿和历史周期，已发布回 409。并发归属后按新状态复核，两种删除入口对旧客户端执行相同的参照组和待推送草稿保护。

`POST /coach/plan-imports/assign`：`{ student_label, trainee_id }`

1. 验绑定。把这个教练、这个名字下所有没指的条目在一个事务里建成计划，返回建好的计划列表。保存、归属和删除条目都在事务开始时对教练自己的 `users` 行加 `FOR NO KEY UPDATE` 锁，取得锁后用新语句读取条目。归属时只选仍未归属的同名条目，汇总整组动作 ID 并按 ID 一次加锁。各写路径按教练、动作、学员、计划或条目的顺序取得所需的锁，建计划前复核绑定和条目归属。
2. 重复调用不重复建。两个请求同时来，只有一个生效。
3. 名字按去掉首尾空格后的原文比，不做模糊匹配。
4. 几个不同的名字可以先后指给同一位学员，互不影响。

其他教练的条目一律 404。

## 4. 建成草稿还是历史

1. 结束日 = `start_date + plan_weeks × 7 − 1`。早于学员时区的今天 → 历史周期，否则 → 草稿。`assign` 时重新判断，不用当初存的时候的结论。
2. **历史周期**：`status = 'completed'`、`imported_history = true`、`published_at` 为空。不写任何组记录和训练日完成记录，不发推送，不产生学员事件，不参与撞期检查。
3. **草稿**：与现在导入的草稿一样。`review` 有内容时，同一事务写进 `plan_pending_revisions`。直接带学员保存和 `assign` 都必须让快照 `saved_at` 比该计划最终的 `updated_at` 至少晚 1 毫秒，按毫秒精度序列化后仍严格晚于计划。网页据此保留存疑标记和发布前提醒。
4. 状态流转表不变：不能通过 `PATCH /plans/:id` 把草稿直接改成 `completed`。

## 5. 历史周期不能影响别处

逐个检查读 `plans` 的地方（现有 31 处 `selectFrom('plans')`）。原则：只有教练的计划列表、计划详情、「上一周期」能看到，其余一律当它不存在。已知要改的：

| 位置 | 不改会怎样 |
| --- | --- |
| `handlers/bind-requests.ts` 首份计划 | 有 `published_at` 为空的非草稿计划就整段返回 `null`，新学员绑定后的引导会坏 |
| `handlers/exercise-stats.ts` `recentPlanDates` | 旧计划的训练日被当成排过的日子，影响追踪页 |
| `handlers/admin.ts` 最近计划 | 后台列表被导入刷屏 |
| `DELETE /exercises/:id` 的 `plan_count` | 漏计本教练未归属条目的动作引用（只按训练日的 exercise_id 匹配）会误删动作，导致整组归属失败。每条只计一次，删除或归属后按原规则计数 |

学员端任何接口都不返回历史周期。`DELETE /plans/:id` 放开 `imported_history = true` 的，仍要求没有组记录。

计划列表和详情给教练多两个字段：`imported_history`、`date_estimated`。学员的响应不变。

## 6. 取代的旧口径

- 052「每个学员每天 3 次」：批量改为按教练计次。
- 052「导入必须先绑定学员」：批量放开。
- 052「导入 = 新建草稿」：批量里已结束的直接是历史。

## 7. 测试 seam

HTTP 接口（supertest）+ 假识别模型，沿用 `tests/` 现有写法；迁移用真 PostgreSQL 跑一次。

## 8. 验收

- [ ] 没学员的教练：识别、存条目、列出、看内容、删除都通
- [ ] 有学员：已结束的成为历史、没结束的成为草稿；内容与逐天写入的结果一致
- [ ] 昨天结束、今天结束、学员时区与上海差一天，三种都判对
- [ ] 存的时候没结束、指给学员时已结束：建成历史
- [ ] 同一个 `client_key` 并发两次、`assign` 并发两次：都只有一份
- [ ] 同一位学员一天导 10 张表不被次数拦住；两份日期重叠的草稿能并存，发布第二份仍报撞期
- [ ] 两个名字先后指给同一位学员，计划都在
- [ ] 中途失败（动作不可见、内容不合法）：一行都没留下
- [ ] 教练 A 看不到、指不了、删不了 B 的；指给没绑定的学员 403
- [ ] 学员有 20 份历史周期时：学员所有接口的响应与没有时逐字节一致；绑定引导、完成率、连续训练、e1RM、追踪页不变
- [ ] 历史周期不能改内容、不能发布，能删；已发布的计划仍不能删
- [ ] 学员注销成功，名下计划和归属条目级联清理。教练仍持有计划时沿用 `plans.coach_id RESTRICT`，教练自助注销仍受限。允许删除教练账号时其剩余条目级联清理，不留孤儿
- [ ] 不带 `mode` 的旧请求：次数、有效期、响应不变
- [ ] 日志里没有名字、动作名、单元格内容
- [ ] 迁移在有数据的库上跑通：存量计划 `imported_history` 全是 `false`，存量识别记录全是 `single`
- [ ] `npm run lint`、`npm run typecheck`、全量测试通过

## 9. 上线与回退

按 0118 文件中的独立事务完成迁移和约束验证，再上线后端，最后上线网页。旧网页不发新字段，不受影响。

回退先退网页，保留库表和数据。**只要有历史周期、批量识别记录或未归属条目中的任一类，就不能只退后端。** 即使从未识别过，教练也可以直接保存未归属条目。旧后端会漏掉这些条目的动作删除保护，也不认识历史标记和批量额度。继续运行兼容版本，先核对数据和备份，处理方案经 David 批准后再动。

## 10. Out of Scope

存原始表格、后端自己跑识别队列、去重、撤回已指给学员的计划、海外版、教练端 App。
