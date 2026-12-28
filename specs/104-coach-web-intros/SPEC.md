# 104 · 教练网页记住看过哪些新功能弹窗

Ready · 2026-12-28 · T1 / P1。无迁移，沿用 `user_intro_views`。网页配套是 meetpr-plan-web `specs/068-whats-new/SPEC.md`，**先于网页上线**。

## 做什么

1. `PUT /me/intros/:key`：教练账号多接受 `^coach_web_[a-z0-9_]{1,40}$`。以后网页上新功能不用再改后端。现有的键照旧，其他键仍是 400。非教练账号发 `coach_web_` 开头的键仍是 400。
2. 每个教练最多 200 个 `coach_web_` 键，满了回 409 `INTRO_LIMIT`；重复写已有的键仍是 204。
3. `GET /me/intros`：教练的响应多一个 `registered_at`（账号注册时间，ISO 8601）。非教练的响应逐字节不变。

## 测试 seam

HTTP 接口（supertest），扩展现有 intros 测试。

## 验收

- [ ] 教练能写、能读、重复写不报错；大写、中划线、超长、空后缀都是 400
- [ ] 学员写 `coach_web_` 键是 400；学员的 `GET` 响应不变
- [ ] 第 201 个是 409，已有的键再写仍是 204
- [ ] `registered_at` 与账号注册时间一致
- [ ] lint、typecheck、相关测试通过

## Out of Scope

弹窗内容、推送、后台配置、学员端。
