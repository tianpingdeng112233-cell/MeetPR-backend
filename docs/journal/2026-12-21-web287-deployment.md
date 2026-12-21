# 2026-12-21 国内教练工作台「从表格导入」入口并列

## 范围

David 在可交互稿上定稿并要求直接上线。[网页 #287](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/287/files) 合入 main `00b9734d93cc198a0b592b9110a1d87ddc74dad5`。基于国内 staging `12d292f` 更新静态包。无后端逻辑、配置、数据库和 Global 变更。

教练看到的变化：

- 「周期 ▾」菜单底部，「＋ 新建周期」下面并列一行「↑ 从表格导入」。
- 学员还没有计划时，空状态并排两个同样大小的按钮。
- 新建周期弹窗去掉右上角的「手动新建／从表格导入」开关；导入弹窗单独打开，标题是「从表格导入」。
- 导入没开放的学员两处都不出现导入入口。

导入识别流程、次数规则都没动。

## 部署前验收

- 网页 `062940b`（上一次换装）到 `00b9734` 之间，`src/` 只有 #287 的 14 个文件。类型检查和生产构建通过；全量 2198 项测试中 2197 通过，另 1 项是没改到的拼音搜索计时用例，在本机高负载（load 359）下超时，单独复跑 7/7 通过。
- 本机浏览器（Playwright + 演示库）逐条看过：导入已开放时菜单两行并列、间隔 4px，空状态两个等宽按钮，两个弹窗都没有开关；导入未开放时两处都只有「＋ 新建周期」。
- 从合并提交按 build-push-staging.yml 的同源基址和国内两条安装链接生成 24 份文件，与 `web/` 逐文件比对一致。入口 `index-BHvu8NHs.js`，SHA-256 `db6a37241e54a7b8720421323588d35683afb0e92cf2876c205f602aa269089e`。同源标记和两条安装链接已核对。
- 相对线上镜像 `8077400`，staging 只多文档提交（#589–#592）和本次静态包，无新迁移。
- 没验到：本机后端没配识别密钥，导入走到生成草稿这一步只有单元测试覆盖，上线后用真账号补验。

## 上线验收

- [#593](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/593/files) 在 [CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50793780845) 通过后合入 staging `72b5842`。合并提交的 [CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50794525219) 与 [镜像检查和 ACR 推送](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50794525178) 均通过。相对前一已部署镜像 `8077400` 只有网页和文档变化，无新迁移。
- 指定镜像 `sha-72b58420253d4285791cb9dc4010e49e586076b9` [部署国内 SAE](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50795393667) 一次成功。部署前两入口 /coach 均为上一版 `index-B7gMbEcE.js`；部署后国内域名和旧 HTTP 入口各查三次，/health 均返回 200，/coach 的入口脚本均为 `index-BHvu8NHs.js`。国内站下载 24/24 份文件与构建逐字节相同。
- 没验到：线上没有用真实教练账号登录走查；导入走到生成草稿这一步没有在线上复验。两项留给 David 用真账号看。
- 回退：重新部署前一镜像 `sha-807740005ee4b12c0ef452f296f198f2882c35ac`。前版及本次部署镜像见[台账](../../db/MIGRATIONS-APPLIED.md)。
