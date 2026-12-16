# 2026-12-16 测试账号活跃会话上限

基于 `8d3b2b3`，分支 `fix/test-account-session-cap`。活跃会话超过 5 个时，`revokeExcessSessions` 在原事务内读取 `users.is_test`。测试账号上限 50，普通账号仍为 5。吊销顺序仍按 last_used_at、created_at、id 升序。

## 登录接口验证

- 基线 33/33 通过。为 pg-mem 用户表补齐 is_test 默认值，直接插入测试账号，避免注册产生额外会话。
- 红测先跑三条上限用例，输出 `2 failed | 1 passed | 32 skipped (35)`。第 6 次登录期望 6、实际 5，第 51 次期望 50、实际 5。普通账号原用例通过。
- 改后 `pnpm test -- tests/auth/auth.test.ts` 输出 `Test Files 1 passed (1)`、`Tests 35 passed (35)`。第 51 次登录后保留 50 个，吊销的是被设为最久未使用的第二个会话。
- `pnpm typecheck`、`pnpm lint`、两份 TypeScript 文件的 Prettier 检查及 `git diff --check` 均通过。

## 验证环境与局限

pnpm 离线缺包且联网受限，复制本机 MeetPR-backend-wt-082 的 node_modules，已比对安装锁文件与当前 pnpm-lock.yaml 一致。沙箱禁止监听端口，原生 Supertest 基线报 listen EPERM。以上有效测试通过 NODE_OPTIONS 临时预加载 Node duplexPair，在内存中传输 HTTP，保留 Supertest、Express 和 pg-mem。未改仓库测试配置。

未验证真实 TCP、外部 PostgreSQL、全仓测试、CI 或部署。未读取 .env 或连接生产环境。未提交、未推送。
