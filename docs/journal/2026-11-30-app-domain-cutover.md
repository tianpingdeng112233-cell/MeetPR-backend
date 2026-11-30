# 2026-11-30 国内环境入口切换

基线为 `chore/app-domain-cutover` 的 `fa0e471`。开工时在仓根成功创建、写入并移除了临时文件。

## 改动

- 国内部署冒烟以 `https://app.meetpr.cn` 为主入口，保留健康轮询、登录错误语义和同源入口包检查。老 HTTP 入口也须直接返回健康状态 200，并能从其首页取到带同源标记的入口包。
- 漏斗脚本默认走域名，环境变量 `BASE_URL` 可覆盖。README、CLAUDE.md 和 .env.example 注释记录了负载均衡终止 TLS 及老入口长期保留的约定。
- Actions 每天 UTC 02:17 或手动运行 Python 标准库脚本。它逐一连接四个主机的 443 端口，校验证书链、主机名和剩余天数，汇总失败后退出。工作流使用 `permissions: {}`。

## 验证

- 红：Vitest 固定当前时间为 2026-12-01 00:00 UTC。缺少实现时三例均失败。临时返回失败时，恰好 21 天的断言报 `expected 'False' to be 'True'`。绿：实现后，剩 20 天失败、恰好 21 天通过、已过期失败，三例全过。
- 基线与改后均通过 typecheck、lint、format:check。基线全量为 1711 通过、566 失败、6 跳过；改后为 1714 通过、566 失败、6 跳过。对比 41 个失败文件的用例名，归一化参数中的随机 UUID 后完全相同。两次都记录 561 个未处理错误，沙箱禁止监听端口，可见 `listen EPERM` 和 supertest 读取空监听地址的 `port` 错误。
- `grep -rn "121.40.160.241" .github scripts` 仅命中 deploy-staging.yml 的 `LEGACY_BASE_URL` 定义。两个工作流均通过 YAML 解析。离线替换 curl，以仓内首页和真实入口包运行冒烟步骤，正常路径退出 0；老入口健康检查重定向、首页缺入口包、入口包下载失败分别退出 1、1、22。
- Standards 与 Spec 独立审查后，双入口共用同一段入口包检查，.env.example 保留了 426、HSTS 和生产配置校验说明。

## 公网验证

本地执行 `python3 scripts/check_cert_expiry.py dl.meetpr.cn`，退出 1。原始输出如下。

```text
dl.meetpr.cn: notAfter=unavailable, remaining_days=unavailable, FAIL: [Errno 8] nodename nor servname provided, or not known
```

以默认四个主机再运行一次，四项均在 DNS 解析时返回同一错误。四张线上证书的到期日和主机名匹配结果仍待联网环境验证。GitHub 定时任务、实际部署和部署后的公网双入口冒烟尚未执行。

## 第 1 轮定向返修：证书巡检连接重试

- 每个主机最多连接 3 次，两次之间等待 3 秒。重试耗尽时只输出一行 FAIL，包含最后一次错误。证书链或主机名校验失败立即结束，取得证书后只判断一次剩余天数。
- 沿用 Vitest 调用 Python 的方式，替换单次取证书函数和 sleep。第一条新用例在首次超时后提前返回时变红，加入重试后第三次成功，4 例全绿。第二条在主机名校验失败仍连接 3 次时变红，优先处理证书校验异常后，5 例全绿。
- `pnpm format:check`、`pnpm lint` 和 `pnpm test -- tests/check-cert-expiry.test.ts` 均通过。另以离线输入依次模拟 DNS 失败、握手中断和连接被拒，确认只打印最后一次错误。输入过期证书时只取一次，输出一行含到期日和剩余天数的 FAIL。
