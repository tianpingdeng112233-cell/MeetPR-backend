# 106 — 已读接口认「更新号」（App spec 144）

学员 App 每版一张「这次更新」弹窗，看过记在后端。做成认格式，以后每版不用改后端。T1，无迁移（`user_intro_views.intro_key` 是 TEXT，没有约束）。

- `PUT /me/intros/:key` 除现有三个键外，再认 `student_update_<n>`，`n` 为 1–9999 的整数，不带前导零。其余照旧回 400。
- `GET /me/intros` 不变，原样返回所有看过的键。三个旧键继续认，老客户端在用。
- 测试：`student_update_1`、`student_update_9999` 首次与重复都 204 并出现在 `seen`；`student_update_0`、`_01`、`_10000`、`_1a`、`_-1`、空号、大小写不同都 400；旧键与账号隔离不受影响。
