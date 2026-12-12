# 国内邮件迁至杭州 DirectMail

本卡实现国内 SAE 的发信开关。上线切换需部署本卡代码并显式设置 `MAIL_PROVIDER=aliyun`。Global 沿用默认的 Resend。

## 选用 SMTP 的依据

- 《SingleSendMail - 发送单条邮件》说明附件参数仅供新版 SDK 使用，手工签名调用无法发送附件。《规格清单》明确支持 SMTP 附件，整封编码后的邮件上限为 15 MB。App 允许最多三张、每张 2 MiB，编码后约 8.3 MiB，正文与 MIME 头仍有余量。[API 文档](https://help.aliyun.com/zh/direct-mail/api-dm-2015-11-23-singlesendmail/) · [规格清单](https://help.aliyun.com/zh/direct-mail/product-overview/limits)
- 《SMTP 服务地址》《使用 SMTP 发送邮件》《回信地址相关问题》支持杭州端点、发信地址专属密码及逐封指定回信地址。固定使用 `smtpdm.aliyun.com:465` 隐式 TLS。采用 Nodemailer 10.6.6 处理 SMTP 认证、文本与 HTML 的 multipart 编码、二进制截图及 Reply-To。[端点](https://help.aliyun.com/zh/direct-mail/smtp-endpoints) · [SMTP 发信](https://help.aliyun.com/zh/direct-mail/user-guide/send-emails-using-smtp) · [回信地址](https://help.aliyun.com/zh/direct-mail/faqs-about-receiving-replies) · [Nodemailer 发布记录](https://github.com/nodemailer/nodemailer/releases/tag/v10.6.6)

## David 的开通步骤

1. 进入阿里云邮件推送控制台，开通服务并选择华东 1（杭州）。在「发信域名」添加专用子域 `notify.meetpr.cn`，根域 `meetpr.cn` 的企业邮箱继续负责接收 `support@meetpr.cn` 的邮件。
2. 在 `meetpr.cn` 的权威 DNS 按控制台逐项复制记录。主机记录 `mail` 添加 SPF TXT 与 MX，MX 的目标和优先级使用杭州控制台给出的值。为 `<selector>._domainkey.mail` 添加 DKIM TXT，为 `_dmarc.mail` 添加 DMARC TXT。若显示所有权校验，另加控制台指定的验证 TXT。记录生效后回控制台点击验证，确认各项通过。所有操作限于子域。[设置发信域名](https://help.aliyun.com/zh/direct-mail/user-guide/how-to-configure-sending-domain-names)
3. 在「发信地址」新建触发邮件地址 `no-reply@notify.meetpr.cn`，为该地址设置独立 SMTP 密码并保存到 Bitwarden。运行时只用这一个发信身份，无需创建 RAM 用户或授予 AccessKey 权限。[设置发信地址](https://help.aliyun.com/zh/direct-mail/user-guide/setup-sender-addresses)
4. 在国内 SAE 的新应用版本一次性配置 `MAIL_PROVIDER=aliyun`、`EMAIL_FROM=no-reply@notify.meetpr.cn`，通过运行时密钥注入 `ALIYUN_MAIL_SMTP_PASSWORD`。核对 `FEEDBACK_NOTIFY_EMAIL=support@meetpr.cn` 与现有联系、举报通知地址。确认 SAE 出站能访问杭州 SMTP 的 TCP 465。README 的 Outbound mail 表列出两个新变量和发信地址要求。
5. 切换后以测试账号验证注册验证码、反馈双图到达，以及回复收件人为该测试账号。SMTP 失败沿用各业务自身的处理路径，国内实例不会回退到 Resend。

## 验证

- 红：在原代码上运行邮件和配置测试，新增的 5 项失败，原有 47 项通过。两项发送测试覆盖注册验证码及带 PNG、JPEG 双截图的反馈，三个配置用例覆盖缺少密码、缺少发件人、开启注册验证和教练入驻。独立审查时再添 SMTP 失败用例，原始错误暴露给调用方时先红，改为固定错误后转绿。
- 绿：`pnpm exec vitest run tests/services/mail.test.ts tests/unit/config.test.ts` 共 53/53 通过。用 Nodemailer 离线 stream transport 另验实际 MIME 的 mixed/alternative 结构、两种正文、Reply-To、两个附件文件名、类型与编码。全程使用合成数据，无真实投递。
- `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` 均通过。沙箱阻止 npm 下载，原有依赖来自相同锁文件的本地 worktree。Nodemailer 使用官方 v10.6.6 标签的源码本地构建验证，锁文件固定 npm 发布包摘要；已验证 frozen lockfile 一致性，联网安装发布包尚待常规 CI 验证。
- `pnpm test` 基线为 1993 通过、581 失败、6 跳过；最终为 **1999 通过、581 失败、6 跳过**。两次均有 576 个 Supertest 用例无法取得监听端口，另有 5 个用例直接报本地监听 EPERM。失败项与基线一致，未出现超时。全量绿灯仍需允许监听本地端口的环境。
- Standards 审查后，三个 auth 配置类型共用 MailConfig。Spec 审查后，在 SMTP 边界屏蔽服务器错误原文，保留业务层的原有失败处理。路由仅调整凭证检查与传参，接口、邮件文案、数据库与 Global 部署配置均沿用原实现。

## 2026-12-12 上线结果

发信子域实际改用 `notify.meetpr.cn`：`mail.meetpr.cn` 已被企业邮箱网页登录的 CNAME 占用，CNAME 不能与 TXT/MX 并存。四条 DNS 验证通过，本机 SMTP 测试信与线上「忘记密码」验证码均已送达。详见 `db/MIGRATIONS-APPLIED.md` 2026-12-12 条。
