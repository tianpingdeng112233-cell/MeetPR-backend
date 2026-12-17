# 2026-12-17 安全评估后端留痕与处置

[任务卡](CARD-2026-12-17-security-assessment-hardening.md) · T2 · `feat/security-assessment-hardening` · 本地 `HEAD = origin/staging = df2d2ee`。据 [国内迁移账本](../../db/MIGRATIONS-APPLIED.md)，0106 已应用。本卡只改本地工作树，未提交、推送、执行远端迁移、部署或访问生产数据。以下事实限定在本次代码和本地验证范围内。

## 六项交付

1. [操作日志中间件](../../src/middleware/operation-log.ts)覆盖注册、登录成败、刷新、重置密码及已鉴权的 POST、PUT、PATCH、DELETE，含改密、注销、管理员操作。邮箱、手机号、教练短信、第三方登录和独立点评账号分别在鉴权后提供身份，失败登录不关联用户。操作类型使用方法与路由模板，具体路径去掉查询串。平台和版本读取 `X-App-Platform`、`X-App-Version`，兼容 `X-MeetPR-Platform`、`X-MeetPR-Version`，缺失时为空。访问日志仅序列化必要字段，登录成功日志及访问日志可以用请求号与表核对。权限判断仍只用原鉴权逻辑。
2. [过滤服务](../../src/services/content-filter.ts)在聊天、教练反馈、视频标记、昵称命中时记录首个命中词条 ID、位置、用户、请求号与时间。注册前无用户 ID。冷启动读失败逐次记录放行，刷新失败时沿用旧词表，旧表命中照常拦截，其余逐次记录放行。正常空词表不产生故障记录。
3. [教练短信注册](../../src/routes/auth/coach-signup.ts)的 `displayName`、[学员绑定](../../src/routes/bind-requests.ts)的 `display_name` 和[点评账号改昵称](../../src/routes/coach-reviews.ts)的 `nickname` 共用过滤服务，拦截返回 422 和 `CONTENT_BLOCKED`。核对 [CONTEXT](../../CONTEXT.md) 及写入点，主账号没有独立的自助改昵称接口。教练修改学员私有备注的接口不改，不回扫历史昵称。
4. [停用和恢复](../../src/routes/admin.ts)、[聊天和反馈举报](../../src/routes/admin-content-reports.ts)、[公开点评举报](../../src/routes/admin-coach-review-reports.ts)在原事务中追加处置历史。记录管理员、目标账号、动作、可选理由、时间、请求号及相应举报 ID 或点评 ID。保留 `suspended_at/by`，重复停用或恢复不虚构状态变更。举报决定覆盖保留、逻辑删除及聊天举报关闭。没有实现物理删除媒体。
5. [按用户导出](../../scripts/export-user-records.ts)强制显式传入数据库变量名、用户唯一标识、含时区的起止时间、操作者和输出目录。邮箱忽略大小写，手机号精确匹配，同号多账号拒绝猜选。使用可重复读的只读事务，输出单个带操作者和 UTC 时间的 0600 JSON 文件，不覆盖已有文件。账号为当前快照，绑定按提交时间，消息与反馈按发送时间，举报按提交时间，操作和处置按发生时间，均左闭右开。包含双方消息、附件对象键和举报项目引用，不下载媒体、导出凭证或拼接独立点评账号。已注销账号可按 UUID 查尚存操作或处置，不能恢复已级联删除的资料。
6. [依法调取](../runbooks/lawful-data-request.md)和[有害信息处置](../runbooks/harmful-content-handling.md)给出受理核验、导出复核、交付保全、巡查、删除、停用、恢复、报送和结案步骤。调取 2 小时内确认、24 小时内答复进度以及每 4 小时巡查是本次拟定的内部目标，需负责人落实。举报 24 小时内处理按任务卡执行。逐项对照 11 个 API 的挂载与路由，验证相对链接和 CLI 缺参退出，后台行为由 admin、content-reports、coach-reviews 等 HTTP 测试覆盖。未作真实机关交付演练。

## 部署前核查和留存

- [0107-security-assessment-hardening.sql](../../db/migrations/0107-security-assessment-hardening.sql) 与 [Kysely 类型](../../src/db/types.ts)新增三张表。事务内只有 3 条 CREATE TABLE 与 6 条 CREATE INDEX，无旧表变更或存量 DML。留存不少于 180 天，清理策略另定，按六个自然月和 180 天较长者执行。未设自动删除，审计表不引用用户、词条或举报外键。先应用 0107 再发布代码，回退应用保留表和记录，后续移除须经审批及备份再走新迁移。未核实远端在途迁移占号。
- [地址来源](../../src/middleware/operation-log.ts)沿用 Express 的 `req.ip` 和 `TRUST_PROXY` 跳数。仅信任代理时接受 `CLIENT_PORT_HEADERS`，配置为逗号分隔的优先级列表，默认依次检查 `X-Forwarded-Client-Port`、`X-Client-Port`、`RemoteIp-Port`，只接受单个十进制 1–65535 值并标记 `header`。无可用值则取 socket 对端端口并标记 `proxy`，无端口时为空。
- David 需核实 SLB 监听器是否附加客户端源端口、实际头名与格式、是否覆盖外部同名头、SAE 是否透传、各入口跳数和直连限制。用受控请求对照边缘记录、`X-Forwarded-For` 和入库结果。不能由候选头名推断线上已得到客户端端口。另核实 SLS 保存期和每实例新增最多 2 个审计连接的数据库容量。
- 操作日志与过滤记录由[单独的限时连接池](../../src/server.ts)异步写入，连接、语句超时各 1 秒。写入失败记 `user_operation_log_failed` 或 `content_filter_event_failed`，无持久化重试，故障或进程退出可能漏记。处置历史与处置业务同事务。提前断连记 499，仅说明连接状态。鉴权尚未完成就断连时不再进入受保护的写入处理。
- 未改学员注册方式、媒体机审、隐私政策、App、SLS 配置，未回填历史日志。未验证生产端口真实性、历史留存时长或实际值班执行情况。

## 先红后绿的证据

| 测试入口                                                                                                                | 首次失败及修复后观察                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/auth/email-signup-verification.test.ts`、`tests/auth/coach-self-signup.test.ts`                                  | 邮箱登录先报操作表不存在，短信登录预期 2 条实际 0 条。接线后成功、失败各一条，失败 ID 为空。验证代理链选址、配置端口 54321、回退端口 42001 与请求号关联                            |
| `tests/security-assessment.test.ts`、`tests/me-delete.test.ts`、`tests/me.test.ts`、`tests/auth/email-recovery.test.ts` | 操作表缺失后加载 0107，消息、上传、举报、停用每请求一条，注入日志写入异常主请求仍为 204。嵌套路由初次含真实 UUID，修复后为模板。补验邮箱重置、改密与注销                           |
| `tests/content-reports.test.ts`、`tests/feedback-post.test.ts`、`tests/video-markers.test.ts`                           | 命中事件表起初不存在。冷启动失败时 2 次放行原有 0 条，修复后 2 条。刷新失败后旧词表仍拦截，放行原有 0 条，修复后 1 条，恢复后不再误记。命中只含词条 ID                             |
| `tests/auth/coach-self-signup.test.ts`、`tests/bind-requests.test.ts`、`tests/coach-reviews.test.ts`                    | 合法注册、绑定、修改昵称请求含违禁词时原为 201、201、200，修复后均为 422。重试合规注册和绑定成功，原点评昵称保留                                                                   |
| `tests/security-assessment.test.ts`、`tests/coach-reviews.test.ts`                                                      | 原举报决定拒绝理由字段，点评处置缺表。修复后停用、恢复、删除各一条，重复请求不重复追加，点评保留和删除各一条，另验管理员词表增删                                                   |
| `tests/scripts/export-user-records.test.ts`                                                                             | 起初脚本不存在，接入校验后 3 种选择器均未生成文件。完成后六类数据、时间和用户隔离、同号拒绝、重复参数、权限和文件名测试通过。实跑 CLI 缺少 `--database-url-env` 退出 1，无输出文件 |

## Standards

独立只读初审及两次定向复审已收敛。首轮指出超长请求号、过滤记录写入阻塞和断连漏记。4000 字符请求号改为有界关联 ID，模拟插入挂起从无响应变为 422，更新后断连从 0 条变为一条 499。复审发现鉴权中断仍会改写时区，加守卫后保留原时区。点评鉴权断连分支只做了静态复核。仓库未配置 `docs/agents/issue-tracker.md`，本次按本地 review-loop 审查。如需启用 tracker 流程，请运行 `$setup-matt-pocock-skills`。

## Spec

独立只读初审及两次定向复审已收敛。修复断连两种时序和旧词表刷新失败后放行漏记。六项均有本地验证，生产前提见上文。

## 最终验证

离线核对依赖，使用干净的进程环境和本地 pg-mem 测试库。未读取或输出环境文件或真实凭证。测试共新增 19 项。

| 命令或范围                                                                   | 结果                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 改前 `npm test`                                                              | 2713 项中 2132 通过、568 失败、13 跳过，42 个文件失败，563 个运行时错误                                                                                                                                  |
| 改后原样 `npm test`                                                          | 2732 项中 2151 通过、568 失败、13 跳过，42 个文件失败，563 个运行时错误。两轮均有 `listen EPERM`，对可提取的 566 条 FAIL 标题归一化随机 UUID 后差异 0。原命令退出 1                                      |
| 临时配置 `npm test -- --config "$T/local.mjs" --minWorkers=1 --maxWorkers=3` | 2732 项中 2719 通过、0 失败、13 跳过。232 个文件通过、4 个跳过。临时配置仅将需监听的 Supertest 和 WebSocket 传输替换为仓内 `tests/helpers/supertest.ts` 与 Node `duplexPair`，不改仓内 Vitest 配置和断言 |
| 同一进程内传输复跑全部改动测试文件                                           | 13 个文件，226/226 通过，其中安全评估与导出两个专项文件在默认传输下也通过 15/15                                                                                                                          |
| `npm run typecheck`、`npm run lint`、`npm run build`                         | 均退出 0。仓库 ESLint 默认忽略 scripts，导出脚本经测试导入参与类型检查                                                                                                                                   |
| `npm run format:check`、`git diff --check`                                   | 均通过。格式检查排除了环境文件和原有任务卡，未更改任务卡                                                                                                                                                 |
| 迁移与文档                                                                   | 0107 在 pg-mem 执行通过。单独检查语句类型、回退说明、流程相对链接及 API 路径。未验证真实 TCP 和原生 PostgreSQL 17，沙箱拒绝 initdb 的共享内存调用                                                        |

pg-mem 不支持只读可重复读事务语法，测试适配层改写为 BEGIN。其查询规划器对已结案举报错误使用仅包含未结案记录的部分索引，导出测试在自己的内存库移除该索引后再查已结案数据。生产 SQL 保留原索引和只读事务，原生库的权限、锁等待和事务隔离效果仍待实测。未运行条件跳过的 13 项。

## 可直接写进安全评估报告的事实清单

以下说明代码和书面流程已具备的能力，不能据此声称已部署、已实际留存满六个月或已通过主管部门评估。

1. 后端支持记录注册、登录成败、令牌刷新、密码变更、注销和已鉴权写操作，操作表不保存请求体，访问日志可按请求号关联。证据见 `src/middleware/operation-log.ts`、`src/app.ts`。
2. 后端按代理信任配置提取来源地址，并区分请求头提供的端口和回退的代理连接端口。证据见 `src/config.ts`、`src/middleware/operation-log.ts`。
3. 操作日志无自动删除机制，留存流程要求不少于六个自然月且不少于 180 天。证据见 `db/migrations/0107-security-assessment-hardening.sql`、`docs/runbooks/lawful-data-request.md`。
4. 聊天、教练反馈、视频标记和昵称过滤命中记录词条 ID，不存拦截原文，词表读取失败期间的放行逐次记录。证据见 `src/services/content-filter.ts`、`src/services/snapshot-cache.ts`。
5. 教练注册、学员绑定和点评账号修改昵称共用违禁词过滤，命中返回 `CONTENT_BLOCKED`。证据见 `src/routes/auth/coach-signup.ts`、`src/routes/bind-requests.ts`、`src/routes/coach-reviews.ts`。
6. 停用、恢复和举报处置在业务事务中追加操作人、对象、动作、时间和可选理由。证据见 `src/routes/admin.ts`、`src/routes/admin-content-reports.ts`、`src/routes/admin-coach-review-reports.ts`。
7. 只读脚本可以按主账号及指定时间范围导出注册信息、绑定、操作、聊天与附件对象键、教练反馈、举报与处置记录。证据见 `scripts/export-user-records.ts`。
8. 书面流程明确依法调取的核验与交付步骤，以及安全管理负责人在 24 小时内处理举报、保全记录和向主管部门报告的职责。证据见 `docs/runbooks/lawful-data-request.md`、`docs/runbooks/harmful-content-handling.md`。
