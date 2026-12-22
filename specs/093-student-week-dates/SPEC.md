# 093 · 学员调整本周训练日期 · 后端 093 / 网页 061 / iOS 131 / Android 131

Ready · 2026-12-22 · T3 / P1。David 在 /grill 两轮后确认共识，同日在可交互稿上「定稿」。本文是数据契约与规则的正典，网页与两端的 spec 只写各自界面。不进 12/23 上架的包；学员端随 iOS 1.0(52) / 安卓 CN28 候选，切包等 David 说。

学员看到计划后自己有事，可以在训练页周条上把没练的训练日拖到同一周的另一天。它只改推荐日期，不改计划内容，也不改「下一次练哪天」（推进制游标照旧）。

## 取代清单

- **spec 045 Q2「学员端不做任何写入口」**：由本文取代，仅限「本周内挑日子」。整体后移仍只归教练。
- 三仓 `CONTEXT.md`「推荐日期」词条：加上学员调整这一层。
- 不取代：spec 035 推进制、「落后不重算」、教练后移的入口与语义。老学员接口 `POST/DELETE /plans/:id/shift`（整体 +1 天）一字不动，本功能不用它。

## 1. 规则

1. 只限同一计划周。已完成（有完成记录）的训练日不能动；没完成的都能动，日期已过的也行。别的周的训练日挪不进来。
2. **D 序不变**：把没完成的训练日按日期先后重新依次落位。D2 越过 D3 拖到周六，结果是 D2 周五、D3 周六。约束只在没完成的训练日之间，不和已完成的比。
3. **教练日期**：不算学员调整时的有效日期（位置投影叠加教练后移）。
4. **这一周的日子**：从该周训练日最早的教练日期起，到最晚的教练日期，不足 7 天补满 7 天。这也是周条现在画出来的那几格。
5. 可选的日子 = 第 4 条的日子，去掉：上一周最晚有效日期及以前、下一周最早有效日期及以后、会让本计划新撞上学员另一份已发布计划的日子（沿用 `assertPlanDates` 的判断）。本周训练日当前占着的日子保留在列表里。
6. 教练优先（2026-12-22 David：「教练调整完重新按教练的来」）：
   - 教练改动作内容，学员的调整保留（训练日 id 不变就保留）。
   - 教练只要动了这份计划的日期（后移、撤销后移、改开始日或起始星期、改某天的位置），这份计划里没完成的训练日上的学员调整全部清掉，再从教练日期算。例：教练原排周三，学员调到周四，教练后移 1 天，结果是周四（周三 + 1），不是周五。
   - 后移的起始日也按教练日期比较，不按学员看到的日期。
   - 已完成的训练日保留当时的日期；改开始日或起始星期时例外，全部清掉。
   - 教练撤销后移：只找教练自己的（及旧学员接口留下的）后移批次。没有这种批次时照旧回 `NO_ACTIVE_SHIFT`，此时学员的调整不动。
   - 教练的操作被拒（没有可移的训练日、撞日等）时，学员的调整不动。
   - 清掉之后不再恢复：教练后移再撤销，回到的是教练原来的日期。
7. 复制计划、复制到下一周、下一份计划，都按教练排的位置走，不带学员的调整。
8. 其余读取有效日期的地方（教练名单与总览预警、连续训练、活动结算、周条、历史日历）自动按学员调整后的日期算，不另写规则。

## 2. 数据

迁移号现场核实（写本文时主干最大 0110，0111 已被 spec 091 占用，预计 0112）。纯新增，不回填，附回滚段。

1. `plan_shift_batches` 加 `kind TEXT NOT NULL DEFAULT 'shift' CHECK (kind IN ('shift','student_week'))`。
2. 学员调整写成一个 `kind='student_week'`、`actor_role='coached_student'` 的批次，加若干 `plan_day_shifts` 行（只写与教练日期不同的那些天）。`offset_days` 保持非空、固定写 1：对这种批次没有意义，只为回退到旧镜像时旧代码和旧 App 仍能解码。`anchor_date` 写最早的新日期。
3. 再次调整时，先删掉这些天已有的学员行，再写新的；某天回到教练日期就不写行。没有行的空批次一并删掉。教练动日期时按第 1 节第 6 条删学员行。
4. 新表 `user_intro_views (user_id UUID REFERENCES users(id) ON DELETE CASCADE, intro_key TEXT, seen_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (user_id, intro_key))`。

## 3. 接口

开关 `STUDENT_WEEK_DATES_ENABLED`，默认 false。关着时：不返回 `week_date_options`，写接口回 409 `STUDENT_WEEK_DATES_DISABLED`；已经写入的调整照常生效、照常返回 `coach_date`。

1. **计划详情**（学员与教练都有）：每个训练日加 `coach_date: string | null`。学员调过且仍生效时是教练日期，否则 null。`shifted_to_date` 照旧是最终有效的日期（与位置投影不同时）。
2. **学员的计划详情**再加 `week_date_options: [{ week_number, dates: string[] }]`，按第 1 节第 5 条算。仅限已发布、有教练、非示例的计划；至少有一个没完成训练日的周才列出。客户端以「有没有这个字段」决定能不能拖，不自己推算。
3. `total_shift_days`、`latest_shift`、`latest_shift_created_at` 不计学员调整，所以教练网页的后移提示不受影响。
4. **`PUT /plans/:id/weeks/:week_number/dates`**，仅 `coached_student`：

   ```json
   { "days": [{ "day_id": "uuid", "from_date": "2026-12-23", "to_date": "2026-12-24" }] }
   ```

   只发有变化的天，至少一条，`day_id` 不重复。`from_date` 是学员拖之前看到的日期。
   - 全部已经等于 `to_date`：回 200，不写库（超时重试安全）。
   - 成功：200 `{ week_number, days: [{ day_id, date, coach_date }], week_date_options }`，`days` 是该周全部训练日。
   - 403 `NOT_PLAN_STUDENT`；409 `PLAN_NOT_ACTIVE`；409 `DAY_COMPLETED`；409 `WEEK_DATES_CHANGED`（`from_date` 与当前不符，即教练刚改过）；409 `DATE_NOT_ALLOWED`（不在可选日子、与本周其他训练日撞日、或破坏第 1 节第 2 条的顺序）；409 `PLAN_DATES_OVERLAP`（沿用现有）；400 校验错误。
   - 事务与加锁沿用 `lockPlanCalendarChange` / `lockPlanShiftContext`。
   - 不发「计划后移」类推送。告诉教练靠学员端随后发的一条普通文字消息，服务端不代发。
   - 打一条日志 `student_week_dates_adjusted`（计划、学员、周序、天数，不含动作内容）。
5. **`GET /me/intros`** → `{ seen: string[] }`；**`PUT /me/intros/:key`** → 204，重复调用无副作用。`key` 只收白名单，目前仅 `student_week_dates`，其余 400。

## 4. 存量数据与老版本

- 迁移不动任何存量日期；升级后所有计划、周条、预警与升级前一致。
- 线上 iOS 1.0(51) / 安卓 CN27 不认识新字段，忽略即可；学员在新版本调过后用旧版本打开，日期照常显示。
- 上线顺序：迁移 → 后端（开关关）→ 网页 → 打开开关 → 学员端发包。

## 验收清单

- [ ] D1 完成、D2 周三、D3 周五：D2 → 周四成功，`coach_date` 为周三；D2 → 周六得到 D2 周五、D3 周六（客户端按规则算好两天一起发）；违反顺序的请求回 `DATE_NOT_ALLOWED`。
- [ ] 拖回教练日期后 `coach_date` 为 null，库里没有残留行和空批次。
- [ ] 日期已过的没练的天能调；已完成的天回 `DAY_COMPLETED`；日期撞上本周已完成的天回 `DATE_NOT_ALLOWED`。
- [ ] 末周往后拖会撞下一份已发布计划的日子，不出现在 `week_date_options` 里。
- [ ] 教练已后移过的计划，学员再调、教练再后移、教练撤销，每一步的日期与 `coach_date` 都符合第 1 节第 6 条：教练后移后按教练原排 + N 天，学员调整清空；没有教练后移批次时撤销回 `NO_ACTIVE_SHIFT` 且学员调整还在；被拒的后移不清学员调整。
- [ ] 教练改动作内容后学员日期不变；教练改开始日、改某天位置后学员调整清空。
- [ ] `total_shift_days` / `latest_shift` 在学员调整前后不变。
- [ ] 同一请求发两次结果一致；教练先改过时回 `WEEK_DATES_CHANGED`。
- [ ] 教练名单、总览预警、连续训练、活动结算按学员日期算。
- [ ] 开关关着时字段不出现、写接口被拒、已有调整仍生效。
- [ ] `/me/intros` 换设备可读到；删除账号时随之删除。
- [ ] 迁移在干净库和含存量后移批次的库上都能应用，存量批次 `kind='shift'`。

## 测试 seam

1. `tests/plans/plan-day-shifts.test.ts`、`plan-dates-overlap.test.ts` 旁：写接口、规则、与教练后移的叠加（HTTP 层，主力）。
2. `src/domain/plan-calendar.ts`：教练日期、一周的日子、可选日子的纯函数。
3. `tests/migrations/`：新迁移。
4. `tests/coach-overview-alerts.test.ts`、`training-streak-api.test.ts`：各加一条学员调整用例。

先红后绿，不新开测试层。

## Out of Scope

- 每周都这样、跨周挪、把上周没练的挪进来。
- 学员改计划内容、调整 D 序、整体顺延。
- 训练提醒联动；聊天里的系统消息类型；服务端代发消息。
- 教练在网页上替学员拖日期（教练有自己的挪天与后移）。
- Global 环境部署。
