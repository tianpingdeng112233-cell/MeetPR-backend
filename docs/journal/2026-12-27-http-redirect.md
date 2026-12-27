# 2026-12-27 · HTTP 80 跳转服务

[任务卡](./CARD-2026-12-27-http-redirect.md) · T1 · `feat/http-redirect` · 基线 `b22e5ed`。仅本地实装，无迁移、依赖或部署变更。

## SAE 操作顺序

1. 先在 SAE 环境变量设置 `HTTP_REDIRECT_PORT=3080`，部署带此变量的新镜像。确认主服务先记录 `server_listening`，再有 `http_redirect_listening`。若只有端口告警，先修正配置，暂不加监听。
2. 再由 David 在 SAE「应用访问设置」新增 **HTTP 80 → 容器端口 3080**。健康检查用内网 IP 作 Host，预期 `200`、正文 `ok`。保留 443、3000 和 `FORCE_HTTPS` 原配置。
3. 上线后检查 `curl -I 'http://app.meetpr.cn/referral?x=1'`，预期 301、`Location: https://app.meetpr.cn/referral?x=1`、`Cache-Control: public, max-age=3600`。再检查 HTTPS 页面、分享短链和旧客户端 3000 入口。

**回退**先删 HTTP 80 监听，再去掉环境变量 `HTTP_REDIRECT_PORT` 并使配置生效。浏览器可能沿用已有的 301 缓存至一小时。

## 实装与边界

- 主服务开始监听后才校验可选端口。缺省或空串静默停用，非法值、同端口、绑定失败只告警。SIGTERM / SIGINT 时调用 Node 22 的 `server.close()` 停收并断开空闲连接，主服务不等待它，不采用它的退出状态。
- 独立的 `node:http` 服务固定跳往 `https://app.meetpr.cn`。原始路径与查询串不解码，收拢开头的斜杠和反斜杠，异常目标回根路径。Node 解析器直接拒绝的请求可能先收到 400。只允许 GET / HEAD，其他方法直接 405 并关连接。Host 缺失或不匹配时返回健康检查响应。
- 不接 Express、数据库或逐请求日志。请求头、整次请求和空闲连接超时分别为 5、10、2 秒，每秒检查一次。未改主服务的请求处理、路由、Web、Dockerfile 或迁移。

## 本地验证

- 最终代码依次通过 `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build`。
- Node v25.9.0、pnpm 9.15.9。开工基线 typecheck、lint 通过，全量测试已有端口限制（2757 通过、421 失败、14 跳过）。
- 先红后绿。新增配置断言 6 项先失败，接入后 config 共 44 项通过。可选监听开关及告警 11 项通过。临时内存流送入 Node HTTP 解析器，先观察到双斜杠未收拢、POST 未立即关闭、内网 Host 被跳转，修正后 25 个报文样例通过。实际绑定遭拒时，告警从未触发变为触发，进程正常返回。
- 真实端口验收未完成。沙箱禁止监听（`listen EPERM`），沙箱外执行申请未获批准。以下命令共 56 项通过、41 项失败、25 项跳过。跳转测试中 2 项端口生命周期测试失败，25 项因监听初始化失败跳过。另有主服务和压缩测试共 39 项受阻。内存验证不能代替真实端口复验。

```sh
pnpm test tests/unit/http-redirect.test.ts tests/unit/config.test.ts tests/unit/app.test.ts tests/response-compression.test.ts
```

## 独立审查

- Standards 一轮初审发现 CONNECT 接管后缺少 socket 错误处理，重复绑定可能影响主进程。改成固定响应，连接出错或写完就销毁，定向复核通过。
- Spec 一轮初审指出同一问题违反主服务隔离要求。内存复现同一连接连续 GET、CONNECT 引发 `ERR_HTTP_SOCKET_ASSIGNED`，修后按序收到 301、405 并关闭。已加 TCP 回归，定向复核通过。仍需在允许监听的环境执行上面的测试命令。

## 收货（主持方，2026-12-27）

- 沙箱外 `vitest run tests/unit` 343 条全过，其中跳转 38 条都是真端口；typecheck、lint、format、build 通过。
- 用构建产物起真主服务四份：变量设好、不设、端口被占、填了非数字。四份的主端口 `/health` 响应头和正文一致（去掉时间、请求号、限流计数），后两种只多一条告警。
- 真请求：`/referral?x=1`、`/r/<码>`、`/i/<码>` 都 301 到 https 同一路径；`//evil.example/a` 仍落在 app.meetpr.cn；POST 登录回 405、不转走；不带匹配 Host 回 200 `ok`。SIGTERM 后跳转端口关闭，主进程正常退出，日志里没有查询串。
- 本机是 Node 25，线上是 Node 22，由 CI（Node 22）覆盖。
