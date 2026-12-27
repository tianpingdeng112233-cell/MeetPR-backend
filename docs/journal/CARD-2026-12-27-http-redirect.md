# 卡 · 后端：HTTP 80 跳转服务（T1）

先读仓根 `CONTEXT.md`、`CLAUDE.md`（硬规则 8）、`docs/production-security.md`、`src/server.ts`。

## 目标

手机浏览器手打 `app.meetpr.cn/referral` 会自动补 `http://`，而负载均衡只监听 443 和 3000，80 没人应答，页面打不开。后端另起一个只做跳转的极小 HTTP 服务，监听独立容器端口；上线后由 David 在 SAE「应用访问设置」加 HTTP 80 → 这个容器端口。它不判断任何协议头，所以不可能造成跳转死循环。

## 文件范围

- 新 `src/http-redirect.ts`（建议导出 `startHttpRedirect({ port, logger })`，返回可关闭的句柄或 null）、`src/server.ts`（只加启动与关闭）、`src/config.ts`、`.env.example`、`docs/production-security.md`（补一小段）。
- 测试 `tests/unit/http-redirect.test.ts`，必要时扩 `tests/unit/config.test.ts`。
- JOURNAL `docs/journal/2026-12-27-http-redirect.md`。
- 不动：`src/app.ts`、任何中间件与路由、`FORCE_HTTPS`、`web/`、Dockerfile、迁移。不加依赖，只用 `node:http`。

## 行为

1. 新环境变量 `HTTP_REDIRECT_PORT`。不设或空字符串：完全不启动，行为与今天一致。值不合法（非 1–65535 整数、与 `PORT` 相同）：记一条 warn、不启动，**不得让配置校验失败而拖垮主服务**。上线设 3080。
2. 主服务进入 listening 之后才启动它，避免抢端口影响主服务。它自己的 `error`（端口被占、无权限等）只记日志，主服务照常。
3. Host 去掉端口、忽略大小写（末尾的点也去掉）等于 `app.meetpr.cn`：
   - GET / HEAD → 301，`Location: https://app.meetpr.cn` + 原路径与查询串，主机名是模块内常量，绝不从 Host 或请求行拼。加 `Cache-Control: public, max-age=3600`，将来要撤时浏览器不会永久记住。HEAD 无响应体。
   - 路径处理：只接受以 `/` 开头且全是可见 ASCII 的原始请求目标；开头连续的 `/` 或 `\` 收成一个 `/`；绝对形式（`GET http://evil/x`）、`*`、含控制字符或非 ASCII 等异常一律跳到 `https://app.meetpr.cn/`。百分号编码原样保留（`%0d%0a` 不解码）。片段不会到服务端，不用管。
   - 其它方法 → 405，`Allow: GET, HEAD`，`Connection: close`，不读请求体，不转走。带 `Expect: 100-continue` 的也直接 405，不回 100。
4. Host 不匹配或缺失（负载均衡健康检查用内网 IP）：任何方法都回 200 `text/plain` 短文本 `ok`，不跳转，不带版本、框架或环境信息；非 GET/HEAD 同样不读请求体并关连接。
5. 不接数据库、不接现有中间件、不逐请求记日志（所以也不会记查询串）；只记启动、启动失败、关闭。
6. 随主进程优雅关闭：SIGTERM / SIGINT 时停止接新连接并断掉空闲连接；它的关闭慢或失败都不得拖延主服务现有的关闭流程和退出码。
7. 设合理的 `headersTimeout`、`requestTimeout`、`keepAliveTimeout`，防慢连接占满。
8. 3000 与 443 的现有行为一个字节都不能变，老 App 走的 `http://121.40.160.241:3000` 不受影响。

## 测试 seam（先红后绿）

起真实端口（端口 0 或随机空闲端口）用 `node:http` / `node:net` 原始请求打：路径加查询串；`/r/AB23CD`、`/i/ABCDEFGHJK`；Host 带端口、大写；`//evil.example/x`、`/\evil.example`、绝对形式、`%0d%0a`、原始控制字符或非 ASCII（Node 解析器直接拒的，断言没有跳转到外部即可）；HEAD；POST 带请求体与 `Expect: 100-continue`；Host 不匹配与缺失；变量不设、空字符串、非法、与 PORT 相同；端口被占时主服务仍能应答；关闭后端口释放。

## 约束

- 守仓内 eslint / prettier 配置。不 commit、不 push、不开 PR、不切分支。
- 沙箱里不能监听端口的话，写好测试并写明，由主持方跑，不要伪造。

## 验收标准

- `pnpm typecheck && pnpm lint && pnpm format:check && pnpm build` 通过，新增测试全绿。
- JOURNAL 写清 SAE 要填的两处：环境变量 `HTTP_REDIRECT_PORT=3080`；「应用访问设置」新增 HTTP 80 → 容器端口 3080。以及顺序（先部署带变量的新镜像，再加监听）与回退（先删 80 监听，再去掉变量）。
- 最终回复是完整报告；回合结束即终止。
