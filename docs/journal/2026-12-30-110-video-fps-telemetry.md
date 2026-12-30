# 110 · 送达确认的视频来源与帧率档

2026-12-30，分支 `feat/110-video-fps-telemetry`，基点 `a4104ee`。按主持方任务卡执行 [SPEC 110](../../specs/110-video-fps-telemetry/SPEC.md)，仅交付工作区。

## 改动

- `src/routes/events/operations.ts` 只在 `student_action.delivery` 增加可选的 `source` 和 `fps` 字符串枚举。沿用 v2 严格校验和现有 JSONB 列。没有迁移、回填或视频读取。
- [WIRE](../../specs/085-student-telemetry/WIRE.md) 更新了 delivery 一行。客户端只在 confirm 上发，服务端各阶段均接受。
- `tests/events-v2.test.ts` 复用仓内 `inMemoryRequest`、学员身份和 pg-mem，在真实 `POST /events` 路由发一批，逐条比对 `event_id` 和 `events.props`，同时核对日志计数。

## 先红后绿

运行 `pnpm exec vitest run tests/events-v2.test.ts -t 'stores optional delivery'`。其余 14 项被名称筛选排除。

- 红灯，旧实现报 `expected [ { …(2) }, { …(2) } ] to have a length of 13 but got 2`，1 failed。
- 绿灯，1 passed。HTTP 204，收到 22 条，接受并写入 13 条，跳过 9 条。
- 写入包括两种来源与四种帧率的 8 种组合、仅 source、仅 fps、旧版两者都省略、携带附件和训练组上下文的 linked、带合法来源的 trim。
- 拒收包括数字 120 和 60、字符串 `'120'`、空串、null、来源 library、trim 和 camera 带 fps、trim 漏填 source。同批合法事件原样保留。

## 仓内自检

- `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` 均退出 0。
- 全量测试未绿。改前 `pnpm test` 为 3122 通过、423 失败、45 跳过。改后首次 `npm test` 为 3122 通过、424 失败、45 跳过，多出的 e1RM 用例 5 秒超时，单独复跑 1.2 秒通过。
- `npm test -- --maxWorkers=4 --minWorkers=1` 全量复跑为 3123 通过、423 失败、45 跳过。归一化随机 UUID 后，失败用例和失败套件名单与基线完全一致。416 项读取空端口，7 项直接报 `listen EPERM`，另有 416 个关联异常。沙箱外运行测试的审批请求返回 `approval request failed`，仍需在允许监听本机端口的环境跑全量。

## 验证环境与交接

当前工作树的依赖缺 5 项。核对 `pnpm-lock.yaml` 与相邻 `MeetPR-backend-wt-109` 完全相同后，在本地忽略的 `node_modules` 里链接其已有的两个 AWS SDK 包、nodemailer、ws 和 @types/ws。未重装或修改锁文件。

Standards 与 Spec 独立只读审查各 0 项发现。未 commit、push、开 PR 或部署。后续须先部署 staging 联调，再上国内生产，使用新版 App 测试账号发 confirm 并查库，最后发布 App 148。
