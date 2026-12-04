# 2026-12-05 · 后端放行 /coach/register 网页入口（backend，T0）

> 先读仓根 `AGENTS.md`、`CLAUDE.md`。本卡自包含；交付记录追加在文末。不 commit、不 push、不部署。

网页把注册页从 `/coach` 挪到 `/coach/register`（开关关时这里显示原申请页）。`src/routes/coach-onboarding-pages.ts` 的 `pages` 列表里，`/coach/register` 要和 `/coach` 一样**始终**放行（不依赖 `COACH_SELF_SIGNUP_ENABLED`），浏览器直接打开时返回 `web/index.html`，JSON 请求照旧 `next()`。补测试：开关开、关时 `GET /coach/register`（Accept: text/html）都返回网页入口。typecheck、lint、format:check、全量测试与基线对比无新增失败。

## 交付记录

- 将 `/coach/register` 加入与 `/coach` 共用的页面列表。自助注册开启时和关闭后使用原申请页时，浏览器均可直接打开该入口。
- 先红后绿：两种配置下，`GET /coach/register` 携带 `Accept: text/html` 在修复前均返回 401，修复后均返回 200、`text/html`，响应正文与 `web/index.html` 完全一致。另验证未认证的 JSON 请求继续返回 401 和 JSON 响应。
- `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` 均通过。全量测试与基线均为 1881 通过、566 失败、6 跳过，逐项核对失败用例无新增。两轮均记录了沙箱禁止监听端口的 `listen EPERM` 错误。
