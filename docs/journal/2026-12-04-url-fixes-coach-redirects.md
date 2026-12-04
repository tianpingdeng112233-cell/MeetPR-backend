# 2026-12-04 · `/` 与 `/coach/welcome` 改服务端 301（backend，T1）

2026-12-04 URL 审计第 4 项。app.meetpr.cn 的 `/` 和 `/coach/welcome` 原先先下发 SPA，再由前端跳到 `/coach`。改为服务端直接 301 到 `/coach`，保留查询串。

## 交付记录

- `src/app.ts`：在静态目录之前处理精确路径 `/`（GET/HEAD）。
- `src/routes/coach-onboarding-pages.ts` / `src/routes/index.ts`：`/coach/welcome`（精确拼写，GET/HEAD）在鉴权前 301；其余入口页仍按 `COACH_ONBOARDING_ENABLED || COACH_SELF_SIGNUP_ENABLED` 门控，开关关闭时行为不变。
- `Location` 只由固定 `/coach` 和原查询串拼成，不回显 Host 或路径；与 Accept 无关。
- 测试：`tests/coach-applications.test.ts`、`tests/auth/coach-self-signup.test.ts` 新断言修复前 7 项红（200/401），修复后全绿；`tests/helpers/inMemoryRequest.ts` 补 HEAD。lint/typecheck/format 通过；全量 2452/2459 通过，跑两次各有 1–2 个无关用例偶发失败（每次不同文件，单独跑均绿）。
- 部署冒烟原先取 `$base/` 找入口 bundle（不跟随跳转），改后会拿到空 301 而判部署失败；`deploy-staging.yml` 改为取 `$base/coach`。Codex 只读未能落盘，按降级规则由 Claude 应用其补丁。
- 上线：PR #473 合并为 d600e52，build-push-staging run 47330788315 绿，deploy-staging run 47331772011 绿（migrations_applied=true，本次无迁移）。生产 curl：`/`、`/?a=1&b=2`、`/coach/welcome`、`/coach/welcome?x=1` 在 Accept html/json 下均 301，Location 分别为 `/coach`、`/coach?a=1&b=2`、`/coach`、`/coach?x=1`；`/coach` 200，`/health` 200；旧入口 `http://121.40.160.241:3000/?a=1` 301 到 `/coach?a=1`。
