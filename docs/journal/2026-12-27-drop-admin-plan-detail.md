# 2026-12-27 删除管理员计划详情接口

删除 `GET /admin/plans/:id` 和 `getAdminPlan`，同步 SPEC 022，清理详情专用测试夹具。保留管理员计划摘要和教练端周期组断言。

- 删除前运行 `npx vitest run tests/admin.test.ts tests/plans/plan-groups.test.ts`，39 项通过，仅新增用例失败。管理员读取已发布计划时实际返回 200，预期 404。
- 删除后重跑，管理员测试 25 项、周期组测试 12 项全部通过。原详情请求返回 404，响应体仅含 `not_found` 错误码和请求路径。`pnpm typecheck` 和 `pnpm lint` 均通过。
- 未验全量测试、真实数据库和部署环境。全量测试由主代理负责。
