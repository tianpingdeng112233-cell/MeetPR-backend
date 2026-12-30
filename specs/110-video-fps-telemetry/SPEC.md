# 110 — 送达确认埋点认「来源」和「帧率档」（App spec 148）

学员 App 每条训练视频确认上传时，多带两个值：这条片是相机拍的还是相册选的、是多少帧。后端不记帧率，现在数不出学员传上来的视频里 60 帧占多少。T1，无迁移（`events.props` 是 JSONB）。

- **状态**：Confirmed（2026-12-30 David）。随 App spec 148，**本 spec 要先于 App 部署到国内生产**。
- **先读**：`specs/085-student-telemetry/WIRE.md`、`src/routes/events/operations.ts`。

## 改什么

`student_action` 的 `delivery` 形状（`src/routes/events/operations.ts`）加两个可选字段：

- `source`：`camera` 或 `album`。
- `fps`：`30`、`60`、`other`、`unknown`（字符串枚举）。

其余不变：`stage`、`send_id`、`attachment_id` 与通用上下文照旧；仍是严格校验，不认识的字段整条拒收；`schema_version` 仍是 2；`platform`、身份、同意规则照旧。

`specs/085-student-telemetry/WIRE.md` 的 `delivery` 一行同步改成：

    delivery stage!:confirm|linked|retry|removed|replaced|failed send_id! attachment_id source:camera|album fps:30|60|other|unknown

并补一句：`source` 与 `fps` 只在 `confirm` 上发。

## 不做

- 不加表、不加列、不回填旧事件。
- 不在服务端探测视频文件的帧率，不读视频内容。
- 不校验「只有 confirm 才能带」：客户端保证，服务端对 `delivery` 的任何 stage 都接受这两个可选字段。
- Global 环境的部署不在本 spec 内；App 的 Global 版暂不发这两个字段。

## 验收

- [ ] `delivery` 带 `source` 与 `fps` 的合法组合被接受并原样落进 `events.props`。
- [ ] 不带这两个字段的 `delivery`（旧版 App）照常接受。
- [ ] `fps: 120`（数字）、`fps: '120'`、`fps: ''`、`fps: null`、`source: 'library'` 整条拒收，不影响同一批里的其他事件。
- [ ] 其他 action 带 `fps` 仍被拒收；`trim` 自己的 `source` 不受影响。
- [ ] `npm test`、lint、类型检查全绿。
- [ ] 部署到国内生产后，用测试账号从新版 App 发一条带新字段的 `confirm`，库里能查到这两个值。

## 测试 seam

`/events` 现有的路由测试（发一批事件、查落库与计数）。不新增 seam。

## 上线顺序

1. 本 spec 合入并部署 staging，两端 App 用 staging 联调。
2. 部署国内生产。
3. App（spec 148）随下一班包发出。

顺序反了的后果：新版 App 的 `delivery.confirm` 在旧后端上整条被丢弃，现有的送达统计会缺。
