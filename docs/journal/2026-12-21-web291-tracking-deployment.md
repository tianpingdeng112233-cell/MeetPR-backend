# 2026-12-21 国内教练追踪页补记进图 + 每卡日期（spec 057 / 090）

## 范围

David 放行后上线。后端 [#597](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/597/files) 合入 staging `7920932`（overview 新增 `tracking_daily`，旧字段不变，无迁移）。[网页 #291](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/291/files) 合入 main `b189e0f`，本 PR 用 `VITE_API_BASE='' VITE_CN_TESTFLIGHT_URL=… VITE_CN_ANDROID_URL=…` 构建换装 `web/`，入口 `index-QOeIrsq4.js`，两条安装链接各在 1 个文件里。上一次换装（#593，web `00b9734`）之后网页 `src` 只有 #291 的改动。不动 Global。

教练看到的变化：

- 追踪页把教练补记、学员长按全部完成、静默完成的组画进图：e1RM 空心浅色点、容量柱浅色段、强度趋势浅色点；平均 RPE 只算学员实际记的组。
- 页头「近 90 天」去掉，七张图各自有起止日期框，默认近 30 天，按教练记在浏览器里。

## 上线验收

- [#599](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/599/files) CI 两项绿后合入 staging `0bc5b5e`，[镜像构建与 ACR 推送](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/workflows/build-push-staging.yml) 通过。相对前一已部署镜像 `906452a` 多了 #597（只加字段）、#598（文档）和本次网页包，无新迁移；0109 已由 #598 记账。
- 指定镜像 `sha-0bc5b5ec9aadc0e056ec6200109031470b47e893` [部署国内 SAE](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50801696646) 一次成功。部署后国内域名与旧 HTTP 入口各查三次：/health 200，/coach 入口均为 `index-QOeIrsq4.js`；国内站 24/24 份文件与构建逐字节一致；未登录访问 exercise-stats 返回 401（路由在）。
- 收货时：后端目标测试 63/63，旧回包字段逐项比对不变；网页用造数夹具在浏览器对照定稿可交互稿看过补记浅色、逐张改日期、切学员、空学员、旧后端占位、375 宽，返修 1 轮修了禁存储时日期弹回。
- 没验到：线上没有用真实教练账号登录看追踪页（含 Mr.Nogrip 那位补记过两个 block 的学员），留给 David。
- 回退：重新部署前一镜像 `sha-906452a8c253ea344c298ef68c2dcf6f432ef081`（含 0109，回退不涉及迁移）。
