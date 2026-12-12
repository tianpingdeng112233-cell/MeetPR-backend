# 2026-12-12 push-no-preview · 卡 A：APNs 推送去掉用户文本

## 背景

隐私政策 v2.2 要写「国内数据不出境」。APNs 是唯一出境通道，推送 alert 原本带聊天原文、学员/教练昵称、动作名。David 12/12 拍板 1A：推送改固定文字。

## 改动

- `src/jobs/push-payloads.ts`：13 种注册事件的 `aps.alert.title/body` 在 zh / zh-Hant / en 三种语言下只用系统文案，插值只剩天数、PR 增量、后移起始日期和摘要计数。zod 输入 schema、`custom`、`collapseId`、`threadId` 不变，存量 outbox 行照常 parse。删去不再使用的 `displayName`、`cjkFree`、`catalogName` 引用。
- `coach_daily_digest`：改成只从 `counts` 重建正文，不再直接透传 outbox 里预渲染的 `aps.alert`。这一项超出卡面（卡上写的是「不变」）。原因是哨兵测试把 payload 的所有字符串都换成了哨兵，透传的 alert 会带出 payload 文本。目前 producer 写入的 alert 本来也只由计数生成，所以这只是纵深防御。无 locale 标记的旧行按标题识别原语言。
- `src/i18n/zh-Hant.generated.json`：新增新源文案的繁体条目，删掉不再被引用的旧模板。
- `specs/033-apns-event-push/AMEND-no-user-text.md`：新口径与三语文案表。

## 卡外测试同步（Claude 授权，只改文案断言）

- `tests/jobs/push-consumer.test.ts`：7 处 alert 期望改新文案，分别是 zh-Hant 视频、reported-language 缺练、国内邮箱缺练、CN→global 翻转前后两处、chat 两处。
- `tests/push-outbox.test.ts`：3 行 alert 期望改新文案。
- `tests/unit/zh-hant-artifacts.test.ts`：旧模板「{0} 申请绑定」已随生成表移除，换成仍在用的含占位符模板。「用户内容不被二次翻译」的断言保留。
- `tests/jobs/push-zh-hant.test.ts` 与 snapshot：期望换成新文案，补上 bind_accepted / bind_ended 两条，删掉 chat 系统预览和 fallback 昵称这两条已无意义的用例，改成「新旧标记都能 parse、出同一固定文案」。

## 测试 seam 与证据

- seam：`buildPushPayload` / `PUSH_PAYLOAD_BUILDERS`（`tests/jobs/push-payloads.test.ts`）。哨兵测试遍历所有注册 kind × 三种 locale：title+body 不含任何 payload 字符串哨兵，且 custom/collapseId/threadId 与改前一致。
- 先红：旧实现上跑 `tests/jobs/push-payloads.test.ts`，58 条中 48 条失败。
- 后绿：宿主机上 `pnpm typecheck` 通过、`pnpm lint` 通过，`pnpm test` 结果为 226 files passed / 2 skipped，2658 tests passed / 8 skipped。Codex 沙箱不能监听端口，全量测试改由 Claude 在宿主机跑。

## 客户端兼容

iOS 1.0(49) 是 meetpr-rn 构建。它点通知只读 `notification.request.content.data`（即 custom），不读 alert 文案，所以不受影响。

## 待拍

chat_message 标题现为固定「新消息」，推荐保留（A）。备选 B 是标题保留发送人昵称，但昵称仍会经 Apple 出境，与「不出境」口径冲突。
