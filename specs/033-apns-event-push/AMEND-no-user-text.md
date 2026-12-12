# 033 修订 · APNs 通知标题与正文

2026-12-12 起，本表取代原 SPEC §2 的 alert 示例与聊天预览规则。13 种注册事件的 `aps.alert.title` 和 `aps.alert.body` 只使用系统文案。允许插入的值为天数、PR 增量、后移起始日期和摘要计数。昵称、显示名、聊天原文、媒体占位文案、主项及动作名称均不参与插值。

## 文案

每格依次列出标题和正文。繁体列由简体源经仓内台湾词表生成。英文天数为 1 时用 day，其余用 days。

| kind | zh | zh-Hant | en |
| --- | --- | --- | --- |
| chat_message | 新消息<br>你收到一条新消息 | 新訊息<br>你收到一條新訊息 | New message<br>You have a new message |
| missed_training | 学员缺练提醒<br>有学员已 {n} 天未训练 | 學員缺練提醒<br>有學員已 {n} 天未訓練 | Missed training<br>A student hasn't trained for {n} day(s) |
| pr_congrats | 破 PR 🎉<br>有学员实测重量新高 ↑{kg}kg | 破 PR 🎉<br>有學員實測重量新高 ↑{kg}kg | New PR 🎉<br>A student hit a new weight PR ↑{kg}kg |
| video_pending | 新视频待反馈<br>有学员上传了训练视频 | 新影片待反饋<br>有學員上傳了訓練影片 | New video to review<br>A student uploaded a training video |
| bind_request | 新学员申请<br>有学员申请绑定 | 新學員申請<br>有學員申請繫結 | New student request<br>A student requested to link |
| bind_accepted | 教练已接受你的申请<br>打开 MeetPR 看看接下来做什么 | 教練已接受你的申請<br>開啟 MeetPR 看看接下來做什麼 | Your coach accepted your request<br>Open MeetPR to see what's next |
| bind_ended | 教练已与你解绑<br>训练记录都还在，输入邀请码可重新绑定 | 教練已與你解綁<br>訓練記錄都還在，輸入邀請碼可重新綁定 | Your coach has unlinked you<br>Your training history is kept. Enter an invite code to link again. |
| plan_shift | 学员顺延了计划<br>有学员将本周期顺延 {n} 天 | 學員順延了課表<br>有學員將本週期順延 {n} 天 | Plan shifted<br>A student shifted this cycle by {n} day(s) |
| plan_updated | 教练更新了你的计划<br>教练调整了你正在练的计划，打开看看 | 教練更新了你的課表<br>教練調整了你正在練的課表，開啟看看 | Your plan was updated<br>Your coach adjusted your current plan |
| plan_shifted | 教练调整了你的计划日期<br>教练把 {date} 起的训练后移了 {n} 天 | 教練調整了你的課表日期<br>教練把 {date} 起的訓練後移了 {n} 天 | Your plan dates changed<br>Your coach moved your training from {date} onward by {n} day(s) |
| plan_shift_undone | 教练撤销了上次的日期调整<br>教练恢复了原来的推荐日期 | 教練復原了上次的日期調整<br>教練恢復了原來的推薦日期 | Plan date change undone<br>Your coach restored the previous dates |
| plan_published | 教练发布了新计划<br>新的训练周期已经准备好，打开看看 | 教練發布了新課表<br>新的訓練週期已經準備好，開啟看看 | New plan published<br>Your next training cycle is ready |
| coach_daily_digest（例） | 昨日训练摘要<br>昨天：1 练完 · 2 缺练 | 昨日訓練摘要<br>昨天：1 練完 · 2 缺練 | Yesterday's training recap<br>Yesterday: 1 done · 2 missed |

摘要按既有顺序显示非零的完成、部分完成、缺练及 PR 计数。旧行可能含预先渲染的 alert，builder 从已知计数重建正文。无 locale 标记的简英旧行保留可识别的原文案语言，繁体收件人按繁体渲染。合法旧行若只有零值或未知计数，正文使用固定摘要标题，仍可投递。

## 验收与范围

通过 `buildPushPayload` 遍历注册表，每个 kind 在三个 locale 的标题与正文均须通过哨兵检查。简英精确匹配，繁体比对快照。用带旧标记的 outbox 行验证解析，逐 kind 核对 `custom`、`collapseId`、`threadId`。

本修订只涉及通知展示。事件生产、outbox schema、客户端跳转协议、consumer、迁移与发布流程沿用现有契约。
