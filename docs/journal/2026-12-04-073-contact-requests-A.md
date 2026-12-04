# 2026-12-04 · 官网联系表单接口 · 卡 A（backend 073）

> 先读仓根 `CONTEXT.md`、`AGENTS.md`、`CLAUDE.md`，再读 `specs/073-contact-requests/SPEC.md`（与官网仓 site 001 共用一份）。本卡自包含；本文件同时是本卡的 JOURNAL，交付记录追加在文末「交付记录」节。
> 级别 T2：不 commit、不 push、不合并、不部署；改动留在工作区，由主持方收货后提交。迁移不应用到任何真实环境。

## 目标

按 spec「跨仓 wire 契约」和「后端（073）」实装：`contact_requests` 表、`POST /public/contact-requests`、只对这条路由放行 meetpr.cn 两个域名的跨域、通过 `src/services/mail.ts` 现有通道给 `CONTACT_NOTIFY_EMAIL` 发通知。

## 文件范围

- `db/migrations/0094-contact-requests.sql`（开工先看 `origin/staging` 与 `origin/feat/072-report-unbind-suspend`：0093 已被 072 占用，074 卡会用 0095；如果到时编号又变了，在 JOURNAL 写明）
- `src/db/types.ts`（手工补表类型）
- 新路由文件与 `src/routes/index.ts` 挂载、`src/config.ts`（`CONTACT_NOTIFY_EMAIL` 可选）、`.env.example`（占位）
- 发信：在 `mail.ts` 旁加一个「联系留言通知」函数，`kind` 留出 `vip_capacity` 以便收费 spec 复用
- 对应测试文件、本 JOURNAL

不碰：其它路由、现有跨域配置对其它路由的行为、部署脚本、前端。

## 约束

1. 不新增 npm 依赖。
2. 长度与必填按 spec；前后空白去掉后为空算缺失。成功 201 `{ok:true}`；校验失败 422 `VALIDATION_FAILED`（沿用仓内现有错误信封）。
3. 同一 IP 每小时 5 次，超过 429；用仓内已有的 `express-rate-limit` 写法。
4. 跨域只放行 `https://meetpr.cn`、`https://www.meetpr.cn`，预检允许 `content-type`；其它来源不给跨域头。
5. 没配 `CONTACT_NOTIFY_EMAIL` 时只存库、不发信、启动不报错。发信失败只记日志（不含表单内容），接口仍 201。
6. 日志里不出现称呼、联系方式、留言。
7. 迁移只加表，不改不删存量行。

## 验收（主持方逐项收货）

- spec 验收清单最后一条「后端：…」全部；以及「提交联系表单：库里多一行 `site_contact`…同一 IP 一小时第 6 次被拒」中属于后端的部分（用 supertest 和假发信函数证明）。
- `pnpm typecheck`、`pnpm lint`、`pnpm format:check` 通过；全量测试与基线对比无新增失败（基线失败多是沙箱禁止监听端口，按 `2026-11-30-app-domain-cutover.md` 的做法对比用例名）。

## 测试 seam

supertest 打 `POST /public/contact-requests`：校验、限频、跨域预检（允许与拒绝各一）、发信失败仍 201、没配收件地址只存库；发信函数注入假 `fetchImpl`。迁移用带存量行的库单独验（做不到就在 JOURNAL 写明原因）。逐行为先红后绿，红的输出记进 JOURNAL。

## 交付记录

基线为 `feat/073-contact-requests` 的 `770dc04`。本地 `origin/staging` 的最后一项迁移为 0092，`origin/feat/072-report-unbind-suspend` 的 `a9a5999` 已占用 0093，本卡使用 0094。改动留在工作区，待主持方收货。

### 变更文件（11 个）

- `db/migrations/0094-contact-requests.sql`、`src/db/types.ts`：新增联系表与 Kysely 类型，保留 `vip_capacity`。
- `src/routes/contact-requests.ts`、`src/routes/index.ts`、`src/app.ts`：挂载匿名 POST，处理校验、每 IP 每小时 5 次限频和官网两个来源的预检。全局 CORS 会提前响应 OPTIONS，故在 `app.ts` 接入精确匹配，仅联系 POST、OPTIONS 走专用策略。
- `src/services/mail.ts`、`src/config.ts`、`.env.example`：复用 Resend。按库内时间发送纯文本通知；收件地址缺省或留空时只存库。投递失败保留留言，日志仅记事件和记录 ID。
- `tests/contact-requests.test.ts`、`tests/services/mail.test.ts`：覆盖迁移、真实 Express 中间件及邮件请求体。
- `docs/journal/2026-12-04-073-contact-requests-A.md`：本卡交付记录。

### 红绿证据

| 行为                 | 红测观察                                                                                     | 绿测观察                                                                                                 |
| -------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| 只加联系表           | 读 0094 报 `ENOENT`                                                                          | pg-mem 先建 3 条用户记录，迁移后逐列比对相同，新表 0 行，可写入 `vip_capacity`                           |
| 匿名入库、未配收件人 | 期望 201，实得 404                                                                           | 201 `{"ok":true}`，仅 1 条 `site_contact`；称呼和联系方式已去空白，空留言为 NULL，投递 0 次              |
| 字段校验             | 7 种无效输入实得 201 或 500                                                                  | 均为 422 `VALIDATION_FAILED`，入库 0 行；截去两端空白后的 30/60/500 边界可提交                           |
| 分 IP 限频           | 同 IP 第 6 次实得 201                                                                        | 前 5 次 201，第 6 次 429，窗口 3600 秒，另一个 IP 仍为 201                                               |
| 跨域                 | 两个官网来源缺少允许头；全局通配时给其它来源返回了跨域头                                     | 两个官网来源可预检并 POST，预检放行 `content-type`；其它来源的预检和 POST 均无跨域头                     |
| 发信                 | 发信函数不存在；接入前配置收件地址仍投递 0 次                                                | 注入假 fetch 后两个 kind 均可发信；一次匿名提交向配置地址投递 1 次，邮件含称呼、联系方式、留言、库内时间 |
| 通知失败             | 假通道抛错时实得 500；缺发件配置时无失败日志                                                 | 两种情况均保留 1 行、返回 201，记失败事件且无表单值                                                      |
| 日志隐私             | 畸形 JSON、写库失败均曾把测试称呼带入错误日志                                                | 分别返回 422、500，日志无三项表单值                                                                      |
| 定向返修             | 5 次 HTTP 426 后首个 HTTPS 提交实得 429；同路径 GET 误获官网许可；全空白收件配置触发配置错误 | HTTPS 首次提交 201、响应策略为 `5;w=3600`；GET 沿用全局策略；空白配置可启动且投递 0 次                   |

Supertest 使用进程内双工连接，实际走 Node HTTP 解析器和 `createApp`，无需监听端口。限频沿用仓内 express-rate-limit 默认内存计数，配额按服务进程维护。

### 验证结果

- typecheck：通过，0 个类型错误。
- lint：通过，0 个错误，0 个警告。
- format:check：通过，0 个文件格式不符。
- test：1757 通过、566 失败、6 跳过。基线为 1733 通过、566 失败、6 跳过。本卡新增 24 例全部通过；按文件名和完整用例名归一化随机 UUID 比对，新增失败 0、消失失败 0。两次均为 41 个文件的 566 例受监听端口限制。
- build：通过，0 个编译错误。
- Standards：两项初审意见涉及限频顺序、Retry-After 断言的时钟容差，定向复审剩余 0 项。
- Spec：两项初审意见涉及限频顺序、同路径 GET/HEAD 的 CORS 范围，定向复审剩余 0 项。

### 待确认事项

产品与接口无待决问题。原生 PostgreSQL 存量迁移仍待独立复验：本机在临时目录初始化 PostgreSQL 17 时，沙箱拒绝 `shmget`，未能启动隔离实例。带 3 条存量记录的 pg-mem 验证已通过。真实环境迁移、部署均未执行。

### 主持方收货（2026-12-04）

- 亲读全量 diff；本机（可监听端口）跑 typecheck、lint、format:check 通过，全量 202 个文件 2323 通过、6 跳过、0 失败。
- 已知小项，随收费 spec 改发信函数时一起改：通知邮件里的时间是 UTC ISO 字符串，改成上海时间的「YYYY-MM-DD HH:mm」。
- 原生 PostgreSQL 上的迁移复验放在部署前做。
