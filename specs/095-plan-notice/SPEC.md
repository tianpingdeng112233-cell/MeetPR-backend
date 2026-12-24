# 095 · 续写计划的推送文案、回顾入口埋点

Ready · 2026-12-24 · T1 / P1。对应学员端 spec 134（iOS 与安卓仓 `specs/134-plan-notice/`）。**无迁移、无新接口、无响应形状变化。** 先于两端部署。

先读仓根 CONTEXT.md、CLAUDE.md。

## 1. 续写时换一套推送文案

现状：已发布计划经 `POST /plans/:id/days/batch` 改动任何训练日，都入队 `plan_updated`，文案是「教练更新了你的计划 / 教练调整了你正在练的计划，打开看看」。

改为：这次批量保存**让学员多看到了排在原来最后一个可见训练日之后的训练日**时，用下面的文案；其余改动文案不变。

| | 标题 | 正文 |
|---|---|---|
| zh | 教练写好了后面的训练 | 新的训练日已经排好，打开看看 |
| en | Your coach added more training | New sessions are ready. Take a look |

繁体走现有生成流程。

- 在保存事务内、写入前，按 `week_number, day_of_week, sort_order` 取原日历中非休息、非占位日的最后位置。仅当该位置存在，且 `upsert_days` 中有排在它之后、非休息且有动作的日子时，才算续写。
- 为避免额外查库，旧数据中非占位的空训练日也计入原位置，补该日或仅把末尾休息日切换为训练日都沿用旧文案。
- 事件类型仍是 `plan_updated`，`custom`、`collapseId`、`threadId` 不变，老客户端点开照旧。payload 只多一个可选布尔字段；队列里没有该字段的旧行照旧文案。
- 一次保存只入队一条。推送文案不含教练名、计划名（2026-12-12 起的规则）。
- 判断失败不得影响保存结果，退回旧文案。
- 首次发布的 `plan_published` 不变。

## 2. `student_action` 增加 `review`

`src/routes/events/operations.ts` 的 `studentProps` 增加：

```
action: 'review', stage: 'shown' | 'open', entry: 'reward' | 'dock'
```

带通用上下文，`strictObject`，不收其它字段。同步更新 `specs/085-student-telemetry/WIRE.md`。

## 验收清单

- [ ] 补最后一天之后的占位日、加周并写内容：入队一条 `plan_updated`，三种语言为新文案。
- [ ] 改已有训练日、在中间补占位日、删训练日、只改休息日：旧文案。
- [ ] 删掉最后一天同时改前面：旧文案。同一请求删旧日重建同一格：旧文案。
- [ ] 只加周、不写内容：旧文案。
- [ ] 草稿计划不入队。`PUSH_ENABLED` 关闭时不入队。
- [ ] 队列里已有的旧格式行能正常渲染。
- [ ] `review` 四种组合收下；多余字段、未知 `entry` 被拒；其它 action 不受影响。

## 测试 seam

复用 `tests/plans/plans-batch.test.ts`、`tests/jobs/push-payloads.test.ts` 与现有 events v2 测试，先红后绿。

## Out of Scope

- 安卓推送、接收状态入库、教练端显示。
- 改动推送频率或合并规则。
