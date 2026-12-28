# 2026-12-28 · 教练网页新功能弹窗已读记录

[SPEC 104](../../specs/104-coach-web-intros/SPEC.md) · T1 / P1 · `feat/104-coach-web-intros` · 基线 `01a0615`。按派卡在现有工作树直接实装，保留原有未跟踪的 SPEC 和 Ready 标记。后端需先于配套网页上线。

## 实装

- `src/routes/me.ts` 仅向教练开放 `^coach_web_[a-z0-9_]{1,40}$`。原有两个键保留原写入路径，不占网页额度。教练 GET 增加 `users.created_at` 的 ISO 8601 字符串 `registered_at`，其他角色仍返回原来的 `{ seen }`。
- 网页键在事务内先按账号锁 `users` 行，再用一条带计数条件的 INSERT 写入。同一教练的请求按行锁串行，计数精确匹配前缀。主键冲突或满额未插入时再查该键，已有返回 204，新增超限返回 409 `INTRO_LIMIT`。复用 `user_intro_views`，无迁移或新依赖。

## HTTP 验收

`tests/sets-day-numbers.test.ts` 沿用 `supertestApp`，只通过 PUT 和 GET 检查结果。基线 typecheck、lint 及两个相关文件 26 项通过。先后复现合法键预期 204 实得 400、缺少注册时间、第 201 个键预期 409 实得 204，逐项修复。

1. 教练写入 1 位、40 位和含数字下划线的后缀，重复写 204，读回有序且去重，另一位教练读不到。空后缀、大写、中划线、41 位及未知键均为 400。
2. 跟教练、自己练和管理员写网页键均为 400。空列表和有旧键时分别比对 GET 响应原文。
3. 预置 199 个网页键，另外一个账号和旧键不占额度。并发写两个不同新键，一次 204、一次 409。重试被拒键仍为 409 `INTRO_LIMIT`，重写成功键为 204。再写第二个旧键，GET 共 202 条，不含被拒键。
4. 固定账号注册时间为 `2025-04-01T23:45:06.789Z`，首次写入前后均与 `registered_at` 完全一致。
5. `pnpm test tests/sets-day-numbers.test.ts tests/plans/student-week-dates.test.ts` 输出 `Test Files  2 passed (2)`、`Tests  30 passed (30)`。限额并发用例另跑 5 次均通过。typecheck、lint、build 通过。

## 全仓自检

`pnpm format:check` 和 `git diff --check` 通过。pnpm 的 test 简写未转发 worker 参数，在 Vitest 启动前退出。使用 `pnpm run test --maxWorkers=3 --minWorkers=1` 实际跑全量一次，退出码 1，两个相关文件在全量中均通过。

```text
Test Files  37 failed | 215 passed | 5 skipped (257)
Tests  423 failed | 2788 passed | 39 skipped (3250)
Errors  416 errors
Duration  98.33s
```

失败输出出现 `listen EPERM` 和从 null 读取 `port`。核对 Vitest 失败文件清单，35 个直接引入 supertest，2 个直接监听端口。失败和错误总数与 [101 的记录](2026-12-27-101.md) 相同。按派卡未跑全量基线，未逐项对比失败名单，受限用例没验，未绕过沙箱。

## 审查和验证边界

- 独立 Standards、Spec 审查各 0 项发现。内存测试库 pg-mem 会忽略 FOR UPDATE。最初分开计数和插入时并发用例两次均为 204，改为条件插入后通过。真实 PostgreSQL 仍依赖先取得用户行锁，再在默认 READ COMMITTED 下执行下一条语句。未启动真实数据库，行锁等待及跨进程并发没验。
- Node v25.9.0、pnpm 9.15.9。离线安装确认依赖已就绪，Husky 重写共享 Git 配置受限，已有 `.husky/_` 配置和可执行钩子。未改其他工作树，未提交、推送、开 PR、应用迁移、连接生产或部署。
