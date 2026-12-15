# 2026-12-15 国内工作台 049 换装

[工作台 #266](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/266) 已合入 main 36a14527fd7a9b348e54bcb4ee16ae0abec7fd78。David 和主会话在政策发布后明确放行本次国内换装。按 [A11b](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/blob/36a14527/specs/049-student-telemetry/ACCEPTANCE.md) 于 06:56 UTC 独立读取国内与海外隐私页，均为 HTTP 200、v2.4、2026 年 12 月 15 日。只换装国内工作台，不执行迁移，不碰伤病开关、海外服务、客户端或官网。

- [已部署镜像](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49477833126) 为 sha-ca7ae681a7a70fa6dcd7410e4bbcda82c24b3d9c。国内域名及旧入口均命中 index-CPI2rdhU.js，SHA-256 为 a5ae2ae189635d437e77ebd7e28a54332222d3431f69e1137780095e295a01cd。staging 4e0b873 与该版本只差两份台账。0104 及 0105 已应用，不再执行。
- 从已合并提交的干净工作树运行 npm ci 和 npm run build。VITE_API_BASE 为空，VITE_CN_TESTFLIGHT_URL 和 VITE_CN_ANDROID_URL 按 build-push-staging.yml 配置，与原线上包完全一致。未沿用旧 dist。工作台 148 文件 2,079 项及 lint、类型与构建通过，保留大分块提示。后端 Node 22 运行 typecheck、lint、format:check、build 和 2,694 项测试通过，13 项条件跳过。
- 本次 24 文件与构建产物逐字节一致，入口 index-Ci143T1G.js，SHA-256 为 18ec71914d6c5ec374f19a62271b8e0844b510941d3c7d76b135e107f0a7f240。校验动态模块、样式、字体、图片及同源标记，不含开发代理前缀。Chrome 本地拦截，登录和注册初始未勾选，协议链接有效，未同意按回车不发登录或行为请求，模拟登录后同意绑定本次会话和 2.4。Standards 与 Spec 分别独立复核通过。
- 发布时只指定本次合并 SHA，先看该 SHA 的 CI 与 ACR，再手动发布国内。双入口核对页面、哈希、协议、健康和安装链接。如出现异常停止换装并报告，回退候选为上述 ca7ae681，不撤销结构、不恢复历史数据。最终部署证据另补 [台账](../../db/MIGRATIONS-APPLIED.md)。
