# 2026-12-04 · 教练自助注册与短信登录 · 卡 A 后端（backend 075）

> 先读仓根 `CONTEXT.md`、`AGENTS.md`、`CLAUDE.md`，再**完整**读 `specs/075-coach-self-signup/SPEC.md`（与网页 033 共用）和它依赖的 `specs/074-coach-entitlements/SPEC.md`。本卡自包含；本文件同时是本卡的 JOURNAL，交付记录追加在文末「交付记录」节。
> 级别 T3：不 commit、不 push、不合并、不部署；改动留在工作区，由主持方收货后提交。迁移不应用到任何真实环境，不打开任何开关。

## 基线

本分支 `feat/075-coach-self-signup` 建在 `feat/074-coach-entitlements`（PR #454，未合并）之上并已并入最新 `origin/staging`。074 的 `startCoachTrial`、`changeEntitlement`、`coach_entitlements` 已在工作区可用。073（联系表单，PR #453，迁移 0094）不在本分支，但编号已被占用。

## 目标

按 spec「跨仓 wire 契约」与「后端（075）」全部实装：`COACH_SELF_SIGNUP_ENABLED` 开关（默认关）、手机号加角色唯一的迁移（含存量自检）、`/auth/login` 可选 `role`、`/auth/coach/sms`、`/auth/coach/register`、`/auth/coach/sms-login`、`/auth/coach/reset-password`、`/coach/phone`、`needsPhone`、试用台账与 `TRIAL_LEDGER_KEY`、`tour_completed_at` 与 `/coach/tour/complete`、`tourPending`、开关打开后申请接口 410、网页端读取开关的配置字段。

## 约束

1. 迁移号用 **0096**（0093=072、0094=073、0095=074），开工核实。迁移只做 spec 写的事；替换唯一约束前用 SQL 自检，存量不满足就整体中止（`RAISE EXCEPTION`）。现有教练 `tour_completed_at` 填迁移时间。
2. 开关关时所有现有行为零变化；已上架 App 不传 `role` 的登录结果不变（同号双账号时取学员账号）。
3. 验证码只存哈希；限频与错误码照 spec；日志和错误返回里不出现手机号、验证码、密码。
4. 注册在一个事务里完成，失败不留半个账号、不留半条权益或台账。所有开试用的路径（注册、`approveApplication`、`scripts/provision-coach-global.ts`）都先查后写试用台账；改 074 的 `startCoachTrial` 时保持它的现有测试全绿。
5. 不新增 npm 依赖；`sendOtp` 复用 `src/services/sms.ts`，测试里注入假实现。
6. `TRIAL_LEDGER_KEY` 只进 `.env.example` 占位和配置校验（开关打开时必填），值不入仓。

## 验收（主持方逐项收货）

spec 验收清单里属于后端的全部：开关关零变化；同号双账号；注册成功与五种错误（含台账命中不给试用）；验证码登录、密码登录带 `role`、重置密码后旧刷新令牌失效；补绑手机号与占用报错；限频三条；`tourPending` 与完成；申请接口 410；迁移在带存量行的库上验证（含构造重复数据时自检中止）；日志不泄露。每条在交付记录里对应测试名或命令输出。`pnpm typecheck`、`pnpm lint`、`pnpm format:check` 通过；全量测试与基线对比无新增失败。

## 测试 seam

按 spec「测试 seam」后端部分：supertest 打各新接口与 `/auth/login`；`sendOtp` 注入假实现；迁移用带存量行的测试库。逐行为先红后绿，红的输出记进 JOURNAL。

## 交付记录

2026-12-04，基线 `0234ef3`。已核实 072、073、074 分别占用 0093、0094、0095。本卡使用 0096。实际环境开关、数据库、Git 提交和远端均未操作。

### 后端验收证据

以下用例名以可搜索的前缀标识。HTTP 用例在 `tests/auth/coach-self-signup.test.ts`，迁移用例在 `tests/migrations/0096-coach-self-signup.test.ts`。

| SPEC 验收项            | 用例与观察结果                                                                                                                                                                                                                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 开关关闭、兼容旧 App   | `requires a trial ledger key`、`publishes coachSelfSignup`、`preserves legacy login`。默认关闭，配置接口返回 false，六个新 POST 均为 404。旧手机号登录继续忽略多余的 role，邮箱登录、换发和个人资料保持旧返回形状，迁移后旧注册跨角色占号仍报 409。旧申请和审批由 `tests/coach-applications.test.ts` 覆盖。                                  |
| 开关打开、注册成功     | `registers a coach, creates a default invite` 验证显示名、永久邀请码、可换发的会话、台账和试用事件。后台权益接口读到上海日历 2028-01-31 开始、2028-02-29 到期。`serves documented signup SPA entry URLs` 验证浏览器直访入口。页面布局、倒计时、引导文案及 390 宽度属于网页卡 B。                                                             |
| 注册错误、协议         | `rejects occupied register and bind`、`rejects missing consent`、`sends a register OTP once`、`retains the trial ledger` 分别覆盖已占用、错码或过期、频繁发送、台账命中。缺协议或不同意、密码不足 8 位均返回 422；两次密码的一致性由网页检查，后端契约只有一个 password。                                                                    |
| 同号独立账号           | `keeps a shared phone in two independent accounts`、`retains the trial ledger` 分别从先有教练和先有学员开始。无 role 取学员，显式 coach/student 只验证该角色密码。注销教练后原学员仍以原 ID 和密码登录。                                                                                                                                     |
| 重注册与注册原子性     | `retains the trial ledger` 验证测试库删除教练后 HMAC 和首次领取日仍在，发码返回 trialAvailable=false，再注册返回新账号，权益接口返回 expired。`rolls back the account, invite, trial, ledger and OTP together` 在最后写会话时制造约束失败，观察到 BEGIN → ROLLBACK，七张表均无残留，解除故障后同一验证码可重试。                             |
| 密码、短信登录与重置   | `signs in by SMS and resets only coach credentials`、`keeps a shared phone`、`binds an email-only coach once`。验证码只能使用一次，重置后旧密码和两份旧教练刷新令牌失效，学员刷新仍成功。`rejects occupied register and bind` 也验证不存在的教练 login/reset 发码均为 404 且发送器调用次数为零。                                             |
| 邮箱教练补绑           | `binds an email-only coach once` 从真实运维建号函数开始。邮箱登录和换发均提示 needsPhone，已占用号码返回 409，成功绑定后两者均返回 false，再次改绑被拒。该账号此前的试用在首次验证手机号时记入台账。                                                                                                                                         |
| 新旧引导、存量数据     | `completes the new coach tour once across sessions` 验证新账号为 true，完成可重复调用，新登录会话为 false。`logs a migrated coach into the existing profile` 验证老教练升级首登无需补绑、无需引导，原学员绑定与已发布计划可查。                                                                                                              |
| 限频、有效期、发送失败 | `sends a register OTP once`、`caps shared phone quota`、`rejects missing consent`、`counts a successful delivery`。覆盖同号跨用途 60 秒冷却、上海日第 11 条、同 IP 一分钟第 21 次、有效 5 分钟、错 5 次后正确码也失效。跨上海午夜按成功发送日扣次。`keeps submitted values out of provider errors` 验证 502 SMS_SEND_FAILED 后立即重试成功。 |
| 申请关闭、审批与试用   | `approves a pending legacy application after closing intake` 旧申请先返回 201，开关打开后新投递返回 410 APPLICATIONS_CLOSED，管理员仍可批准旧单，产生一条试用事件。审批和运维建号创建无手机号的邮箱账号，沿用 074 按账号开试用；运维轮换密码的回归用例为 `provisions one Shanghai calendar month`。                                          |
| 有存量行的迁移         | `preserves populated users and profiles` 逐行比较 users、计划、计划日、动作及绑定，验证教练完成时间、同号按角色分组唯一。`aborts before any schema or user changes` 造同号的两类学员，自检报 DUPLICATE_PHONE_IN_ROLE_GROUP，原数据保留，后续列未创建。                                                                                       |
| 日志与错误隐私         | `keeps submitted values out of provider errors` 把测试手机号、验证码和密码放入查询参数及模拟供应商异常，检查 HTTP 错误和捕获的日志。`handles malformed credential JSON` 覆盖开关两态的解析错误。`sends a register OTP once` 检查验证码记录不含原始号码或验证码。                                                                             |

### 红测与工程决定

- 初跑配置默认值为 undefined，发码、注册、短信登录返回 404。增加开关和路由后得到约定返回。迁移红测为找不到 0096 文件，落地后存量与重复数据两例通过。
- 同号测试初跑未取到学员 ID，关开关后的跨角色重复注册意外返回 201。现在旧注册在串行化事务内查重，序列化冲突重试；无角色密码登录在同号时优先非教练，回关开关后也适用。
- 邮箱登录带 coach 初跑返回 400，新引导状态初跑为 undefined。现有邮箱入口仍是 `POST /auth/email/login`；开关打开时登录及换发响应顶层提供 `needsPhone`，`GET /me` 在 `user.tourPending` 返回教练引导状态，完成接口返回 204。新增自助注册显式写空，旧资料显式回填；老账号以后首次补建资料也可跳过引导。
- 响应日志曾包含查询参数，关开关时坏 JSON 曾返回 500。新接口在关闭时先于解析器返回 404；打开时使用固定错误码，供应商原始异常、请求体和查询参数不进入日志。生产启用须使用真实短信发送器，避免固定测试码成为登录凭证。
- 跨午夜发送初跑扣在前一日；改为供应商成功返回时计日。带数据的升级首登也曾读到 `tourPending=true`，增加显式回填后复验为 false。
- 注册消费验证码、用户、资料、邀请码、试用、台账和会话共用事务；错误次数以独立失败结果提交。手机号台账以 HMAC-SHA256 为主键且不关联 users 外键。邮箱账号尚无手机号时不写摘要，首次补绑按已领取的试用开始日登记。注销场景通过测试库删除教练构造，线上教练注销流程不在本卡范围。

### 验证环境

HTTP 测试优先用 Supertest，本沙箱禁止监听，自动改用仓内内存 HTTP 客户端请求同一个 Express app。短信与邮件在测试内注入假发送器。迁移在 pg-mem 的存量库执行，测试适配器用真实自检 SELECT 执行条件并转译 PL/pgSQL 的 RAISE；事务失败用例在驱动边界按 BEGIN / ROLLBACK 恢复 pg-mem 快照。另试图在私有临时目录初始化 PostgreSQL 17，`initdb` 返回 `shmget: Operation not permitted`，原生 PostgreSQL 迁移与物理回滚尚未复核。

### 全量对照

| 命令                                                    | 基线 0234ef3                | 交付工作区                  |
| ------------------------------------------------------- | --------------------------- | --------------------------- |
| `pnpm typecheck`、`pnpm lint`、`pnpm format:check`      | 各退出 0                    | 各退出 0                    |
| `pnpm run test --reporter=json --outputFile=<临时文件>` | 1773 通过，566 失败，6 跳过 | 1797 通过，566 失败，6 跳过 |
| `pnpm build`                                            | 未单独计数                  | 退出 0                      |

从 HEAD 导出未修改的临时源码，与工作区分别运行全量测试。按相对文件名、完整用例名对照，归一化随机 UUID 并保留重名次数，两次失败集合完全一致：41 个文件、561 个空监听地址的 port 错误、5 个 listen EPERM。新增 24 例全部通过。075、074 权益及申请接口合跑为 73 通过、1 个既有跳过。无待定产品问题。

### 主持方收货（2026-12-04）

- 亲读登录与注册的核心改动：开关关时登录仍只收手机号加密码（多余的 role 被丢弃）；开关开时不带 role 的同号登录取学员账号，网页带 `role:"coach"` 取教练账号。
- 本机（可监听端口）：typecheck、lint、format:check 通过；全量 207 个文件 2363 通过、6 跳过、0 失败。
- 原生 PostgreSQL 17.11 临时实例：0001–0095 后造教练、学员、无手机号教练，应用 0096、0097 后 users 摘要不变；老教练资料 `tour_completed_at` 已回填；同一手机号可再建一个教练账号（已有学员），同号第二个教练、第二个学员均被唯一索引拒绝。临时实例已删除。
