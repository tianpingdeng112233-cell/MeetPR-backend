# 2026-12-15 国内工作台 049 换装

[工作台 #266](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/266) 已合入 main 36a14527fd7a9b348e54bcb4ee16ae0abec7fd78。David 和主会话在政策发布后明确放行本次国内换装。按 [A11b](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/blob/36a14527/specs/049-student-telemetry/ACCEPTANCE.md) 于 06:56 UTC 独立读取国内与海外隐私页，均为 HTTP 200、v2.4、2026 年 12 月 15 日。只换装国内工作台，不执行迁移，不碰伤病开关、海外服务、客户端或官网。

- [已部署镜像](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49477833126) 为 sha-ca7ae681a7a70fa6dcd7410e4bbcda82c24b3d9c。国内域名及旧入口均命中 index-CPI2rdhU.js，SHA-256 为 a5ae2ae189635d437e77ebd7e28a54332222d3431f69e1137780095e295a01cd。staging 4e0b873 与该版本只差两份台账。0104 及 0105 已应用，不再执行。
- 从已合并提交的干净工作树运行 npm ci 和 npm run build。VITE_API_BASE 为空，VITE_CN_TESTFLIGHT_URL 和 VITE_CN_ANDROID_URL 按 build-push-staging.yml 配置，与原线上包完全一致。未沿用旧 dist。工作台 148 文件 2,079 项及 lint、类型与构建通过，保留大分块提示。后端 Node 22 运行 typecheck、lint、format:check、build 和 2,694 项测试通过，13 项条件跳过。
- 本次 24 文件与构建产物逐字节一致，入口 index-Ci143T1G.js，SHA-256 为 18ec71914d6c5ec374f19a62271b8e0844b510941d3c7d76b135e107f0a7f240。校验动态模块、样式、字体、图片及同源标记，不含开发代理前缀。Chrome 本地拦截，登录和注册初始未勾选，协议链接有效，未同意按回车不发登录或行为请求，模拟登录后同意绑定本次会话和 2.4。Standards 与 Spec 分别独立复核通过。
- 发布时只指定本次合并 SHA，先看该 SHA 的 CI 与 ACR，再手动发布国内。双入口核对页面、哈希、协议、健康和安装链接。如出现异常停止换装并报告，回退候选为上述 ca7ae681，不撤销结构、不恢复历史数据。最终部署证据另补 [台账](../../db/MIGRATIONS-APPLIED.md)。

## 上线验收

- 2026-12-15，[#558](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/558/files) 合入 staging。相对前镜像 ca7ae681，除工作台静态资源外仅有记录文件，含另行合入的 #557 台账。[PR 检查](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49484288976)、[合并后 CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49484732265) 与 [ACR](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49484732280) 均通过。[国内发布](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49485360649) 指定 `sha-3f08970816627dce73f4920ff7cc8539017bced8`，SAE 变更单 07:09:56 UTC 成功。双入口健康与同源检查通过，合成无效登录得到预期错误。保留 ca7ae681 作为前一镜像。
- 07:13 UTC 独立回读。国内域名 [工作台](https://app.meetpr.cn/coach) 和旧 HTTP 入口各 3 次均返回同一 HTML、上述主包及 SHA-256，根路径均以 301 转至各自的 /coach，/health 均为 200。国内域名 24/24 文件和工作台构建逐字节一致。主包中 API 基址为空，配置请求同源，无 /api 代理前缀。两条原安装链接 [iOS](https://testflight.apple.com/join/aKmSgx4b) 和 [Android](https://dl.meetpr.cn/android/meetpr-cn.apk) 均在包内，HEAD 均为 200，未下载安装。
- [线上登录页](https://app.meetpr.cn/coach/login) 的 Chrome 隔离会话中，勾选框默认未勾选且必选，用户协议、隐私政策链接可见。输入合成值后未勾选按回车，无登录或行为请求，无同意记录。勾选后控件正常切换。主包同意版本为 2.4。线上 coachSelfSignup 为 false，/coach/register 按现有配置展示内测申请页，无行为请求。自助注册勾选及成功登录后的 2.4 记录在本地模拟环境验证。未提交申请或登录真实账号。
