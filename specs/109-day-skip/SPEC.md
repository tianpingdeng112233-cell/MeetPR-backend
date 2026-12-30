# 109 跳过训练日（后端契约，四端正典）

状态：2026-12-30 David 定稿。网页 `meetpr-plan-web/specs/070-day-skip`，两端 `specs/147-day-skip`。

## 背景与已拍板

学员有一天一组没记、后面的天已经练完时，App 每次打开仍停在那一天，学员自己解不开。

1. 只有学员自己点「跳过这天」才能跳过，点了要教练确认。**不做自动跳过。**
2. 能申请：今天及以前没练的天，加上现在打开停着的那天。
3. 申请必须写原因。
4. 已跳过的天不算应练，不进完成率。
5. 教练从提醒或聊天点「查看这天」，跳到那天的计划，再决定同意或不同意。
6. 教练不处理就一直等，不自动通过。
7. 「这次更新」弹窗学员 App 和教练网页都放。

## 状态

每个训练日最多一条申请：`pending` → `approved` 或 `declined`。撤回、恢复都是删掉这条。`declined` 之后可以再申请，新申请换新 `id`。

## 数据

迁移 **0122**（0120 被 spec 107、0121 被 spec 108 占用；开工再核一次，不重排别人的号）：新表 `plan_day_skips`。

| 列 | 说明 |
|---|---|
| `id` uuid 主键 | 客户端判断「是不是同一次申请」用它 |
| `plan_day_id` | 唯一，外键 `plan_days`，`ON DELETE CASCADE` |
| `student_id` | 外键 `users`，`ON DELETE CASCADE`（同 0106 的账号删除规则） |
| `client_id` | 学员端生成，用于重试去重 |
| `reason` | 去掉首尾空白后 1–200 字符，按 Unicode 字符数，数据库也要约束 |
| `status` | `pending / approved / declined` |
| `message_id` | 申请那条聊天消息，外键 `messages`，`ON DELETE SET NULL` |
| `requested_at`、`decided_at` | `pending` 时 `decided_at` 为空，其余非空 |

只加表，不改存量行，旧镜像不受影响。

## 开关

`STUDENT_DAY_SKIP_ENABLED`，默认 `false`。关着时：申请接口返回 409 `DAY_SKIP_DISABLED`，学员计划详情不带 `day_skip_enabled`。已有的申请照常读、照常撤回、照常处理，关开关不会让数据失效。

## 接口

### 申请 `POST /plans/days/:dayId/skip-request`（学员）

请求 `{ "client_id": "<uuid>", "reason": "…" }`。成功 201 返回 `{ "skip": Skip }`。

- 同一 `client_id` 重试：200，返回现有的，不重复发消息。
- 已有 `pending`：200，返回现有的，不发消息、不改原因。
- 已 `approved`：409 `DAY_ALREADY_SKIPPED`。

| 情况 | 返回 |
|---|---|
| 不是这位学员的计划 | 403 `NOT_PLAN_STUDENT` |
| 没有教练或绑定已解除 | 403 `CHAT_BIND_REQUIRED` |
| 计划不是已发布 | 409 `PLAN_NOT_ACTIVE` |
| 休息日、占位日 | 409 `PLAN_DAY_REST` |
| 已完成 | 409 `DAY_COMPLETED` |
| 那天有任何训练记录（处方组、额外组、热身组、自加动作都算） | 409 `DAY_HAS_RECORDS` |
| 不在可申请范围 | 409 `DAY_NOT_SKIPPABLE` |
| 原因没过内容审核 | 422 `CONTENT_BLOCKED`（与聊天同一套检查） |

可申请范围：有效日期（教练日期叠加后移与学员调整）≤ 学员时区的训练日（凌晨 4 点分界）；或者它是同一份计划里按顺序第一个「没完成、没记录、没跳过」的训练日。

### 撤回或恢复 `DELETE /plans/days/:dayId/skip-request`（学员）

`pending` 是撤回，`approved` 是恢复，都不用教练同意。成功 204。没有申请也返回 204。`declined` 返回 204，不删。

### 处理 `POST /plans/days/:dayId/skip-decision`（教练）

请求 `{ "request_id": "<uuid>", "decision": "approve" | "decline" }`。成功 200 返回 `{ "skip": Skip }`。

- 不是自己的计划或绑定已解除：403 `AUTHORIZATION_FORBIDDEN`。
- 申请已不存在或 `id` 对不上：409 `SKIP_REQUEST_CHANGED`。
- 同一决定重试：200，不重复发消息。相反的决定：409 `SKIP_REQUEST_CHANGED`。
- 计划不是已发布：409 `PLAN_NOT_ACTIVE`。

### `Skip`

```json
{ "id": "…", "status": "pending", "reason": "…", "requested_at": "ISO", "decided_at": null }
```

### 计划详情 `GET /plans/:id`

- 每个训练日加 `skip: Skip | null`，教练和学员都有。
- 学员且开关开、计划有教练时，顶层加 `day_skip_enabled: true`。
- 其他返回训练日的接口沿用现有序列化，形状要一致。已有字段不变。

### 总览提醒 `GET /coach/overview-alerts`

加 `skip_requests` 数组，没有就是 `[]`。只含：绑定有效、计划已发布、状态 `pending`。**不受 7 天窗口、`plan-viewed`、计划结束日期影响**，处理完才消失。按 `requested_at` 从新到旧。

```json
{ "request_id": "…", "message_id": "…或 null", "student_id": "…", "plan_id": "…", "plan_day_id": "…",
  "week_number": 3, "day_number": 2, "date": "2026-12-23", "reason": "…", "requested_at": "ISO",
  "first_exercise_id": "…或 null", "exercise_count": 3 }
```

`day_number` 是该周内训练日的次序，与学员端看到的 D 序一致，休息日和占位日不计。

## 聊天与推送

申请、撤回、恢复、同意、不同意都在同一事务里写一条普通文字消息，发送者是点按钮的人。任何一步失败就整体回滚。会话不存在就建。提交后走现有 `chat_message` 推送、未读和实时通知。

| 动作 | 文案（`zh-Hans`；按发送者语言出 `zh-Hant` 与 `en`） |
|---|---|
| 申请 | `申请跳过 W3 D2（周三 12/23）` 换行加原因 |
| 撤回 | `不跳过了，W3 D2（周三 12/23）我会练` |
| 恢复 | `W3 D2（周三 12/23）我补上` |
| 同意 | `同意跳过 W3 D2（周三 12/23）` |
| 不同意 | `W3 D2（周三 12/23）不跳过，要补上` |

从会话路由里抽出「在事务里追加一条消息」的最小公共函数，两边共用；会话路由的对外行为不变。

## 自动失效（不发消息）

- 那天写入任何训练记录，或产生完成记录（学员标完成、系统自动或静默完成、教练补记）：同一事务里删掉申请，任何状态都删。旧版 App 和离线补交走同一入口，所以同样生效。
- 教练改了那天的动作或处方，且申请是 `pending`：删掉。只改日期、备注、别的天，不算。内容没有实际变化的重复保存，不算。`approved` 保留。
- 教练删掉那天：外键级联删除。网页移动训练日是删掉重建，同样级联。

## 「已跳过」对其他地方的影响

只有 `approved` 算已跳过，`pending` 和 `declined` 与没申请过一样。

| 地方 | 规则 |
|---|---|
| 周期接续（`readHandoffPlans`、`currentPlanId`、`handoffStatus`） | 已跳过的天不算未完成，不挡下一份计划 |
| `total_training_days` | 不含已跳过的天 |
| 近 4 周完成率 `total_planned_days` | 不含已跳过的天 |
| 总览 `behind` 提醒、名单的待练状态 | 不含已跳过的天 |
| 漏练信号 `missed_training` | 不含已跳过的天 |
| 完成记录、补组、e1RM、PR、周总量 | 不写、不变 |
| 静默完成 | 不变（本来就只处理记过组的天） |
| 日期调整、后移、`date_window` | 不变，已跳过的天照没完成处理 |

开工先全仓搜「没有 `plan_day_completions` 就算没练」的读取点，逐处按上表对齐，结果列进 JOURNAL。

## 并发

沿用现有锁顺序：学员 → 计划 → 训练日。申请与记组、同意与撤回、同意与教练删除同时发生时，结果只能是其中一个先后顺序，不留下「已跳过又有记录」的天。

## 旧客户端

- 旧版 App：多出的字段被忽略。已跳过的天仍显示为没练，打开仍可能停在那里，与今天相同，不更差。
- 旧网页：忽略 `skip_requests`。

## 验收清单

- [ ] A1 开关关：申请 409；计划详情没有 `day_skip_enabled`；现有测试全过。
- [ ] A2 申请成功：一条 `pending`、一条聊天消息、会话未读加 1、`message_id` 指向它。
- [ ] A3 同 `client_id` 重试不重复；已有 `pending` 再申请不重复、不改原因。
- [ ] A4 上表每个错误码各一条测试；原因为空白、201 字符返回 400。
- [ ] A5 可申请范围：昨天可以、今天可以、明天不行；明天但它是第一个没练的天可以；凌晨 3:59 与 4:00 的分界正确。
- [ ] A6 同意：`skip.status=approved`，消息由教练发出，提醒消失；相反决定、旧 `request_id` 返回 409。
- [ ] A7 不同意后可以再申请，新 `id`；用旧 `id` 处理返回 409。
- [ ] A8 撤回、恢复；重复调用 204 且不重复发消息。
- [ ] A9 `pending` 与 `approved` 的天写入第一组（处方组、热身组、自加动作各一）后申请消失；标为完成同样。
- [ ] A10 教练改处方：`pending` 消失、`approved` 保留；只改备注或日期都保留；原样重存保留；删掉那天后没有残留。
- [ ] A11 旧计划只剩已跳过的天：当前计划切到下一份；恢复后按现有接续规则重算。
- [ ] A12 完成率分母、`behind`、名单状态、漏练信号都去掉已跳过的天；`pending` 时不变。
- [ ] A13 `skip_requests` 在 `plan-viewed` 之后仍在；30 天前的申请仍在；解绑、计划完成后不在。
- [ ] A14 并发：同意与写组同时发生，最终不会既 `approved` 又有记录；消息序号不冲突。
- [ ] A15 迁移在真 PostgreSQL 上对带存量数据的库应用，存量行不变；旧镜像照常读写；删除学员账号级联干净。

## 测试 seam

HTTP 接口（`createApp`，现有 `tests/plans`、`tests/coach-overview-alerts.test.ts` 的写法）；并发与迁移用真 PostgreSQL。不测内部函数。

## 上线顺序

1. 数据库备份，应用 0122（David 放行）。
2. 部署后端，开关关。
3. 换装网页（070）。
4. 两端切包发布前打开开关，用测试账号走一遍；开关打开后旧版 App 没有按钮，不受影响。

回退：关开关。需要退镜像时直接退，表留着不碰。

## Out of Scope

自动跳过；教练主动替学员跳过；教练手机端；按周批量跳过；跳过后把后面的训练提前；提醒教练处理的二次推送；自己练（没有教练）；Global 开开关。
