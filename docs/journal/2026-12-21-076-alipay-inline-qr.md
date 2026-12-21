# 2026-12-21 · 076 支付宝弹窗二维码

[076 下单契约](../../specs/076-vip-payments/SPEC.md#跨仓-wire-契约) · `feat/alipay-inline-qr` · 基线 `origin/staging@378d9dc`。

## 范围与验收

- `tests/services/vip-channels.test.ts` 通过 `create()` 验证两条地址的 RSA2 签名、通知地址和订单参数。仅内嵌码增加 `qr_pay_mode: '4'` 和数值 `qrcode_width: 200`。
- `tests/vip-payment-routes.test.ts` 通过 `POST /coach/vip/orders` 验证首次下单与重下都返回二维码地址和原收银台地址，stub 使用 HTTPS 占位地址。
- 仅改支付宝下单。微信、退款、查询、回调、数据库、依赖、环境变量和网页产物保持不变。使用测试密钥和模拟渠道，不连真实支付渠道，不提交、不推送、不部署。

## 实现

- [alipay.ts](../../src/services/vip/alipay.ts) 只构建一次订单参数，用原来的 `params` 分别签出收银台和内嵌码地址。两次签名使用相同的订单号、商品、金额、到期时间和异步通知地址。每次下单只创建一笔订单。
- [channel.ts](../../src/services/vip/channel.ts) 扩展返回类型。[orders.ts](../../src/services/vip/orders.ts) 的支付宝 stub 返回独立的 `https://stub.invalid/qr/<订单号>`。下单服务展开渠道结果，[路由](../../src/routes/vip-payments.ts#L74) 原样返回 201。刷新二维码走同一 POST，新链接对应新订单，无需改动 GET 查单。

## 红绿证据

1. `pnpm exec vitest run tests/services/vip-channels.test.ts -t 'signs Alipay checkout'` 首跑 1 失败。旧链接已验签并匹配完整的五项业务参数，`verifiedBiz(alipayQrUrl)` 收到 `undefined`。实现后 1 通过，两条 URL 都用测试商户公钥验签，二维码参数的类型和值完全匹配。
2. `pnpm exec vitest run tests/vip-payment-routes.test.ts -t 'opens from trial|superseded Alipay'` 首跑 1 失败、1 通过。模拟网络的支付宝连续两次下单已返回不同的二维码链接，stub 的 201 响应里 `alipayQrUrl` 仍为 `undefined`。补上 stub 后 2 通过。
3. `pnpm exec vitest run tests/services/vip-channels.test.ts tests/vip-payment-routes.test.ts` 共 37/37 通过。另以固定时钟、相同测试密钥比较基线与当前的 `create()`，1、19920、24900 分三组的 `alipayPayUrl` 均逐字节相同。

## 独立审查

- Standards 第 1 轮，0 项发现。沿用已有 RSA2 签名与通知配置，保留旧网页兼容性。
- Spec 第 1 轮，0 项发现。初次与刷新下单、stub、测试和契约均已覆盖。两轴均按本卡和仓内文件只读审查，未使用 tracker。

## 闸门与限制

- `pnpm typecheck`、`pnpm lint`、`pnpm build`、`pnpm format:check` 和 `git diff --check` 均通过。
- 原样 `pnpm test` 退出 1。沙箱禁止 TCP 监听，563 项 Supertest 拿不到端口，5 项 WebSocket 直接报 `listen EPERM`。基线 2177 通过、568 失败、13 跳过，改后 2178 通过、568 失败、13 跳过。按文件和用例名归一化 UUID 后逐条比较，两个失败清单完全相同。
- `pnpm run test --config /private/tmp/meetpr-076-qr.3GDt0Bt5/vitest.memory.mjs` 退出 0。临时配置沿用原 Vitest 配置，仅加载进程内传输，用 Node `duplexPair` 连接本机 HTTP 和 WebSocket 客户端与服务端。未过滤用例或修改断言。全量 237 个文件，基线 2745 通过，改后 2746 通过，均 0 失败、13 项原有跳过。`evaluation-summary.test.ts` 7/7 通过。
- 真实 TCP、支付宝线上页面和浏览器 iframe 展示未验证。临时配置与红绿、全测日志存于本机 `/private/tmp/meetpr-076-qr.3GDt0Bt5/`。
