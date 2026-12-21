# 2026-12-21 国内教练追踪页补记进图 + 每卡日期（spec 057 / 090）

## 范围

David 放行后上线。后端 [#597](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/597/files) 合入 staging `7920932`（overview 新增 `tracking_daily`，旧字段不变，无迁移）。[网页 #291](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/291/files) 合入 main `b189e0f`，本 PR 用 `VITE_API_BASE='' VITE_CN_TESTFLIGHT_URL=… VITE_CN_ANDROID_URL=…` 构建换装 `web/`，入口 `index-QOeIrsq4.js`，两条安装链接各在 1 个文件里。上一次换装（#593，web `00b9734`）之后网页 `src` 只有 #291 的改动。不动 Global。

教练看到的变化：

- 追踪页把教练补记、学员长按全部完成、静默完成的组画进图：e1RM 空心浅色点、容量柱浅色段、强度趋势浅色点；平均 RPE 只算学员实际记的组。
- 页头「近 90 天」去掉，七张图各自有起止日期框，默认近 30 天，按教练记在浏览器里。

## 上线验收

（部署后补）
