# Spec 081 · 教练学员月度统计（只读接口，无迁移）

- 触发：plan-web spec 044（总览卡片墙）§2.1「在训 · 近 6 个月」。完整界面与验收见 plan-web `specs/044-overview-card-wall/SPEC.md` §9、§11 第 16 条。
- 状态：2026-12-11 David 定稿。级别 T2（新接口，不改现有返回）。

## 接口

`GET /coach/roster-stats?months=6`（教练鉴权，只返回本教练数据）。`months` 为整数 1–12，默认 6，越界返回 400 `invalid_months`。

```json
{ "months": [ { "month": "2026-07", "active_at_end": 14, "added": 3, "ended": 1 } ] }
```

按时间从早到晚，最后一项是本月。

## 口径（数据源 `bind_requests`，`coach_id = 当前教练`）

- 只算 `status in ('accepted','ended')` 的行。
- 绑定开始 = `responded_at`，为空时用 `submitted_at`。绑定结束 = `ended_at`。
- `added`：绑定开始落在该月的行数。同一学员解绑后再绑算一次新增。
- `ended`：绑定结束落在该月的行数。
- `active_at_end`：该月最后一刻（本月为请求时刻）处于绑定中（开始 ≤ 时刻，且未结束或结束 > 时刻）的**不同学员**数。本月值必须等于 `GET /coach/students` 返回的在训人数。
- 月份边界按教练 `users.timezone`，为空用 `DEFAULT_TIME_ZONE`。
- 停用学员（`suspended_at`）的处理与 `listCoachStudents` 保持一致。

## Out of Scope

- 不加迁移、不加索引（单教练行数小）。
- 不改 `GET /coach/students` 等现有接口。

## 测试 seam

- 处理器真库测试：重新绑定、同月绑又解、跨时区月界（如上海 7/31 23:30 绑定算 7 月）、`active_at_end` 本月与学员列表一致。
- 路由测试：未登录 401、学员身份 403、`months=0/13/abc` 400、默认 6 项。
