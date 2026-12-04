# 2026-12-04 · 教练权益：试用、VIP、宽限与后端拦截 · 卡 A（backend 074）

> 先读仓根 `CONTEXT.md`、`AGENTS.md`、`CLAUDE.md`，再**完整**读 `specs/074-coach-entitlements/SPEC.md`。本卡自包含；本文件同时是本卡的 JOURNAL，交付记录追加在文末「交付记录」节。
> 级别 T3：不 commit、不 push、不合并、不部署；改动留在工作区，由主持方收货后提交。迁移不应用到任何真实环境，不打开 `COACH_BILLING_ENFORCED`，不跑回填。

## 目标

按 spec 全部「已批准行为」和「跨仓 wire 契约」实装：两张表与迁移、`resolveEntitlement` 纯函数、`COACH_BILLING_ENFORCED` 开关（默认关）、统一 402 错误、`GET /coach/entitlement`、spec 列出的每类接口上的拦截、导入限额改造、接受申请的上限与到期拦截、`/admin/coaches/:id/entitlement` 读写、建教练账号时开试用的共用函数（接进 `approveApplication` 与 `scripts/provision-coach-global.ts`）、`scripts/start-legacy-free-month.ts`。

## 已核实的落点（`origin/staging` 04ad313，开工请再核一次）

- 计划：`src/routes/plans/index.ts`——`POST /plans` 1276、`PATCH /plans/:id` 1542（暂停 → 已发布 1627）、`POST /plans/:id/publish` 1793、`POST /plans/:id/days/batch` 1973、`POST /plans/:id/days` 2498、days/exercises/sets 的写 2555–3311、`PUT /plans/:id/pending-revision` 1341（不拦）、`POST|DELETE /plans/:id/shift` 2750/2870（只拦教练）、`POST /plans/:id/imported-history` 1728。已有 `router.param` 守卫 1244–1270 可参考。
- 视频：`src/routes/uploads/index.ts` `GET /uploads/:attachmentId/url` 702（签名 762，`set_video` 走 `handlers/set-video-access.ts`）；`src/routes/videos.ts` `GET /students/:id/videos` 38；`src/routes/video-markers.ts` 98/161/212/324；`src/routes/conversations/index.ts` `serializeMessage` 262（视频地址 274–279）；`src/routes/feedback.ts` `POST /coach/feedback` 60、`GET /students/:id/feedback` 131（`handlers/feedback-fetch.ts`）。
- 导入：`src/routes/plan-imports.ts`（status 59、start 80、weeks 171）；计数在 `src/services/plan-import/runs.ts`（`DAILY_LIMIT=3`、`remainingToday` 按教练加学员、`shanghaiDay()`、`recordOutline` 行锁）。
- 接受：`src/routes/bind-requests.ts` accept 约 188 → `handlers/coach-bind-requests.ts` `acceptBindRequest` 209；已绑定 = `bind_requests.status='accepted'`（`db/bonds.ts`、`handlers/coach-students.ts`）。
- 鉴权：`middleware/auth.ts` 的 `req.user` 只来自 JWT，不查库；权益拦截要自己读库。管理端：`routes/admin.ts` 32–48 守卫。开关写法参照 `config.ts` 的 `BooleanEnvSchema`。
- 建号：`services/coachApplications.ts` `approveApplication` 60；`scripts/provision-coach-global.ts`。

## 约束

1. 迁移号：0093 已被 072 占用，073 卡用 0094，本卡用 **0095**；开工核实，有变化在 JOURNAL 写明。只加表、给现有教练各插一行全空权益，不改存量表的行。DATE 列按仓规以字符串返回。
2. 开关关时，对所有现有接口零行为变化（导入仍是每位学员每天 3 次）；这是硬约束（仓规第 8 条）。
3. 所有日期判断只走 `resolveEntitlement`，按上海日历日，「至某日」含当天，宽限是之后第 1–3 天。
4. 列表接口被锁时不报错：去掉签名地址（含封面）、加 `video_locked:true`，其它字段照旧；旧客户端不认识这个字段也不能崩。
5. 学员发起的请求一律不拦；管理员不拦。
6. 不新增 npm 依赖。日志不打手机号、姓名等个人信息。
7. 人工开通写行与记录同一事务；回填脚本默认演习，`--apply` 才写，可重复跑。

## 验收（主持方逐项收货）

spec「验收清单」全部 12 条，每条在 JOURNAL 给出对应的测试名或命令输出。加上 `pnpm typecheck`、`pnpm lint`、`pnpm format:check` 通过；全量测试与基线对比无新增失败（按 `docs/journal/2026-11-30-app-domain-cutover.md` 的做法对比用例名）。

## 测试 seam

按 spec「测试 seam」：`resolveEntitlement` 表格测试为主；拦截守卫用 supertest 每类接口至少一例放行一例被拦；导入限额沿用 `runs.ts` 现有测试写法；回填脚本与迁移用带存量行的测试库。逐行为先红后绿，红的输出记进 JOURNAL。

## 交付记录

2026-12-04，实装基线 `feat/074-coach-entitlements` / `origin/staging` 均为 `770dc04`。本分支迁移截至 0092，072、073 的工作区分别已有 0093、0094，本卡使用 0095。改动留在本工作区，运行配置沿用默认关闭；迁移和回填仅在内存测试库验证。

### 十二项验收证据

| SPEC 项           | 用例与观测                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 状态与边界     | `tests/services/coach-entitlements.test.ts` 的 `inclusive end and grace` 表格与 `prefers VIP grace over free month and trial, and expires an empty row` 共 13 例。三类截止日、第 1/3/4 天、叠加和全空均通过。                                                                                                                                                                                                                                                                             |
| 2. 关态兼容       | `parses a valid environment with defaults` 验证默认 false。`allows plan tree, binding and entitled video actions for off` 使用全空权益行走通既有接口，聊天通用直链仍为 404。既有 `counts only successful outlines and refuses a fourth success` 和 `scopes quota to both coach and trainee` 验证按学员每天 3 次。全量失败名对照见下。                                                                                                                                                     |
| 3. 开态接口矩阵   | `tests/coach-entitlement-routes.test.ts` 的 `allows plan tree, binding and entitled video actions for %s` 覆盖试用、试用宽限、VIP、VIP 宽限、免费月及免费月宽限，逐条请求计划树增改删、发布、恢复、导入历史、教练后移和撤销、接受申请、训练与聊天视频直链、标记增删查、已看、反馈及三个列表。到期分支由同文件的 `blocks expired plan writes`、`keeps student training`、`keeps a capped or expired application pending` 覆盖。导入的 start、status、weeks 按相同状态逐组验证，见第 6 项。 |
| 4. 草稿和暂存     | `blocks expired plan writes at all public tree identifiers and preserves draft and saved revision through renewal` 验证到期写计划的 402 错误体、保存草稿与云端暂存，管理员开通后原计划成功发布，名称及暂存内容可读。                                                                                                                                                                                                                                                                      |
| 5. 视频锁定与恢复 | `keeps student training and videos accessible during trial and restores video links on renewal` 从学员上传开始，断言锁定列表保留条目、视频与封面签名调用计数均不增加，恢复 VIP 后相同附件可以播放。已分享到该对话的聊天视频对本教练恢复，其他教练直链仍返回 404。                                                                                                                                                                                                                         |
| 6. 导入           | `shares ten %s outlines across students, finishes the tenth weeks call, and blocks it after expiry` 覆盖试用与宽限，两个学员合计第 11 次返回 402 并携带 used=10、limit=10。第 10 次的 weeks 成功，跨上海午夜到期后同一 run 的 weeks 返回 402 expired。`allows five %s outlines per student and resets at Shanghai midnight` 覆盖 VIP、免费月及两种宽限，第 6 次 429、换学员成功、次日恢复。                                                                                               |
| 7. 接受申请       | `keeps a capped or expired application pending and accepts after unbinding or in trial at sixty` 验证到期拒绝、10/10 拒绝并保留 pending、解绑后接受，以及试用教练接受第 60 位。开启拦截时，在接受事务中锁教练行再读人数。                                                                                                                                                                                                                                                                 |
| 8. 学员端         | `keeps student training and videos accessible during %s and restores video links on renewal` 分别用试用、到期教练的学员读取已发布计划、提交训练组记录、上传并读取视频、发送聊天视频、查看历史反馈文字和封面。                                                                                                                                                                                                                                                                             |
| 9. 人工开通       | `returns resolved coach status with flag off and audits manual changes under the live admin guard` 验证读写、定制 80 人、清空试用、改前改后与操作者，缺备注、缺定制限额、非法日期均 422，教练写入 403。`retains the stored student limit on a same-tier renewal` 保留历史限额。                                                                                                                                                                                                           |
| 10. 开试用        | `lets only a live admin approve once and delivers a seven-day setup link` 验证批准路径的试用与事件。`provisions one Shanghai calendar month and never restarts a rotated account trial` 验证脚本、上海 1 月 31 日至闰年 2 月 29 日及重复建号。`starts a trial on the existing non-production coach phone registration path` 覆盖现有非生产建号入口。`rolls back provisioning` 与 `rolls back approval` 注入写失败，在数据库驱动边界观察同一事务的 BEGIN、相应 INSERT 和 ROLLBACK。        |
| 11. 老教练回填    | `previews and applies once only to coaches created before Shanghai launch midnight` 用内存库执行默认演习、apply 和复跑，验证上海午夜前后、2 月月末、审计记录及人工撤回后仍跳过。                                                                                                                                                                                                                                                                                                          |
| 12. 存量迁移      | `seeds only coaches with empty entitlements and preserves all existing users` 在有两位教练、一位学员的 pg-mem 库中执行真正的 0095 SQL，逐行比较 users 全部字段，检查仅两位教练各增一条全空权益、事件表为空。`requires a valid stored VIP limit for active tiers including custom` 验证数据约束。                                                                                                                                                                                          |

### 先红后绿

- 迁移初跑报 `ENOENT: ...0095-coach-entitlements.sql`，纯函数初跑报 `Failed to load url .../coach-entitlements`。新增建表与状态计算后，迁移和 13 个状态用例转绿。
- 读权益初跑返回 `404 not_found`。缺少拦截时，到期建计划返回 201，视频直链返回 200，接受申请直接写成 accepted。接入守卫后，同一请求分别返回约定的 402。
- 导入初跑仍返回 `daily_limit: 3`，试用的成功次数也受旧限额影响。补账号计数和行锁内复查后，第 10 次可完成、第 11 次被拒。跨日到期用例先得到 `404 IMPORT_NOT_FOUND`，调整权益检查顺序后得到 `402 expired`。
- 批准后的试用行初跑报 `no result`，运维脚本与回填测试初跑分别报 `provisionCoach is not a function`、`Failed to load url .../start-legacy-free-month`。接入同事务的共用函数和脚本后转绿。
- 审查返修先复现了续期重算历史限额、回填选中曾被人工撤回的教练、有效 VIP 缺上限仍能写入、已授权聊天直链仍返回 404 等问题。修正后 Standards 与 Spec 独立定向复核，原发现均已关闭。

### 工程决定与待定项

- 主持方确认，只有成功写入 `recordOutline` 的 outline 占用次数。已扣次的 run 即便剩余为 0 也可继续 `/weeks`，沿用原有的 run 归属、日期窗口和分周调用上限；教练到期返回 402。
- 锁定列表沿用原有可空 URL 字段，值置为 null，同时在视频信息上返回 `video_locked:true`。在开关打开时，聊天视频直链先核对视频已由所属学员发送到本教练的对话。剩余天数按当前有效期或宽限期计算，截止当天为 0。
- 代码与 wire 契约无待定问题。收费上线日、生产回填及开关放行仍由 David 决定。
- 本沙箱禁止监听本地端口。新增路由矩阵支持 Supertest，本次使用仓内内存 HTTP 客户端请求同一个 Express app。原生临时 PostgreSQL 初始化因 `shmget: Operation not permitted` 受阻；第 10 项已验证应用发出事务回滚，原生引擎回滚后的行数待在允许启动 PostgreSQL 的隔离测试环境复核。

### 全量门禁与基线对照

| 命令                                                                  | 基线 770dc04                | 本次工作区                                           |
| --------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------- |
| `pnpm typecheck`                                                      | 0 错误                      | 0 错误，退出 0                                       |
| `pnpm lint`                                                           | 0 错误，0 警告              | 0 错误，0 警告，退出 0                               |
| `pnpm format:check`                                                   | 0 个格式问题文件            | 0 个格式问题文件，退出 0                             |
| `pnpm run test --reporter=json --outputFile=<临时目录>/verified.json` | 1733 通过，566 失败，6 跳过 | 1773 通过，566 失败，6 跳过。通过增加 40，新增失败 0 |
| `pnpm build`                                                          | 未作基线计数                | 通过，退出 0                                         |

两次全量测试均退出 1。按相对文件名和完整用例名比较，归一化随机 UUID 并保留重名次数后，41 个失败文件的 566 个失败用例完全相同。两次均有 561 个读取空监听地址的 `port` 错误和 5 个 `listen EPERM`。本次 SPEC 的新增用例全部通过。

### 主持方收货（2026-12-04）

- 亲读核心 diff：`services/coach-entitlements.ts`、迁移 0095、计划路由的 `router.param` 拦截（GET/HEAD 不拦、云端暂存与删除不拦、只拦已发布或暂停→发布）、接受申请的上限与到期、导入限额。
- 本机（可监听端口）：typecheck、lint、format:check 通过；全量 205 个文件 2339 通过、6 跳过、0 失败。
- 原生 PostgreSQL 17.11 临时实例：0001–0092 全部应用，造 3 位教练 2 位学员；应用 0094、0095 后 `users` 内容哈希不变，每位教练一行全空权益，重复执行 0095 无副作用。
- 同一实例跑回填：演习不写库；`--launch=2026-12-10 --apply` 三位教练免费月至 2027-01-10，写 3 条 `legacy_backfill`；再跑一次改 0 位。临时实例已删除。
- 未做：真实环境迁移、开关、回填（等 David）。
