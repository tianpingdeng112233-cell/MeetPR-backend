# 卡：安全评估所需的后端留痕与处置能力（国内生产）

先读 CONTEXT.md、AGENTS.md。工作树：本目录，分支 `feat/security-assessment-hardening`（基于 origin/staging，staging = 国内生产）。T2：新表 + 迁移。你不 commit、不 push；不读不打印 `.env`；不连任何远端库。

## 背景

OPPO 人工审核 2026-12-17 以「需提供《安全评估报告》及全国互联网安全管理服务平台『通过』截图」驳回了安卓包（应用含学员与教练一对一聊天）。公司决定按《具有舆论属性或社会动员能力的互联网信息服务安全评估规定》第五条如实做自评估并提交公安平台。对照代码现状（只读核查结论，证据在本卡末尾），有几项法定留痕做不到，报告没法如实写「已具备」。本卡把它们补上。David 已定：学员只用邮箱注册（不加手机号）；图片视频不做机器审核（举报 + 人工处置）。

## 要做（六件）

1. **用户操作日志入库，留存不少于 6 个月。** 新表（名字按仓规，下称 `user_operation_logs`）：`id`、`user_id`（可空，登录失败时为空）、`role`、`op_type`、`occurred_at`、`src_ip`、`src_port`、`dest_host`、`dest_path`、`http_method`、`status_code`、`user_agent`、`app_platform`、`app_version`、`request_id`。写入时机：
   - 登录成功与失败、刷新令牌、注册、改密码、注销账号（学员邮箱路径与教练短信路径都要，包括现在被排除在访问日志之外的教练短信注册登录）；
   - 所有已鉴权的写操作（POST/PUT/PATCH/DELETE），`op_type` 取稳定的枚举或路由模板（如 `message.send`、`attachment.upload`、`feedback.post`、`report.submit`、`bind.request`、`profile.update`），不要存请求体；
   - 管理端操作（停用、恢复、举报处置、词表增删）。
     真实来源地址：服务在阿里云 SLB/SAE 之后，按 `TRUST_PROXY` 现有约定取 `X-Forwarded-For` 的客户端地址；来源端口优先取代理附加的请求头（做成可配置的头名列表，默认含 `X-Forwarded-Client-Port`、`X-Client-Port`、`RemoteIp-Port` 这类常见写法，取不到则记代理连接端口并在该行标记 `src_port_source='proxy'`）。写日志失败不得影响主请求（记错误日志即可）。不做自动删除；在迁移注释和 runbook 里写明「留存不少于 180 天，清理策略另定」。
     同时让 stdout 访问日志带上 `userId`（已鉴权时）和 `reqId`，登录成功行带 `reqId`，便于与表对照。
2. **违禁词命中留记录。** 新表记录：`user_id`、命中位置（chat / feedback / marker / nickname）、命中的词条 id 或词本身、时间、`request_id`；**不保存被拦截的原文**。词表读取失败时仍然放行的现有行为保留，但每次放行都要写一条 `filter_unavailable` 记录。
3. **昵称过违禁词。** 教练注册昵称、学员绑定时填的昵称、之后修改昵称的接口，都走同一个过滤；命中返回现有的 `CONTENT_BLOCKED` 语义。存量昵称不回扫。
4. **账号处置留历史。** 新表记录每次停用、恢复、管理员删除内容（举报处置）的：操作人、对象、动作、理由（可空）、时间。现有 `suspended_at/by` 字段保留，新表只追加。
5. **按用户调取数据的脚本。** `scripts/export-user-records.ts`（风格照现有 scripts）：输入用户 id 或邮箱/手机号与时间范围，导出到指定目录：账号注册信息、绑定关系、操作日志、聊天消息（文字、发送时间、附件对象键）、教练反馈、举报与处置记录。只读；必须显式传 `--database-url-env <变量名>`，默认拒绝运行；输出文件名含导出时间与操作者参数。配单测（用测试库）。
6. **两份书面流程（Markdown，放 `docs/runbooks/`）。** `lawful-data-request.md`：网信/公安依法调取时谁受理、核验什么手续、用上面的脚本导出什么、多久内响应、留什么记录；`harmful-content-handling.md`：违法有害信息的发现渠道（违禁词拦截、用户举报、主动巡查）、处置动作（删除内容、停用账号、保存记录、向主管部门报告）、时限（举报 24 小时内处理）、负责人为安全管理负责人。写成可执行的步骤，不写空话；涉及的后台入口和脚本用真实路径。

## 迁移

一个新迁移（0106 之后的下一个号），只新建表与索引，不改存量表、不动存量数据；带回滚说明。更新 `src/db/types.ts`。

## 测试 seam（先红后绿）

- 登录成功/失败、发消息、上传、提交举报、管理员停用，各断言写入一条操作日志且字段正确（含从 `X-Forwarded-For` 取到的地址、从配置头取到的端口、取不到端口时的标记）。
- 写日志抛错时主请求仍成功。
- 违禁词命中写记录且不含原文；词表不可用时写 `filter_unavailable`。
- 三处昵称入口命中违禁词被拒。
- 停用、恢复、举报处置各写一条处置历史。
- 导出脚本：未传 `--database-url-env` 拒绝运行；传了能导出预期文件且内容覆盖六类数据。
- 全量 `npm test`、typecheck、lint、build。

## 验收清单

- [ ] 六件事逐项有测试、有实现；新表字段与上面一致。
- [ ] 迁移只建新表；回滚说明在文件末尾。
- [ ] 两份 runbook 步骤可执行，路径真实。
- [ ] JOURNAL `docs/journal/2026-12-17-security-assessment-hardening.md`：改了什么、端口来源的实际取法与你对 SLB 头的判断（哪些需要 David 在控制台确认）、未做项。
- [ ] 最后给一段「可直接写进安全评估报告的事实清单」：每项能力一句话 + 证据路径，只写真实已实现的。

## Out of Scope

学员手机号实名；图片视频机器审核；SLS 日志保存期配置（控制台，David 做）；隐私政策文字（Claude 另改）；App 端改动。

## 现状证据（只读核查，origin/staging@8b3c24d）

访问日志 pino-http 到 stdout，无账号 id，地址端口是代理的（`src/app.ts:133-138`、`src/middleware/rateLimit.ts:16-18`）；登录只打一行 `auth_login_success`（`src/routes/auth/index.ts:391`、`global.ts:688-691`）；教练短信注册登录被排除在访问日志外（`src/app.ts:136`）；`sessions` 表无 IP/UA；违禁词命中 422 不留记录、词表不可用时放行（`src/services/content-filter.ts:7-28`）；昵称不过滤（`src/routes/auth/coach-signup.ts:146`、`src/handlers/bind-requests.ts:147`）；停用只有 `suspended_at/by`（`src/routes/admin.ts:72-114`）；无按用户导出脚本。
