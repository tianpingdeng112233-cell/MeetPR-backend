# 教练权益：试用、VIP、宽限与后端拦截（backend 074）

- 状态：Approved。收费共识 David 2026-11-30「确认」，12/02–12/04 逐条追加；收费线屏幕稿 12/03 通过；全链路可交互稿 12/04「定稿」；同日答完开工四问（3A：过了宽限期不能接受新学员）。**T3**（新数据模型、在现有接口上加拦截、老教练回填）/ P1。只改后端；界面在收费 spec，本 spec 不出界面。
- 先读本仓 CONTEXT、AGENTS、CLAUDE。正典术语：VIP、试用、宽限期、服务期（教练对学员的约定，和本功能无关，两词不混用）。
- 为什么做：首发就收费，收费在教练网页端。注册（自助注册 spec）要在注册当天开始试用，收费（收费 spec）要在付款后改有效期，两者都建立在本 spec 的权益模型上，所以它先行。拦截必须在后端做，不只在网页前端（共识第二节第 9 条）。
- 收费共识原文：`~/Projects/scratch/web-pay-grill-2026-11-30.md`（只读）。

## 已批准行为

### 状态

每位教练任一天处于下面之一（按上海日历日判断，所有「至某日」都含当天）：

| 状态 | 条件 | 新建、发布、更新计划 | 看视频、视频反馈 | 表格导入 | 接受学员 |
|---|---|---|---|---|---|
| VIP | 今天 ≤ VIP 有效期至 | 能 | 能 | 每位学员每天 5 次 | 已绑定人数 < 档位上限 |
| VIP 宽限 | VIP 有效期至后的第 1–3 天 | 能 | 能 | 每位学员每天 5 次 | 同上 |
| 老教练免费月 | 今天 ≤ 免费月至 | 能 | 能 | 每位学员每天 5 次 | 已绑定人数 < 50 |
| 试用 | 今天 ≤ 试用至 | 能 | 能 | 每位学员每天 5 次 | 不限 |
| 已到期 | 以上都不是 | **不能** | 不能 | 不能 | **不能** |

- 试用开放全部 VIP 权益（2026-12-16 David 定）：视频、表格导入都与 VIP 相同，学员人数仍不限；原先「试用期不能看视频」「试用导入账号合计 10 次」两条作废。试用与 VIP 的差别只剩有效期怎么来、到期后有没有宽限。
- 多个条件同时成立时取能力最多的：VIP（含宽限）＞ 免费月 ＞ 试用。
- 只有付费 VIP 有宽限期（2026-12-05 David 定：只有付费 VIP 有 3 天宽限期，试用、免费月到期后第二天起就是已到期，改掉收费共识第五节「试用结束同样有 3 天宽限」与第八节由此推出的免费月宽限。）
- 例：VIP 有效期至 12/1，12/2–12/4 是宽限，12/5 起已到期。
- 「已绑定人数」只数有效绑定（`bind_requests.status='accepted'`），待处理的申请不占名额；申请 7 天不处理自动过期，照旧。
- 视频规则只有一条：已到期的教练，学员的训练视频、聊天里的视频、视频反馈都看不了也发不了；试用、VIP（含宽限）、免费月都能用。（2026-12-16 David 定：试用期视频全部开放，改掉原先「试用期不能看视频」。视频是核心功能，试用要能走通「学员传视频、教练反馈」的完整闭环；学员端照常上传，锁住也省不下存储。）**学员端一律不动**：照常拍、传、看已发布的计划、训练、记录。到期期间攒下的视频保留，有权益后能看。
- 被拦住时后端返回一个统一的错误，网页端据此弹收费界面（收费 spec）。
- 管理员账号不受任何限制。

### 有效期怎么来

- **试用**：新教练账号创建当天开始，试用至 = 当天加一个日历月（11/19 开始 → 12/19 至）。所有建教练账号的路径都要开试用：自助注册（下一份 spec）、管理后台批准内测申请（批准当天开始，注册共识 7A）、运维脚本建号。同一个账号只给一次试用。
- **VIP**：本 spec 只提供「改有效期和档位」的能力（人工开通，见下）；付款怎么换算成有效期在收费 spec。
- **老教练免费月**：收费正式上线那天之前已存在的教练，免费月至 = 上线日加一个日历月。上线日由 David 定，用一次性的回填命令设置（见「上线」）。
- 档位：入门版 10 人、成长版 25 人、资深版 50 人；另有「定制」档，上限由人工开通时填（50 人以上，客服报价）。三档功能相同，只差上限。

### 人工开通（客服用）

管理员能给某位教练：设档位（含定制档和它的上限）、设 VIP 有效期至、设免费月至、设试用至（含清空）。每次改动留一条记录：谁、什么时候、改前改后、备注（必填，如「50 人以上定制，微信报价 ¥1200」「3 天内退款收回」）。50 人以上定制、老教练免费月、退款收回、补偿都用它。

## 跨仓 wire 契约（工程决定）

- **表**（迁移号开工时现场核实，0093 已被 072 占用、073 联系表单可能占 0094）：
  - `coach_entitlements`：`coach_user_id`（主键，外键 users）、`trial_until` DATE 可空、`trial_started_on` DATE 可空、`vip_tier` 可空（`starter`|`growth`|`senior`|`custom`）、`vip_student_limit` INT 可空（定制档必填，其余由档位推出，存下来防止以后改价改档影响老数据）、`vip_until` DATE 可空、`legacy_free_until` DATE 可空、`created_at`、`updated_at`。日期列按仓规以字符串返回。
  - `coach_entitlement_events`：`id`、`coach_user_id`、`kind`（`trial_started`|`admin_set`|`legacy_backfill`，收费 spec 会加 `payment`、`refund`）、`actor_user_id` 可空、`before` JSONB、`after` JSONB、`note` 可空、`created_at`。只增不改。
  - 迁移给现有每位教练插一行全空的 `coach_entitlements`，不改任何存量表的行。
- **状态计算**：一个纯函数 `resolveEntitlement(row, today, boundStudents)`，输入上海日历的今天，输出 `{status, tier, studentLimit, until, graceUntil, daysLeft, canPlan, canVideo, importRule}`。`status` 取 `vip`|`vip_grace`|`legacy_free`|`trial`|`expired`。一行全空（没有任何权益）算 `expired`。所有拦截只调这一个函数，不各自判断日期。
- **拦截开关**：新环境变量 `COACH_BILLING_ENFORCED`，默认关。关的时候所有拦截放行、导入限额保持现在的每位学员每天 3 次，行为和今天完全一样；状态照常计算、接口照常返回、试用照常开。开关打开前必须先跑完老教练回填（见「上线」）。
- **错误**：被拦一律 `402 {error:"ENTITLEMENT_REQUIRED", reason, status}`，reason 取 `expired`（到期后新建、发布、更新、导入、接受）、`video_requires_vip`（到期时的视频）、`student_limit`（到上限点接受，另带 `limit`、`bound`）。试用、VIP 和免费月的每天 5 次用完沿用现有 `429 IMPORT_DAILY_LIMIT`，网页端已认识。`trial_import_limit` 自 2026-12-16 起不再返回。
- **读接口**：`GET /coach/entitlement`（教练）返回 `{status, tier, studentLimit, boundStudents, until, graceUntil, daysLeft, trialImports:{used, limit}|null}`。`trialImports` 字段保留以兼容已上线的网页，自 2026-12-16 起恒为 `null`。收费 spec 的顶栏入口、横幅、「我的 VIP」都读它。
- **拦在哪些接口**（开关打开时）：
  - 新建、发布、更新计划，要求 `canPlan`：`POST /plans`；`POST /plans/:id/publish`；`PATCH /plans/:id` 里把计划变成已发布的那种（暂停 → 已发布）；对**已发布**计划的所有写（`PATCH /plans/:id`、`POST /plans/:id/days/batch`、`POST /plans/:id/days`、`PATCH|DELETE /plans/days/:dayId`、`POST /plans/days/:dayId/exercises`、`PATCH|DELETE /plans/exercises/:exerciseId`、`POST /plans/exercises/:exerciseId/sets`、`PATCH|DELETE /plans/sets/:setId`、`POST|DELETE /plans/:id/shift` 的教练请求）；`POST /plans/:id/imported-history`。**草稿**上的编辑和 `PUT /plans/:id/pending-revision`（云端暂存）不拦，教练到期后写的东西不丢，续费后能发布。学员发起的请求（如学员自己挪训练日）不拦。
  - 视频，要求 `canVideo`，只对教练请求：`GET /uploads/:attachmentId/url` 取学员训练视频或聊天视频的地址；`GET /videos/:videoId/markers`；`POST /videos/:videoId/markers`、`DELETE …/markers/:markerId`、`POST /videos/:videoId/viewed`；`POST /coach/feedback` 带 `video_id` 的。列表类接口不报错、照常返回条目，但不给可播放的地址：`GET /students/:id/videos` 的条目、`GET /conversations/:id/messages` 里的视频消息、`GET /students/:id/feedback` 的视频信息，去掉签名地址（含封面）并加 `video_locked:true`。教练自己上传的东西、学员的一切请求不受影响。
  - 导入：`POST /coach/plan-imports` 与 `/weeks`：已到期 → `expired`；试用、VIP（含宽限）、免费月每位学员每天 5 次（上海日历日，沿用现有按教练加学员计数和行锁）。`GET /coach/plan-imports/status` 按同一规则返回剩余次数，并加 `rule:"per_student_daily"|"blocked"`（`trial_total` 自 2026-12-16 起不再出现）。计数口径和现在一样：只有进到 `recordOutline` 的那次算一次。
  - 接受申请：`POST /coach/bind-requests/:id/accept`：已到期 → `expired`；已绑定人数 ≥ 上限 → `student_limit`。申请本身不动，仍是待处理。拒绝申请不拦。
- **人工开通接口**（挂在 `/admin` 现有管理员守卫下）：`GET /admin/coaches/:id/entitlement` 返回当前行、计算出的状态、最近 50 条记录；`PUT /admin/coaches/:id/entitlement`，body 是要改的字段加必填 `note`，定制档必须给 `vip_student_limit`（51–500），日期格式 `YYYY-MM-DD`；同一请求里校验通过才写，写行和记录在一个事务里。
- **开试用**：`approveApplication`、`scripts/provision-coach-global.ts` 以及以后的自助注册，建教练账号的同一个事务里插 `coach_entitlements`（`trial_started_on`=今天、`trial_until`=今天加一个日历月）和一条 `trial_started` 记录。抽成一个共用函数，自助注册 spec 直接调。
- **老教练回填**：`scripts/start-legacy-free-month.ts --launch=YYYY-MM-DD`：给 `users.created_at` 在上线日之前的每位教练设 `legacy_free_until`=上线日加一个日历月（已设过的不动，可重复跑），每位写一条 `legacy_backfill` 记录，最后打印改了几位、名单（只打 id 和显示名）。默认演习，`--apply` 才写。

## 上线

1. 合并、部署（开关关着，线上行为不变；新教练开始有试用行，但不拦）。
2. David 定上线日，主持方演习回填、David 过目名单后 `--apply`。
3. David 放行后在 SAE 打开 `COACH_BILLING_ENFORCED`。网页端没有收费界面之前（收费 spec 上线前）**不开**这个开关，否则教练看到的只是报错。

## 验收清单

- [ ] `resolveEntitlement` 覆盖表格每一行和边界日：试用至当天、试用至后第 1 天、免费月至后第 1 天；VIP 至当天、宽限第 3 天、第 4 天；三种权益叠加时取最多的；全空算已到期。
- [ ] 开关关：现有全部测试照旧通过；导入仍是每位学员每天 3 次；任何教练的计划、视频、导入、接受都和今天一样。
- [ ] 开关开，分别用试用、VIP、VIP 宽限、免费月、已到期五种教练账号，逐条打「拦在哪些接口」里的每个接口，结果与状态表一致；被拦时返回体符合约定。
- [ ] 已到期教练：草稿能改、云端暂存能存；不能新建、发布、更新；续费（人工开通改有效期）后马上能发布刚才的草稿，内容完整。
- [ ] 试用教练：学员上传视频成功；教练能取到地址、能打点、能标已看、能发带视频的反馈，列表条目不带 `video_locked`。试用至后第 1 天起（已到期）：教练取不到地址，列表里视频条目带 `video_locked:true`、没有签名地址；人工开通成 VIP 后，试用期上传的视频都能看。
- [ ] 导入：试用与 VIP 一样，同一学员当天第 6 次 429、换一位学员能导入、次日恢复；试用账号跨不同学员合计超过 10 次仍能导入，`GET /coach/entitlement` 的 `trialImports` 为 `null`。
- [ ] 接受：入门版已有 10 位时第 11 个申请接受被拒（`student_limit`），申请仍是待处理；解绑一位后能接受；已到期教练接受被拒（`expired`）；试用期接受第 60 位仍能接受。
- [ ] 学员端不受影响：开关开时，试用和已到期教练的学员照常看计划、训练、记录、上传视频、看历史反馈文字。
- [ ] 人工开通：改档位、有效期、定制档上限、清空试用都生效并留记录；缺备注、定制档没给上限、日期格式错都 422；非管理员 403。
- [ ] 开试用：后台批准一份内测申请、运维脚本建号，两条路径都在同一事务里建好试用行；建号失败时不留半条权益行。
- [ ] 回填：演习不写库；`--apply` 后上线日前的教练都有免费月、上线日当天及之后建的没有；重复跑不改已设过的。
- [ ] 迁移在带存量数据的库上跑过：每位教练多一行全空权益，其它表行数和内容不变。

验收由主持方按本清单逐项收货；实装方不得自定验收范围。

## 测试 seam

- 纯函数 `resolveEntitlement` 的表格测试（最高价值、最多用例）。
- 拦截做成一个读库的中间件或守卫函数，供各路由调用；supertest 打上面列的每类接口各至少一例「放行」一例「被拦」，不必穷举每条路由的六种状态（穷举放在纯函数）。
- 导入限额：沿用 `services/plan-import/runs.ts` 现有测试的写法，补试用与 VIP 同为每天 5 次。
- 回填脚本：带存量行的测试库跑演习和 `--apply`。
- 迁移：带存量行的库单独验。

## 卡与边界

一张卡（后端单仓、同一模块连续改动）。T3：PR 等 David「放行」，不自合；迁移应用到线上、打开开关、跑回填都要 David 批准。

## Out of Scope

付款、订单、价格换算、升档抵扣、续费顺延、优惠码、退款（收费 spec）；任何网页界面，包括顶栏入口、横幅、收费弹层、管理后台的人工开通页面（收费 spec）；自助注册本身和「注销后再注册不给试用」的记录（自助注册 spec）；学员端 App 的任何改动；海外版（global）环境的收费；教练 Agent 的订阅。
