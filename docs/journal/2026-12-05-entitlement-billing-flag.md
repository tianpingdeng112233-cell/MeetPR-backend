# 2026-12-05 · 权益接口告诉网页收费是否开启（backend，T1）

> 先读仓根 `CONTEXT.md`、`AGENTS.md`、`CLAUDE.md` 与 `specs/074-coach-entitlements/SPEC.md`「读接口」一段。本卡自包含；交付记录追加在文末。不 commit、不 push、不部署，不加迁移。

## 背景

网页收费界面（web 034）要在收费正式开启前完全不出现：线上老教练的权益行全空，状态会算成 `expired`，若网页照常显示顶栏入口和横幅，老教练会看到「VIP 已到期」。网页需要一个明确的信号，而不是去猜。

## 要做的

`GET /coach/entitlement` 返回体顶层加 `billingEnforced: boolean`，取 `COACH_BILLING_ENFORCED === true`。其它字段不变。补 supertest：开关开、关各一例。typecheck、lint、format:check、全量测试与基线对比无新增失败。

## 交付记录

- `GET /coach/entitlement` 的成功响应新增顶层布尔字段 `billingEnforced`，复用路由挂载时按 `COACH_BILLING_ENFORCED === true` 计算的收费开关。
- 红 → 绿：用相同的已到期教练场景分别关闭、开启收费。改前两例均因缺少字段失败；改后均返回 200 和 `status: "expired"`，字段值分别为 `false`、`true`。权益路由测试 17/17 通过。沙箱禁止监听端口（`EPERM`），本次走该 supertest 套件已有的 Express 进程内请求路径。
- 全量 `pnpm test`：基线 `9af1054` 为 1879 通过、566 失败、6 跳过；改后为 1881 通过、566 失败、6 跳过。对齐参数化用例名中的随机 UUID 后，失败用例逐项一致。两次运行均报告 561 个未捕获错误，均为监听端口时的 `EPERM`。
- `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` 通过。T1 独立审查一轮，Standards 与 Spec 各 0 项发现。
