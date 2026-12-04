# 2026-12-04 · 收费与付款 · 卡 A 后端（backend 076）

> 先读仓根 `CONTEXT.md`、`AGENTS.md`、`CLAUDE.md`，再**完整**读 `specs/076-vip-payments/SPEC.md`（与网页 034 共用），以及它依赖的 `specs/074-coach-entitlements/SPEC.md`、`specs/073-contact-requests/SPEC.md`。本卡自包含；本文件同时是本卡的 JOURNAL，交付记录追加在文末「交付记录」节。
> 级别 T3（真金白银）：不 commit、不 push、不合并、不部署；改动留在工作区，由主持方收货后提交。不连任何真实支付渠道，不打开任何开关，迁移不应用到真实环境。

## 基线

`origin/staging` 已含 073（`contact_requests`、`sendContactRequestNotification`，迁移 0094）和 074（`coach_entitlements`、`resolveEntitlement`、`changeEntitlement`、`nextCalendarMonth`、`COACH_BILLING_ENFORCED`，迁移 0095）。075（自助注册）在另一个分支，已占用 0096。

## 目标

spec「跨仓 wire 契约」与「后端（076）」全部：三张表与迁移、`coach_entitlement_events.kind` 扩展、报价与有效期纯函数、报价/下单/查单接口、微信支付 APIv3 Native 与支付宝电脑网站支付两个渠道客户端（下单、通知验签与解密、主动查单、关单）、两个通知地址、到账事务（幂等、金额与商户核对、写权益与事件、优惠码计次）、过期关单、`PAYMENT_PROVIDER` 与 stub 渠道（含非生产的模拟到账接口、生产环境 stub 与 `COACH_BILLING_ENFORCED` 同开时启动失败）、50 人以上接口（复用 073 的表与发信）、付款记录接口、管理端优惠码与订单（含标记退款）。

## 约束

1. 迁移号 **0097**（0093=072、0094=073、0095=074、0096=075），开工核实。只加表、加约束允许值，不改不删存量行。
2. 金额一律整数分；报价与有效期计算是纯函数，前端只显示后端算的数。抵扣、打折的四舍五入规则在 JOURNAL 写清楚并有测试。
3. 渠道实现参照两家官方公开文档（微信支付 APIv3：Native 下单、回调通知验签与 AEAD_AES_256_GCM 解密、查单、关单；支付宝：`alipay.trade.page.pay`、异步通知 RSA2 验签、`alipay.trade.query`、`alipay.trade.close`），在 JOURNAL 写明依据的文档和签名方式。不新增 npm 依赖，签名验签用 `node:crypto`，HTTP 用注入的 `fetchImpl`（参照 `src/services/mail.ts`、`src/services/sms.ts` 的写法）。
4. 所有商户参数走环境变量（名字按 spec 列的项自定，写进 `.env.example` 占位并在 `config.ts` 校验：`PAYMENT_PROVIDER=live` 时必填）；仓库和测试里不出现任何真实密钥，测试用自己生成的测试密钥对。
5. 通知接口按渠道要求的应答格式返回；验签失败、金额不符不到账；同一通知重复只到账一次；已关闭订单收到已付通知照样到账并记告警日志。日志不打渠道原始报文里的用户标识和任何密钥。
6. 到账事务里锁教练行，用 074 的 `changeEntitlement` 写权益、记 `payment` 事件（备注订单号）；不绕过它直接改表。
7. 不动 074 的拦截逻辑和已有接口的返回形状（只新增）。

## 验收（主持方逐项收货）

spec 验收清单里属于后端的：抵扣与有效期表格测试（含 11/18→12/3 例子、月末、跨年、优惠码叠加升档、四舍五入）；stub 下开通、续费（有效时顺延、到期与宽限从当天起）、升档、满员场景的报价与到账；优惠码各种拒绝与只在成功后计次；幂等与安全四条；50 人以上；管理端优惠码与标记退款。每条在交付记录里对应测试名或命令输出。`pnpm typecheck`、`pnpm lint`、`pnpm format:check` 通过；全量测试与基线对比无新增失败。

## 测试 seam

按 spec「测试 seam」后端部分：报价与有效期纯函数表格测试为主；supertest 打报价、下单、查单、两种通知（用测试密钥自签的报文）、优惠码、50 人以上、管理端；渠道客户端注入假 `fetchImpl`。迁移用带存量行的测试库。先红后绿，红的输出记进 JOURNAL。

## 交付记录

### 开工基线与待决报价

- 分支 `feat/076-vip-payments`，起点 `88392e5`；0095 已在本分支，075 卡占用 0096，本卡预留 0097。
- 改动前 `pnpm typecheck`、`pnpm lint`、`pnpm format:check` 均退出 0。`pnpm test` 共 206 个文件，165 通过、41 失败；用例 1797 通过、566 失败、6 跳过。日志含 `listen EPERM`，当前沙箱拒绝测试服务器绑定端口。
- 待 David 决定提前续费后升档的报价。11/18 开通入门版、提前原价续一个月，12/3 升成长版；按 spec 当前期剩余抵扣 124.50 元，另有尚未开始的一期实付 249 元。建议该期实付全额参与抵扣，应付 75.50 元；如总抵扣达到新档月价，保留原权益并交客服处理。现有共识、spec 和定稿示例只给出了单期升档算式。
- 此处是开工记录。实装、红绿测试与逐项验收待报价规则确认后继续。

### 本轮决定

- 预付月份抵扣为暂定产品决定 A，待产品负责人最终确认。已开始的一期按实付及剩余天数折算，尚未开始的旧档付费期按实付全额抵扣。总抵扣达到新档月价时返回 422 `UPGRADE_NEEDS_SUPPORT`，保留原权益。规则集中在 `upgradeCredit`。
- 经核验的收款必须入账。旧单已被替代、同笔购买权益已经发放或原报价已无法履约时，订单记 paid，needs_refund=true，保留付款时间及渠道流水、告警，跳过权益发放和优惠码核销。管理端优先列出待退款订单，客服原路退款后标记 refunded。

### 后端实现与联调约定

- 金额全程用整数分。每个已开始的旧档付费期按剩余天数比例四舍五入到分，预付整期按实付。折扣沿用定稿 `calc()` 的顺序，先扣旧档抵扣，再将折扣金额四舍五入到分，应付至少 1 分。例中 ¥324.50 减 99% 得减免 ¥321.26、应付 ¥3.24。日期使用上海付款日及 074 的日历月函数。人工开通缺少付款起始日时，以有效期边界向前推一个日历月，按旧档标价计价；已退款的付款期计零。
- 教练下单不接受客户端金额。订单保存渠道模式、报价时的 VIP 档位和截止日，先持久化商户订单号再调用渠道。单教练同时至多一笔 pending。换单时先查渠道，已付就结算并返回 409 `PAYMENT_ALREADY_RECEIVED`；未付则关单，渠道确认没有该交易时关闭本地订单。新单落库同时标记被替代的旧单。查询、关单异常时保留原订单供重试。
- 常规轮询 `GET /coach/vip/orders/:id`。用户点「已完成付款」时加 `?refresh=true`，主动查 pending 或 closed。过期 pending 即使普通查询也会查渠道并关单。只允许查看自己的订单。付款日期采用签名报文中的成功时间，通知次日到达也按付款日结算。
- 到账事务先锁教练，使用优惠码时再锁该码。按订单号和渠道流水幂等，使用快照核对权益，必要时核对人数、可用抵扣与优惠码剩余次数。报价签发后在订单时限内保留折扣；实际付费且可履约时才核销。最后一次折扣被其他教练抢先核销、人工已发权益、原抵扣款在付款前退款，均保留实收记录并排入人工退款。普通超时关单仍可履约时照常发放。标记退款记录管理员、订单号、备注，客服调权益继续用 074。
- 管理端优惠码字段与库同名，省略 code 时自动生成。订单列表支持 `coach_user_id`、`status`、`offset`，待退款优先。50 人以上咨询复用 073，按教练和上海日历日计数。测试邮件由假传输接收。
- 配置见 `.env.example`。微信以商户私钥对 HTTP 方法、请求目标、时间戳、随机串和原始请求体用 RSA-SHA256 签名，声明平台公钥 ID；成功应答和通知按原始字节验签，成功通知再用 APIv3 密钥做 AES-256-GCM 认证解密，核对商户、应用、订单和人民币分。依据 [Native 开发指引](https://pay.wechatpay.cn/doc/v3/merchant/4012791891)、[支付通知](https://pay.wechatpay.cn/doc/v3/merchant/4012791882)、[公钥模式](https://pay.wechatpay.cn/doc/v3/merchant/4013038816)。
- 支付宝 page.pay 生成签名收银台 URL，query、close 调网关。参数按键排序做 RSA2 签名，通知解码一次，剔除 sign、sign_type 后验签并核对 app_id 和 seller_id。网关查单验签保留响应对象原文。主动查单使用本应用签名及商户订单号，核对收款方或结算明细；缺收款方凭据时保留订单，等有效通知或再次查单。依据 [电脑网站支付](https://opendocs.alipay.com/open/270/105898)、[官方 Node SDK](https://github.com/alipay/alipay-sdk-nodejs-all)、[交易查询字段](https://github.com/alipay/alipay-sdk-java-all/blob/master/v2/src/main/java/com/alipay/api/response/AlipayTradeQueryResponse.java)。
- 0097 仅建新表、索引和扩展事件种类约束。付款、退款保留原交易记录。测试库从带历史的 0095 开始。pg-mem 的匿名 CHECK 命名与 PostgreSQL 不同，fixture 在旧 DDL 中显式写出 PostgreSQL 的默认名字，0097 原样执行。路由 fixture 移除 pg-mem 会误选的部分索引；生产迁移保留单教练 pending 唯一索引。独立临时 PostgreSQL 17 的 initdb 在沙箱内被共享内存权限拒绝（shmget EPERM），本机未验证真实 PostgreSQL 锁竞争。

### 红绿与后端验收

| 后端验收项                                 | 证据（以下为 Vitest 用例名或可检索的前缀）                                                                                                                                                                                                                                                                                               |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 迁移与存量                                 | `preserves existing users, entitlements and events` 对比全部 users、权益、旧事件快照，验证 payment/refund 可写、未知种类被拒。                                                                                                                                                                                                           |
| 原例、预付月、月末、跨年、分舍入           | `quotes the worked upgrade`、`dates %s paid on %s`、`credits the started period`、`rounds a prorated half-cent up`、`keeps a positive net quote`；`does not create an order or disturb existing checkout` 验证 422 和原订单完整。                                                                                                        |
| 试用开通、提前续费、过期或宽限续费、升两档 | `opens from trial`、`renews in advance and credits all unused paid periods once`、`starts renewal on the Shanghai payment day after expiry`。                                                                                                                                                                                            |
| 满员及降档限制                             | `raises a full manual starter limit` 先触发 074 的 student_limit，升档后接受原申请，11 位学员时入门档报价被拒。                                                                                                                                                                                                                          |
| 优惠码有效性与计次                         | `enforces coupon dates, disabling, total uses and per-coach use` 覆盖未开始、过期、停用、总次数、每人一次、99% 折扣、两个待付单在最后一次核销上的顺序。                                                                                                                                                                                  |
| 两种通知、三次幂等、金额及商户、主动查单   | `authenticates raw WeChat notices`、`signs Alipay checkout and rejects altered notifications and merchants`、`credits an actively queried signed Alipay payment`、`verifies signed WeChat query results`；验签或金额不符时订单仍 pending。                                                                                               |
| 关单、迟到到账、待退款优先                 | `authenticates raw WeChat notices` 覆盖过期、关单、告警和仍能发放；`records a verified superseded Alipay charge first`、`actively reconciles a superseded closed order`、`retains a real charge when the purchase was already fulfilled by support`、`preserves a payment for manual refund if the quoted upgrade credit was refunded`。 |
| 配置与权限、日志                           | `defaults to stub and rejects production enforcement`；上面的通知用例检查日志中无测试密钥和付款人标记；`keeps legacy free entitlements and history intact` 检查生产模拟入口 404，主动查单测他人订单 404。                                                                                                                                |
| 我的 VIP、管理端、退款                     | `opens from trial` 验证付款历史；`creates and disables coupons under the admin guard` 验证教练 403、生成与停用、筛单、退款备注、权益保持、074 人工收回。                                                                                                                                                                                 |
| 50 人以上                                  | `stores a capacity request and mails the WeChat and requested seats` 验证 50 人 422、同日第四次 429、落库与通知内容。                                                                                                                                                                                                                    |
| 免费月老教练                               | `keeps legacy free entitlements and history intact`、`opens from a current legacy free month even when an older VIP has expired` 验证读接口、历史及付款前后的状态。网页视觉、浏览器与真钱冒烟由对应阶段验收。                                                                                                                            |

红测实录：报价首次 `Failed to load .../vip/pricing`，日历月 `paymentPeriod is not a function`，迁移 `ENOENT ...0097-vip-payments.sql`，启动配置 `expected undefined to be 'stub'`，教练报价 `expected undefined to be 24900`，管理端及扩容路由 404。后续行为红测还捕获了旧折扣款退款后仍发权益、关单漏验空应答、主动查 closed 没有对账、半分折扣方向、免费月覆盖旧 VIP 的报价种类和请求缺少微信公钥 ID。以上用例已转绿。

自查以 `88392e5` 的工作区差异为准。Standards 核对迁移、DATE、授权和日志；Spec 核对付款日、折扣顺序、人工收款例外和通知应答。按本卡单作业限制在当前会话自查，独立 T3 收货仍由主持方执行。

角色变更补验：`preserves a verified charge for support if the purchaser is no longer a coach` 首次收到 failure，修正后收到 success。回调锁定原购买人的用户行，角色已变时仍保存收款及待退款标志。管理端的退款标记沿用同一把锁。

### 改动文件

- 迁移与配置：`db/migrations/0097-vip-payments.sql`、`src/db/types.ts`、`src/config.ts`、`.env.example`。
- 业务与渠道：`src/services/vip/{pricing,orders,channel,wechat,alipay}.ts`、`src/services/coach-entitlements.ts`。
- HTTP：`src/app.ts`、`src/routes/{index,admin,vip-payments,vip-capacity,admin-vip}.ts`。
- 验证：`tests/vip-payment-routes.test.ts`、`tests/services/{vip-pricing,vip-channels,vip-config}.test.ts`、`tests/migrations/0097-vip-payments.test.ts`、`tests/helpers/{inMemoryRequest,vip-migrations,vip-channels}.ts`，以及本卡。

### 最终验证

| 命令                                               | 开工基线                    | 交付工作区                  |
| -------------------------------------------------- | --------------------------- | --------------------------- |
| `pnpm typecheck`、`pnpm lint`、`pnpm format:check` | 均退出 0                    | 均退出 0                    |
| `pnpm build`                                       | 未跑                        | 退出 0                      |
| 本卡 5 个测试文件                                  | 尚无本卡用例                | 39 通过，0 失败             |
| `pnpm test`                                        | 1797 通过，566 失败，6 跳过 | 1836 通过，566 失败，6 跳过 |

两次全量均为 41 个失败文件、561 个运行时错误。提取 Vitest 的 566 条 FAIL 报告，将测试名内随机生成的 UUID 归一后按名称和出现次数比对，新增 0、消失 0。本机限制监听端口，新增路由用例按 074 的做法在受限时走同一个 Express app 的内存 HTTP 传输；允许监听的 runner 使用 supertest。测试渠道只用注入的假 fetch 与本次进程生成的 RSA 密钥和 AES 密钥。代码、迁移及本卡均留在工作区，HEAD 为 `88392e5`。

### 返修 1

- 主持方验收发现，有效 VIP 提前续费可以选择低档，到账时会立即降低人数上限。暂定规则（待产品负责人确认）集中在 `pricing.ts` 的 `renewalTierLocked`。上海日历的有效期最后一天仍锁档，降档报价、下单均返回 422 `RENEW_TIER_LOCKED`；有效期内升档沿用 upgrade。到期次日（含宽限期）起，可以选容得下已绑定学员的任一公开档。
- `locks an active %s renewal` 覆盖普通档和定制档、到期前和到期当天；`allows a lower renewal tier after expiry` 覆盖宽限期内外以及 10 / 11 位学员的边界。满员用例同步验证，有效期内的降档错误优先于人数校验。
- `rejects active downgrades at quote and checkout` 红测实录为报价 200、下单 201。转绿后，两接口均为 422，原同档 pending 订单继续可付。1 月 15 日续费的成长版保留 25 人上限，截止日从 1 月 31 日顺延至 2 月 28 日。`starts a lower-tier renewal on the Shanghai payment day after expiry` 验证到期后实际降至入门版，从付款日重新起算。
- 到账事务复用同一判断，以渠道付款日判定。若修复前签发的低档订单在原有效期内已收款，沿用既定人工退款流程。`records a paid downgrade order issued before the renewal lock` 红测为 `needsRefund:false`，修后记为 paid 并进入退款队列，原档位、人数和截止日均保留。
- 验证结果：`pnpm typecheck`、`pnpm lint`、`pnpm format:check` 通过。本卡 5 个文件共 46 项通过，较首轮增加 7 项。`pnpm test` 返修前为 1836 通过、566 失败、6 跳过；返修后为 1843 通过、566 失败、6 跳过。对测试名中的随机 UUID 归一后，566 项失败逐项一致，新增失败 0。

### 主持方收货（2026-12-04）

- 亲读 `services/vip/pricing.ts` 全文与 `orders.ts` 的已付期数链路、到账写权益部分：金额全程整数分；升档抵扣按实付金额与天数；优惠码打折后应付不低于 1 分；到账在付款当天按上海日历算有效期。
- 返修 1：有效期内续费只能同档（低档 422 `RENEW_TIER_LOCKED`），到期后（含宽限）才能换档。两条临时规则（提前续费后升档的抵扣、有效期内锁档）待 David 确认，均集中在 `pricing.ts`。
- 本机（可监听端口）：typecheck、lint、format:check 通过；全量 211 个文件 2409 通过、6 跳过、0 失败。
- 原生 PostgreSQL 17.11 临时实例：0001–0095 之后叠加 0096（075）、0097，四张新表在、users 不变。
- 未做：真实渠道（stub 之外）与真钱冒烟，按 spec 上线第 2 步由 David 操作。
