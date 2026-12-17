# 学员注销与外键

`fix/student-account-delete-fk`，基线 `origin/staging@8b3c24d`。本卡按 David 给出的注销口径修正已有行为，参考 spec 011 §1（旧稿 Draft）、040、072、126。测试入口是带学员身份的 `DELETE /me`，验收 HTTP 204、用户和私有数据消失、他人数据保持、分析记录解除关联、教练仍 403。教练注销、对象存储清理实现、部署及生产数据操作均不在本卡范围。

## 1. 先复现

离线安装依赖。基线 `pnpm typecheck && pnpm lint` 通过，`pnpm test` 为 2130 通过、568 失败、13 跳过（2711），有 `listen EPERM` 以及 Supertest 读取空端口报错。沙箱中 PG 17 的 initdb 因 shmget 被拒绝，本机测试 socket 也返回 Operation not permitted。用仓内 studentActions 的 pg-mem、已发布计划 fixture 及 inMemoryRequest 在进程内走真实 Express 路由。仅使用本地测试数据。

命令 `npm test -- tests/me-delete.test.ts`。首次建夹具时 pg-mem 未生成 PostgreSQL 的 CHECK 名，按 0094/0098 的测试惯例显式命名后才到达端点。原代码实际输出如下。

```text
 × DELETE /me erases a coached student with a published plan, video, chat and report
AssertionError: expected 500 to be 204 // Object.is equality
- 204
+ 500
 Tests  1 failed (1)
```

首轮插入覆盖以下直接引用 users 的表（以及 users 本身）。

- 训练与关系包括 student_profiles、bind_requests、plans、plan_groups、plan_day_completions、plan_day_shifts、plan_shift_batches、set_logs、readiness_checkins、session_reviews、training_sessions、student_events、coach_student_plan_views。
- 上传和沟通包括 attachments（关联处方的视频与聊天图片）、feedback、video_markers、conversations、messages（双方文字及学员图片）、conversation_reads、content_reports、contact_requests。
- 个人和登录数据包括 student_onboarding_profiles、injury_consent_events、body_weight_records、meet_results、sessions、user_identities、password_reset_codes、device_tokens。分析数据包括 events、analytics_feedback。
- 间接表有 plan_days、plan_exercises、plan_sets、content_report_items。上述覆盖指实际写入，未把只建表的算入。

临时逐条减少 30 条补充 SQL，完整重跑和只剩 published plan fixture 都是 500。再逐层移除组、动作、训练日仍 500，仅移除最后的 plans 行变为 204。保留完整场景做回归。

## 2. 红灯后的可证伪假设

1. 若计划的学员外键独立阻断，只有一份计划时直删应报 plans 的 FK 错误。只换这条外键应恢复 204。
2. 若周期组的学员外键也阻断，无计划的空组应独立触发 500，移除空组变 204。
3. 若会话和相关记录阻断，单个空会话应独立触发 500。单改会话归属后，逐条加入消息、已读和图片，检查是否还有阻断。
4. 若完成、后移或操作人引用独立阻断，在已能删的计划树上分别加一条对应记录应复现。用其他学员的树单独保留引用，区分树级联与直接 FK 的效果。

## 3. 单变量确认

临时 20 组请求用相同路由和用户，每次新建本地库，只改变所测引用或其约束。错误只取第一行并统一加 `[ACCTDEL]`。代表输出如下。

```text
[ACCTDEL] base 204
[ACCTDEL] update or delete on table "users" violates foreign key constraint on table "plans_trainee_id_fk"
[ACCTDEL] plan 500
[ACCTDEL] cascade plan 204
[ACCTDEL] empty group 500
[ACCTDEL] chat 500
[ACCTDEL] cascade chat 204
[ACCTDEL] +sender 500
[ACCTDEL] +image ref 500
[ACCTDEL] other chat 204
[ACCTDEL] other chat sender 500
[ACCTDEL] other chat read 500
[ACCTDEL] day 500
[ACCTDEL] batch 500
[ACCTDEL] shift 500
[ACCTDEL] other plan 204
[ACCTDEL] other day 500
[ACCTDEL] other batch 500
[ACCTDEL] other shift 500
```

独立空组、空对话分别报 plan_groups.trainee_id、conversations.student_id。只改对话归属恢复 204，加入发送者报 messages.sender_id，图片被引用时还报 messages.attachment_id。另一个学员的空会话、计划树单独保留均 204，分别增加待删用户的发送、已读、完成、操作人、后移引用时各报对应 FK。后移实验先把 helper 的 CASCADE 还原成 0037 的 NO ACTION。跨账号引用是约束边界探针，不代表正常客户端会写出这些组合。

pg-mem 在父行变化前即时检查 NO ACTION，采用深度优先级联，自动约束名以 \_fk 结尾。PostgreSQL 使用 \_fkey，NO ACTION 和多路径级联的检查顺序不同。这里能独立确认 RESTRICT 和未被级联覆盖的直接引用，不能据此断言 PostgreSQL 每个间接引用都必然报错。临时探针已撤下。

## 4. 逐条核查外键

逐份扫描 db/migrations 至 0105 的 CREATE/ALTER，包括小数编号、public.users、空格和自引用，剔除注释与回滚说明，再检查后续 DROP/重建。共 54 张表，74 个直接 FK。当前 CASCADE 46、SET NULL 11、RESTRICT 5、NO ACTION 12（未显式指定时的默认值）。下表写明基线及学员注销的目标，右栏显式标出需要改的动作。

| 引入迁移 | table.column                             | 当前 ON DELETE | 学员注销时的处理与理由                                                         |
| -------- | ---------------------------------------- | -------------- | ------------------------------------------------------------------------------ |
| 0002     | `exercises.created_by_coach_id`          | SET NULL       | 动作是共享目录，保留动作，移除创建者引用。                                     |
| 0003     | `plans.coach_id`                         | RESTRICT       | 教练侧不触发，保留教练及其他学员的计划。                                       |
| 0003     | `plans.trainee_id`                       | RESTRICT       | CASCADE 删除学员的全部计划和计划树，包括草稿、待发布修订。                     |
| 0003.5   | `coach_profiles.user_id`                 | CASCADE        | 教练侧不触发，教练资料保留。                                                   |
| 0003.5   | `student_profiles.user_id`               | CASCADE        | 删本人资料。                                                                   |
| 0003.6   | `bind_requests.student_id`               | CASCADE        | 删本人所有状态的绑定请求。                                                     |
| 0003.6   | `bind_requests.coach_id`                 | CASCADE        | 教练侧不触发，其他绑定保留。                                                   |
| 0005     | `set_logs.student_id`                    | CASCADE        | 删本人处方组、自加组、导入训练记录。                                           |
| 0006     | `feedback.coach_id`                      | CASCADE        | 教练侧不触发，保留给其他人的反馈。                                             |
| 0006     | `feedback.student_id`                    | CASCADE        | 删给本人的反馈，包括教练写的内容。                                             |
| 0007     | `attachments.owner_id`                   | CASCADE        | 删本人附件元数据及视频标记，教练自己的上传保留。                               |
| 0008     | `invite_codes.coach_id`                  | CASCADE        | 教练侧不触发，邀请码保留。                                                     |
| 0011     | `evaluation_periods.student_id`          | CASCADE        | 删本人评估期。                                                                 |
| 0011     | `evaluation_periods.coach_id`            | CASCADE        | 教练侧不触发。                                                                 |
| 0012     | `student_evaluations.student_id`         | CASCADE        | 删本人评估及版本。                                                             |
| 0012     | `student_evaluations.coach_id`           | CASCADE        | 教练侧不触发。                                                                 |
| 0013     | `student_onboarding_profiles.user_id`    | CASCADE        | 删入门问卷和当前伤病授权状态。                                                 |
| 0013     | `onboarding_uploads.user_id`             | CASCADE        | 删问卷上传关联。                                                               |
| 0014     | `readiness_checkins.student_id`          | CASCADE        | 删本人训练前状态。                                                             |
| 0029     | `events.user_id`                         | SET NULL       | 保留分析事件，解除用户关联。                                                   |
| 0030     | `analytics_feedback.user_id`             | SET NULL       | 保留分析反馈，解除用户关联。                                                   |
| 0032     | `session_reviews.student_id`             | CASCADE        | 删个人训练复盘。                                                               |
| 0033     | `athlete_lift_state.student_id`          | CASCADE        | 删分项状态。                                                                   |
| 0033     | `athlete_capacity_profiles.student_id`   | CASCADE        | 删训练容量档案。                                                               |
| 0033     | `variation_logs.student_id`              | CASCADE        | 删变式历史。                                                                   |
| 0035     | `attachments.source_coach_id`            | RESTRICT       | 教练侧来源不触发，保留其他视频溯源。                                           |
| 0036     | `notification_outbox.recipient_id`       | CASCADE        | 删发给本人的通知，其他收件人的通知不级联。                                     |
| 0037     | `plan_day_shifts.student_id`             | NO ACTION      | CASCADE 删除学员的后移明细。                                                   |
| 0039     | `sessions.user_id`                       | CASCADE        | 删登录会话。                                                                   |
| 0041     | `training_sessions.student_id`           | CASCADE        | 删训练会话。                                                                   |
| 0041     | `student_events.student_id`              | CASCADE        | 删个人训练事件（含 PR 和训练日期），区别于匿名分析。                           |
| 0041     | `student_events.coach_id`                | SET NULL       | 教练侧不触发，教练指针本可置空。                                               |
| 0041     | `student_signals.student_id`             | CASCADE        | 删针对本人的训练信号。                                                         |
| 0041     | `student_signals.coach_id`               | CASCADE        | 教练侧不触发。                                                                 |
| 0042     | `device_tokens.user_id`                  | CASCADE        | 删本人推送设备。                                                               |
| 0045     | `conversations.coach_id`                 | NO ACTION      | 教练侧不触发，保留其他会话。                                                   |
| 0045     | `conversations.student_id`               | NO ACTION      | CASCADE 删除该学员的全部会话，随会话删双方消息、已读及关联举报。               |
| 0045     | `messages.sender_id`                     | NO ACTION      | CASCADE 删除本人发送的消息。发送者是消息作者，非代操作人。                     |
| 0045     | `conversation_reads.user_id`             | NO ACTION      | CASCADE 删除本人的已读游标，不保留无主的复合主键。                             |
| 0054     | `video_markers.coach_id`                 | NO ACTION      | 教练侧不触发，学员视频上的标记经 video_id 级联。                               |
| 0057     | `plan_day_completions.student_id`        | NO ACTION      | CASCADE 删除学员的完成记录。                                                   |
| 0064     | `user_identities.user_id`                | CASCADE        | 删登录身份。                                                                   |
| 0065     | `password_reset_codes.user_id`           | CASCADE        | 删找回密码和设置码。                                                           |
| 0067     | `digest_watermarks.coach_id`             | CASCADE        | 教练侧不触发。                                                                 |
| 0067     | `digest_watermarks.student_id`           | CASCADE        | 删本人摘要水位。                                                               |
| 0068     | `plan_pending_revisions.coach_id`        | CASCADE        | 教练侧不触发，学员计划的未发布修订经 plan_id 删除。                            |
| 0070     | `plan_shift_batches.actor_id`            | NO ACTION      | SET NULL 保留其他计划的后移批次与角色，只清操作人。本人的批次经 plan_id 删除。 |
| 0071     | `body_weight_records.user_id`            | CASCADE        | 删本人体重。                                                                   |
| 0075     | `coach_applications.user_id`             | NO ACTION      | 仅审批后新建的教练账号，保留平台申请。                                         |
| 0075     | `coach_applications.reviewed_by`         | NO ACTION      | 仅管理员审批，学员不能是审批人，保留申请。                                     |
| 0076     | `plan_import_runs.coach_id`              | CASCADE        | 教练侧不触发。                                                                 |
| 0076     | `plan_import_runs.trainee_id`            | CASCADE        | 删针对本人的导入计数。                                                         |
| 0079     | `coach_student_plan_views.coach_id`      | CASCADE        | 教练侧不触发。                                                                 |
| 0079     | `coach_student_plan_views.student_id`    | CASCADE        | 删学员维度已读记录。                                                           |
| 0082     | `coach_student_aliases.coach_id`         | CASCADE        | 教练侧不触发。                                                                 |
| 0082     | `coach_student_aliases.student_id`       | CASCADE        | 删教练给本人的备注。                                                           |
| 0093     | `users.suspended_by`                     | SET NULL       | 保留他人停用状态，只清操作者。                                                 |
| 0093     | `messages.removed_by`                    | SET NULL       | 保留他人消息及移除状态，只清操作者。                                           |
| 0093     | `feedback.removed_by`                    | SET NULL       | 保留他人反馈及移除状态，只清操作者。                                           |
| 0093     | `content_reports.reporter_id`            | CASCADE        | 按本卡隐私口径，删本人发起的举报及快照。                                       |
| 0093     | `content_reports.reported_id`            | CASCADE        | 同一口径，删针对本人的举报及快照。                                             |
| 0093     | `content_reports.decided_by`             | SET NULL       | 保留其他举报，只清裁决人。                                                     |
| 0094     | `contact_requests.coach_user_id`         | SET NULL       | 保留平台联系记录，只清关联教练。                                               |
| 0095     | `coach_entitlements.coach_user_id`       | CASCADE        | 教练侧不触发，权益与账本保留。                                                 |
| 0095     | `coach_entitlement_events.actor_user_id` | SET NULL       | 保留权益流水，只清操作者。                                                     |
| 0097     | `vip_coupons.created_by`                 | SET NULL       | 保留优惠券，只清创建人。                                                       |
| 0097     | `vip_orders.coach_user_id`               | NO ACTION      | 仅教练订单，保留支付记录。                                                     |
| 0097     | `vip_coupon_redemptions.coach_user_id`   | NO ACTION      | 仅教练核销，保留账务及复合主键。                                               |
| 0098     | `contact_requests.user_id`               | CASCADE        | 删本人提交的应用反馈，保留其他来信。                                           |
| 0100     | `meet_results.student_id`                | CASCADE        | 删比赛成绩及试举明细。                                                         |
| 0102     | `plan_groups.coach_id`                   | RESTRICT       | 教练侧不触发。                                                                 |
| 0102     | `plan_groups.trainee_id`                 | RESTRICT       | CASCADE 删除本人的周期组，包括空组。                                           |
| 0103     | `plan_templates.coach_id`                | CASCADE        | 教练侧不触发，保留教练模板。                                                   |
| 0105     | `injury_consent_events.user_id`          | CASCADE        | 按 0105 删本人伤病授权历史。                                                   |

学员、教练及管理员均为单一角色。0075 两个字段由 `src/services/coachApplications.ts` 创建教练、记录管理员，且拒绝复用学员邮箱。0097 的支付主体只允许教练，0084 点评账号独立，0096 试用台账没有 users 外键。按合法角色关系核查，未扩大注销范围。指向其他表的外键另核，未计入 74 条。0034 组记录到计划动作、0035 视频到计划的 RESTRICT 保护历史，0045 图片消息必须有附件。发送和上传校验保证图片属于发送者、关联视频来自上传者自己的组。保留这些非账号外键，避免普通删计划或删附件意外清除历史。

## 5. 最小修复

[0106-student-account-delete-fk.sql](../../db/migrations/0106-student-account-delete-fk.sql) 在一个事务内重建 8 条同名 FK。7 条 CASCADE 覆盖会话、发送的消息、已读、计划、周期组、完成与后移。批次的 actor_id 放宽非空约束并改 SET NULL，Kysely 同步可空。批次归属仍跟计划走，角色、日期、偏移不变。其余 66 条不改。路由只纠正误导注释，仍由原有鉴权、Apple 吊销、单条删除和审计处理。无 DML、无额外依赖，旧迁移不动。

回退需新迁移恢复两个 trainee_id 的 RESTRICT 和其他六个 NO ACTION。actor_id 无空值才可恢复 NOT NULL，禁造假 ID 或清理批次。回退无法复原已注销数据。部署需另获批准，并在备份后安排 DDL 锁窗口，重新验证外键会扫描现存行。本次无线上操作。

### 图片、多条级联路径及存量核验

- pg-mem 会先沿附件路径即时检查 messages.attachment_id 而失败。单把附件级联放到最后，又会先撞上 attachments.source_plan_id。仅在测试适配层把同一个 attachments.owner_id CASCADE 重新登记在会话和计划之间，保留图片和来源 FK 及所有 CHECK。另适配约束名，补齐 helper 缺的表。生产迁移不含此重排。
- 独立校验采用本机现有 PGlite 0.5.10（PostgreSQL 18.6 WASM），全新内存库，按文件顺序执行 0001–0105（略过 0004 内部账号种子）。临时本地适配器把 Kysely 的查询交给该引擎，使用同一 HTTP 路由和两组回归数据。直接执行原始 0106，未改名或调整执行顺序。pg_constraint 核对 74 条 users FK 全部有效，迁移后仅上述 8 条动作改变，各表行数据在迁移前后完全一致。两组均验证迁移前请求失败不留半删数据。
- [回归](../../tests/me-delete.test.ts) 在首轮基础上还覆盖评估期、评估及版本、待发布修订、导入计数、问卷附件、试举、信号、备注、通知、摘要水位。检查 43 张专门植入数据的表迁移前均非空、迁移后计数不变、注销后为空，另验本人及资料消失、两类分析记录保留但去关联。第二组用边界数据检查他人计划、后移、会话、消息、反馈、举报及教练附件均保留，操作人脱钩，涉及被举报方的记录删除。教练仍 403，学员重复删 204。

### 对象存储与其他留存边界

[DELETE /me](../../src/routes/me.ts) 未枚举对象键、未调用 deleteObject，也未写入删除队列。附件级联只删数据库元数据。显式[删除上传](../../src/routes/uploads/index.ts) 会操作存储，[删组视频](../../src/handlers/sets-delete.ts) 另有 [0092 队列消费者](../../src/jobs/set-video-object-deletions.ts)，注销不经过两条路径。无法保证 OSS/S3 视频、图片、文档或未完成的分片被清除。需另定注销前持久化键、失败重试与历史孤儿对象的处理方案，本卡未实现。

[聊天推送](../../src/routes/conversations/index.ts) 会把发送者名字和预览写进发给教练的 notification_outbox.payload。[消费端](../../src/jobs/push-consumer.ts) 在消息已不存在时跳过投递，但记录仍可保留。该检查仅限 chat_message。[其他教练通知](../../src/jobs/push-payloads.ts)也可包含 student_id、student_name 等字段。recipient_id 属于教练，不能把整批其他收件人的通知级联删除。需另定学员标识、姓名、聊天预览等快照的去标识与保留期限。

## 6. 回归、验收与根因

| 本地验证                                                            | 结果                                                                                                                                                                                          |
| ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm test -- tests/me-delete.test.ts`                               | 原红灯用例及跨账号保留用例 2/2 通过                                                                                                                                                           |
| `npm test -- tests/me-delete.test.ts tests/me.test.ts`              | 6/6 通过，含自己练、教练拒绝和密码回归                                                                                                                                                        |
| PGlite 原始迁移与 HTTP                                              | 2/2 通过。完整场景迁移前 `23001 plans_trainee_id_fkey`、500，迁移后 204。仅作为操作人的场景原报 `23503 plan_shift_batches_actor_id_fkey`，迁移后 204。两组迁移前后均比对全部 76 张表          |
| PGlite 直接 DELETE 单变量复核                                       | 空白对照及每条改动 FK 各 1 组，每组独立事务回滚。迁移前对照成功，其余 8 组分别命中目标约束，迁移后 9/9 成功。对照 pg_constraint 逐项比对上表 74 个字段和删除动作，差异 0                      |
| 默认 `npm test`                                                     | 2713 项中 2132 通过、568 失败、13 跳过。沙箱禁止监听，归一化一个随机 UUID 参数后 568 个失败测试名与改前完全相同，新增通过 2 项                                                                |
| `npm test -- --config "$T/local.mjs" --minWorkers=1 --maxWorkers=3` | 2700 通过、0 失败、13 跳过。临时 Vitest 配置仿照 126 复验，用仓内 supertestApp 和 duplexPair 代替 HTTP、WebSocket 端口监听，不修改仓内测试配置或断言。未验证真实 TCP、原生 PG 17 及条件跳过项 |
| `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build`    | 全部通过。lint 初次指出测试拆分 0071 DDL 时数组首项可能为空，改为截去回填段后通过                                                                                                             |
| 清理                                                                | src、tests、db/migrations 无临时调试日志。未提交、推送、访问远端库或部署                                                                                                                      |

### Standards

本地 review-loop 独立审查 1 轮，0 阻断。1 处旧注释建议已采纳，删除错误的教练注销级联描述。仓内缺少 docs/agents/issue-tracker.md，未运行依赖 tracker 的 Matt 流程，如需启用请运行 `$setup-matt-pocock-skills`。

### Spec

本地独立审查 1 轮，0 阻断。已补充非聊天推送中的学员标识留存范围。验收边界为学员的关系数据、分析去关联、他人数据保护及教练拒绝，存储与通知快照的处置需要另行决定。

### 可用于提交的根因段落

修复有计划或会话的学员无法注销的问题。`DELETE /me` 直接删除用户，但计划和周期组的学员外键为 RESTRICT，会话、消息、已读、完成、后移及批次操作人外键默认 NO ACTION，存在引用时会阻止删除并返回 500。让学员所属数据随账号级联删除，只清空其他计划后移批次中的操作人，保留分析去关联和教练注销限制。
