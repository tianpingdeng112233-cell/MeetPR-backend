# 100 · 自己练：训练模式、整次训练、训练日与 PR（跨端契约正典）· 学员端 140

Ready · 2026-12-27 · T2 / P1。David 当天逐题拍板并定稿 v40。本仓是数据契约正典；界面与交互见 iOS、安卓仓 `specs/140-self-train`。

先读 `CONTEXT.md`、`CLAUDE.md`。本文没提到的行为一律保持现状。

## 背景

MeetPR 原来只有「教练给学员排计划」。没有教练的人注册后没有事可做。这次在同一个 App 里加「自己练」：自己选动作、按组记录、看历史和进步。绑着教练的人也能切过去，绑定不动，自己练的内容教练看不到。

## 1. 对代码核实的结论（2026-12-27，staging `d7f7439`）

| 原以为的缺口 | 核实结果 | 处理 |
|---|---|---|
| 没有计划的组删不掉 | 属实。`handlers/sets-delete.ts` 只认挂着 `plan_day_id` 的自加组和额外组 | 自己练不写 `set_logs`，整次训练提交，删组就是下一版里没有这组 |
| 没有计划的日子没有「完成」 | 属实。完成接口只认计划日 | 完成是整次训练上的 `finished_at` |
| 同一天练两次分不开 | 属实。`set_logs_adhoc_unique_idx` 按学员、动作、日期、组号唯一，第二次会覆盖第一次 | 每次训练有自己的 id |
| 无计划的组教练看不到 | **不成立**。教练网页确实查不到，但 `recordSetLogActivity` → `detectSetLogPr` 会退回到绑定教练，推 `pr_congrats`，并写 `student_events`、`training_sessions` | 用独立的表，从结构上隔开 |
| 动作接口会露出别的教练自建的动作 | 不会。学员只看到系统动作，加上自己已发布计划里出现的教练自建动作 | 接口不改。选动作时客户端只留 `created_by_coach_id` 为空的 |
| 反馈类型有库表约束、后台有显示 | 都没有。`contact_requests.category` 是无约束 TEXT；管理后台不列意见反馈，只发通知邮件 | 只改校验和邮件标题 |

## 2. 为什么不复用 `set_logs` 的随手记

`set_logs` 有十几处读取方：教练信号、PR 推送、连续训练、总览提醒、自动完成、参照组建议。复用就要每一处都排除一次，漏一处就把学员的私人训练推给教练。独立的表默认谁也读不到，教练接口不需要改一行。已经存在的无计划 `set_logs`（spec 010）不搬、不改，作为普通历史读出来。

## 3. 数据（迁移 `0117-self-train.sql`）

编号核实：0114、0116 已应用，0115 被 PR 658 占用。只加表，**不改任何现有表**。附回滚段。`src/db/types.ts` 补类型。

`self_train_profiles`：`user_id` 主键 → users 级联删；`training_mode TEXT NULL`，限 `coached` / `self`；`defaults_seeded_at TIMESTAMPTZ NULL`；`sync_seq BIGINT NOT NULL DEFAULT 0`；`updated_at`。

`self_workouts`：`id UUID` 主键（客户端生成）；`user_id` → users 级联删；`revision INT ≥ 1`；`workout_date DATE`；`name TEXT NULL`；`started_at`；`finished_at NULL`；`ended_at NULL`；`paused_seconds INT ≥ 0`；`backfilled BOOLEAN`；`reflection JSONB NULL`；`sync_seq BIGINT`；`created_at`、`updated_at`、`deleted_at NULL`。索引 `(user_id, sync_seq)` 唯一。CHECK：`finished_at` 与 `ended_at` 同时为空或同时非空。

`self_workout_exercises`：`id` 主键；`workout_id` → self_workouts 级联删；`position`；`exercise_id UUID`，**不加外键**；`note TEXT NULL`。教练删除自己的动作不能因为学员的私人记录失败（原来返回 204，加了外键会变成 500，也等于告诉教练有人用过）。`(workout_id, position)` 唯一。

`self_train_exercises`：`(user_id, exercise_id)` 主键；`user_id` → users 级联删；`exercise_id UUID` 不加外键；`snapshot JSONB`；`updated_at`。本人在自己练里提交过的教练自建动作，每次提交时更新快照（形状同 `GET /exercises` 的一项），只增不删；系统动作不记。取消勾选、删除训练、教练删动作之后，仍凭它再用、再显示名字。

`self_workout_sets`：`id` 主键；`workout_exercise_id` → self_workout_exercises 级联删；`position`；`is_warmup`；`weight_kg NUMERIC(6,2) NULL`；`reps INT`；`rpe NUMERIC(3,1) NULL`；`failed`；`completed_at`。`(workout_exercise_id, position)` 唯一。

`self_train_days`：`id UUID` 主键（客户端生成）；`user_id` 级联删；`name`；`exercise_ids UUID[]`（按顺序）；`position INT`；`created_at`、`updated_at`。

`self_pr_entries`：`id UUID` 主键（客户端生成）；`user_id` 级联删；`lift`，限 `squat` / `bench` / `deadlift`；`entry_date DATE`；`weight_kg NUMERIC(6,2)`，0–999，0 表示清空；`recorded_at`；`updated_at`。索引 `(user_id, lift, recorded_at)`。

### 存量用户

迁移里给现有的每个学员（`coached_student`、`self_train_student`）写一行 `training_mode = 'coached'`，`ON CONFLICT DO NOTHING`。这样老学员升级后仍是跟教练，不弹选择。迁移之后新注册的学员没有这一行，视为未选。回填只写新表，可重复执行。

## 4. 接口

除 4.5 外都挂在 `/self-train`，角色门 `requireRole('coached_student', 'self_train_student')`，只碰本人的数据，别人的 id 一律 404。请求体严格校验，不接受多余的键。

### 4.1 训练模式

`GET /self-train/state` →

```json
{ "training_mode": "coached", "needs_choice": false,
  "days": [], "pr_entries": [], "exercises": [] }
```

- `training_mode` 是生效值：没选过时按 `coached` 返回。
- `needs_choice`：没选过，并且没有待处理或已接受的绑定申请，并且没有已发布计划。只有它为真时客户端才问「有教练带你吗？」。
- `exercises`：本人记录（两张组表）里用过、但 `GET /exercises` 不会返回给本人的动作，形状同 `GET /exercises` 的一项；动作已被教练删掉的用快照，同一动作只出现一次。历史里因此不会出现没有名字的动作。整个响应取自同一时刻，不能一半是切换前、一半是切换后。

`PUT /self-train/mode` `{ "training_mode": "self" }` → 200，返回同 `state`。

- 不改 `users.role`，不动绑定、计划、推送。两个值可随时来回切。
- 第一次切到 `self` 时，若本人没有训练日、没有任何打过勾的记录（`set_logs` 与自己练都算），写入两个默认训练日：「深蹲卧推日」（竞技深蹲、竞技卧推）和「硬拉日」（传统硬拉），并记 `defaults_seeded_at`。同一事务内完成，锁住本人 profile 行，只做一次。名字按请求的界面语言写：简体如上，繁体「深蹲臥推日」「硬拉日」，英文「Squat & Bench Day」「Deadlift Day」。用户删掉后不再补。动作按系统动作的名字查，查不到就不建那一天，记 warn 日志。

### 4.2 整次训练

`PUT /self-train/workouts/:id`，整份替换，幂等：

```json
{ "revision": 7, "workout_date": "2026-12-27", "name": "大重量蹲日",
  "started_at": "…", "finished_at": null, "ended_at": null,
  "paused_seconds": 0, "backfilled": false, "reflection": null,
  "exercises": [ { "exercise_id": "…", "note": null, "sets": [
    { "is_warmup": false, "weight_kg": 140, "reps": 5, "rpe": 8, "failed": false, "completed_at": "…" } ] } ] }
```

- 只存打过勾的组（含失败）。客户端每次打勾、取消、改数、删组后提交最新整份；没打勾的组和没有组的动作不提交。
- `exercises` 可以是空的，只要 `finished_at` 为空。`finished_at` 非空时至少要有一组，否则 422 `SELF_WORKOUT_EMPTY`。
- 上限：30 个动作，每个动作 50 组；`name` 去空白后 1–24 个字符（中文界面由客户端限 12 字，英文名更长）；`note` ≤200；`reflection` 是 `{goal, achieved, improve}`，每项 ≤200 或 null；`reps` 0–999；`weight_kg` 0–999.99 或 null；`rpe` 6–10 步长 0.5 或 null。`failed` 为真当且仅当 `reps` 为 0。`workout_date` 不得晚于全球最早时区（UTC+14）的今天：手机时区可能和账号里存的不一致，不能因此拒掉当天的训练；「将来的不能记」由客户端把关。
- `exercise_id` 必须是系统动作、已发布计划里的动作，或本人练过的动作（「再练一次」会带出教练自建的动作）。练过指：`set_logs` 里打过勾或失败、且不是系统补齐的组，或 `self_train_exercises` 里有的（因此取消最后一组再勾上、删除后撤销都能成功）。动作后来被教练删掉也算。否则 400 `SELF_EXERCISE_NOT_FOUND`。同一次训练里同一动作只能出现一次。
- 版本：新建接受任何 ≥1 的 `revision`。已存在时，`revision` 大于库里的才写入。等于且内容相同，返回 200 和现有内容（重发）。其余 409 `SELF_WORKOUT_STALE`，带服务端当前整份。
- 删除过的 id 用更大的 `revision` 再 PUT 会恢复，用于「撤销」。
- 成功返回整份，外加 `sync_seq`。

`DELETE /self-train/workouts/:id?revision=N` → 204。软删，清掉名字、反思、备注和组，只留墓碑。没删过的，`revision` 不大于库里的 → 409。已删过的一律 204，墓碑版本取两者较大的。不存在的 id 也建一个墓碑：删除先到、旧的保存后到时，结果仍是已删除。

`GET /self-train/workouts?after=0&limit=200` → `{ "workouts": [], "next": 123, "has_more": false }`

- 按 `sync_seq` 升序，`limit` 1–500。墓碑只有 `{ id, deleted: true, revision, sync_seq }`。
- 每次写入都先对本人 `users` 行取 `FOR KEY SHARE`，再锁本人 `self_train_profiles` 行（与注销账号同一个先后，不会互相等死），并把 `sync_seq` 加一，所以同一用户的写入排队，按游标拉取不会漏。

### 4.3 训练日

`PUT /self-train/days/:id` `{ name, position, exercise_ids }`：整份替换，幂等。`name` 1–24 个字符；`exercise_ids` 1–30 个、不重复，可见范围同 4.2。每人最多 50 个，超过 409 `SELF_DAY_LIMIT`。
`DELETE /self-train/days/:id` → 204，幂等。撤销就是用原 id 再 PUT。练过的记录不受影响。

### 4.4 PR 的手动修改

`PUT /self-train/pr-entries/:id` `{ lift, entry_date, weight_kg, recorded_at }` → 200。幂等，同 id 覆盖。

服务端只存手动改的那几笔。自动更新的 PR 由客户端从记录里算，见学员端 spec 第 6 节；两端共用同一份测试向量。这里和教练设的训练 1RM（`student_onboarding_profiles`）互不读写。

### 4.5 意见反馈加「动作库」

`POST /student/feedback`（App 现用的地址）的 `category` 多接受 `catalog`，邮件标题写「动作库」。其余限制不变：500 字、3 张图、每人每小时 5 次。

## 5. 教练侧零变化

自己练不写 `set_logs`、`training_sessions`、`student_events`、`student_signals`、`push_outbox`，不发推送。教练的任何接口、网页、提醒都读不到这些表。注销账号随 users 级联删除。

## 6. 测试 seam

最高层的 HTTP 接口（supertest），沿用 `tests/` 现有写法；`sync_seq` 并发和迁移用真实 PostgreSQL 的那套（参照 `injury-consent-postgres.test.ts`）。契约样例放 `specs/100-self-train/contract-samples.json`，测试直接读它，两端的解码测试也用同一份。

## 7. 验收清单

- [ ] 迁移在有存量学员的库上执行：现有学员全部 `coached`，教练和管理员没有行；重复执行不报错、不改数据
- [ ] 老学员 `needs_choice` 为假；新注册且没绑定的为真；新注册但已提交绑定申请的为假
- [ ] 模式来回切 3 次：绑定、计划、`set_logs`、自己练的训练一条不少
- [ ] 空白用户切到自己练得到两个默认训练日；删掉再切不会重新出现；有历史的老学员不建
- [ ] 同一天两次训练、同一动作，两次都在，互不覆盖
- [ ] 同一请求重发、乱序到达：结果是版本最大的那份；旧版本得到 409 和当前内容
- [ ] 删除、撤销、墓碑同步都正确
- [ ] 两个并发写入后按游标拉取，一条不漏
- [ ] 绑着教练的人自己练破 PR：教练的 signals、overview、sets、events 与推送出箱都没有新增
- [ ] 别人的 id 读写都是 404；教练、管理员角色 403
- [ ] 教练自建的动作：练过的可以提交，没练过的 400
- [ ] `catalog` 反馈能提交，邮件标题正确；原来三类不变
- [ ] 注销账号后七张表没有残留；注销与新增训练同时发生不会互相等死
- [ ] 教练自建动作：取消最后一组并同步后再勾上，照常保存
- [ ] 教练删除自建动作：学员私人记录里用过也照常 204，学员历史里仍有名字
- [ ] 删除先到、旧保存后到：训练不会复活
- [ ] 现有全量测试零新增失败

## 8. Out of Scope

计划库、AI 计划、自建动作、动作详情页、破 PR 庆祝界面、分享、收费；自己练的视频上传；教练查看自己练的内容；管理后台统计；跟教练那一侧的加动作与历史改版（另起 spec）；把旧的无计划 `set_logs` 搬过来；两台手机同时编辑同一次训练的合并（后写的那份为准，旧的得到 409）。

## 9. 上线与回退

先迁移，后代码，最后发 App。对线上旧 App 和网页零影响：只加表和新接口。代码可以单独回退；表留着不删。迁移由 David 放行后在 DMS 执行。
