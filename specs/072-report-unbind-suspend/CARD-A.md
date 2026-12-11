# 卡 A · 后端 072 举报、学员解绑、账号停用、内容过滤

先读仓内 `CLAUDE.md`、`AGENTS.md`，再读本目录 `SPEC.md` 全文（尤其「跨仓 wire 契约」「各端要点 · 后端」「验收清单」「测试 seam」）。本仓无 CONTEXT.md。

## 目标

把 SPEC「跨仓 wire 契约」全部落到后端：举报提交与管理端处理、新举报邮件、已移除内容的读取形态、账号停用与恢复（含登录拦截与已签发令牌 60 秒内失效）、学员自己解绑、聊天与反馈文字过违禁词表。附迁移与测试。契约就是验收口径，不自行增删字段或改状态码。

## 工作树与分支

- 工作树：`/Users/david/Projects/apps/MeetPR-backend-wt-072`，分支 `feat/072-report-unbind-suspend`，基于 `origin/staging`。就在当前分支实装。
- 本卡是 Claude 派出的实装作业：**不 commit、不 push**，留未提交改动给 Claude 收货。

## 文件范围

- 新迁移：`db/migrations/0093-report-unbind-suspend.sql`（号已现场核实：staging 头 0091，`fix/extra-set-video-delete` 占了 0092）。同步手写 `src/db/types.ts`。
- 新路由/服务：举报（会话侧 + `/admin/reports*`）、停用（`/admin/users/:id/suspend|restore`）、`POST /student/unbind`、违禁词过滤服务。
- 改动：聊天消息读写路由、反馈的新建/修改/整日反馈/视频打点文字路由、鉴权中间件、登录与换发令牌入口、`src/handlers/coach-students.ts` 的 `unbindCoachStudent`（抽成共用函数，学员与教练两条入口共用，不复制）、管理端用户列表与详情加 `suspendedAt`、env schema 加可选 `REPORT_NOTIFY_EMAIL`（`.env.example` 只放占位）。
- 违禁词：复用 `coach_review_words` 表，不改名不迁移；只用词表规则，`src/services/coach-reviews/moderation.ts` 里的手机号/微信/QQ/链接规则**不**用于本卡。可以把纯词表匹配抽出来复用，但不得改变 063 现有行为。
- 不动 063 的举报表、页面与开关；`/admin/reports*` 不受 063 开关影响。
- JOURNAL：`docs/journal/2026-11-30-072-A.md`（一卡一文件，写现状、关键决定、测试结果、未决项）。

## 约束

- 迁移只加表、加可空列，不改不删任何存量行，不回填。存量数据在新语义下即「未移除、未停用」。
- 向后兼容在线客户端（仓规 Hard rule 8）：已移除消息返回 `kind:"text"`、`body:"该内容已被移除"`、`removed:true`，不带图片/视频/set_ref/exercise_ref；已移除反馈 `text` 换同一句、`removed:true`、不带打点批注；学员自己的视频不受影响。不新增 kind；不改现有字段类型。
- 停用：鉴权保持无状态 JWT，不给每个请求加数据库查询；用进程内停用名单、最多 60 秒刷新。登录与所有换发令牌入口 403 `ACCOUNT_SUSPENDED`；停用后带已签发令牌的请求 401 `ACCOUNT_SUSPENDED`。不能停用管理员、不能停用自己。被停用教练不能发消息、反馈、计划；其学员读写不受影响。
- **换发令牌例外（2026-11-30 契约修订，已解决第一轮停下回报）**：登录入口对停用账号返回 403 `ACCOUNT_SUSPENDED`；`/auth/refresh` 对停用账号返回 401 `{error:"AUTH_INVALID_REFRESH", reason:"ACCOUNT_SUSPENDED"}`，让 iOS 1.0(44) / 安卓 CN19 及更早的旧包走令牌过期的现有路径回登录页。以 SPEC 最新文字为准。
- 过滤：入库前 NFKC 归一 + 小写，做包含匹配；命中 422 `CONTENT_BLOCKED` 且不落库；词表进程内缓存最多 60 秒刷新；词表为空不拦任何内容。
- 举报：只有该会话学员能提交；item 必须是该会话教练发的消息或该教练给该学员的反馈，否则 422；items 0–50；explanation ≤500；reason 枚举 `harassment|sexual|ad_fraud|illegal|other`；同一举报人 24 小时内超过 10 条 429；成功 201。提交时写入内容快照（文字 + 媒体对象引用），原消息之后被移除仍能在管理端看到当时内容。
- 新举报邮件：收件人读 `REPORT_NOTIFY_EMAIL`，未配置则跳过并记日志；正文只含举报编号、理由、时间、后台地址；发信失败只记日志，不影响 201。先看仓内是否已有发信能力（如短信/邮件服务），复用；没有就做一个可注入的发信接口，测试里注入假实现，生产实现选仓内现有依赖可达的最小方案，并在 JOURNAL 写清上线需要配置什么（不写任何真实值）。
- 管理端 `GET /admin/reports` 与 `POST /admin/reports/:id/decision` 形状按 SPEC；媒体用短期签名地址（复用现有签名工具）；delete 无 items 422，已关闭 409。
- `POST /student/unbind`：已绑定学员 200；无有效绑定 409；与教练解绑结果完全一致；不删会话、消息、举报。
- 守仓内 lint + prettier（以 husky hook 与 `package.json` 为准），不自设规则。不引入 ORM。不新增测试框架。
- 不部署、不连任何真实数据库、不读写任何密钥文件。

## 验收标准（本卡）

对应 SPEC 验收清单中后端可在本仓验证的部分：

1. 非会话成员不能举报；举报别人的内容或自己发的内容被拒 422；超 10 条/24h 429；成功 201 且快照落库。
2. 管理端：非管理员 403/401；列表只含未关闭、最早在前、带 `overdue`；keep/close 关闭；delete 标记 items 移除并关闭；无 items delete 422；已关闭 409。
3. 被移除的消息/反馈读接口按兼容形态返回；未移除的存量行响应与改动前逐字段一致（`removed` 字段对未移除行是省略还是 false，二选一并在 JOURNAL 说明，客户端两种都要能吃）。
4. 停用：登录 403 `ACCOUNT_SUSPENDED`；换发令牌 401 `{error:"AUTH_INVALID_REFRESH", reason:"ACCOUNT_SUSPENDED"}`；停用后旧令牌在名单刷新后 401 `ACCOUNT_SUSPENDED`；恢复后可登录；不能停用管理员和自己；被停用教练发消息/反馈/计划被拒，其学员读写正常。
5. 学员解绑与教练解绑落库结果一致；重新绑定同一教练后历史会话与消息仍可读。
6. 过滤：学员与教练两个方向聊天文字、反馈新建/修改、整日反馈、视频打点文字，命中 422 `CONTENT_BLOCKED` 不落库；含手机号/微信号/链接的正常文字放行；词表为空不拦。
7. 迁移在带存量行的库上跑通，存量行数与内容不变（在测试里造存量行后执行迁移比对）。
8. 发信失败举报仍 201；邮件正文不含聊天内容和个人信息。
9. `pnpm test` 全绿、`pnpm lint`/typecheck/build 通过。

## 测试 seam

沿用现有 supertest + pg-mem 边界，逐行为先红后绿，不在未约定的 seam 上加测试：
- supertest 打 `POST /conversations/:id/reports`、`GET /admin/reports`、`POST /admin/reports/:id/decision`、`POST /admin/users/:id/suspend|restore`、`POST /student/unbind`、`POST/GET /conversations/:id/messages`、反馈路由。
- 鉴权中间件对停用名单的行为（可注入时钟/刷新间隔）。
- 迁移：带存量行的库单独验。
