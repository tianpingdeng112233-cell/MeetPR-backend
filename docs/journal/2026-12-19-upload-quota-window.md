# 2026-12-19 上传名额的 24 小时时间窗

[任务卡](CARD-2026-12-19-upload-quota-window.md) · T1 / P1 · `fix/upload-quota-window` · 基线 `origin/staging@cc2b775`。当前工作树试写、删除临时文件成功。未改卡片，未提交、推送或开 PR。

## 改动文件

- `src/routes/uploads/index.ts` 在每次发起上传时用应用时钟算出 24 小时前的截止时间，将其作为 Kysely 的 `created_at >=` 参数。仅修改名额判断，保留 owner、三种状态、上限 10 和签名有效期。
- `tests/uploads-initiate.test.ts` 固定 Vitest 的 Date，在 pg-mem 准备夹具，经 `initiateUpload` 请求真实 Express 路由，不用 sleep。
- `specs/004-attachment-upload/SPEC.md` 增加一行修订。基线的 `specs/` 未收录此错误码，004 定义了发起上传接口。
- `docs/journal/2026-12-19-upload-quota-window.md` 记录本次改动及验证。

## Spec 修订原文

2026-12-19 `POST /uploads/initiate` 按 `created_at` 统计同一 owner 最近 24 小时内（含边界）的 `uploading`、`completing`、`aborting` 附件，满 10 条返回 `429 UPLOAD_QUOTA_EXCEEDED`。

## 红绿验证

- 红 · `pnpm exec vitest run tests/uploads-initiate.test.ts -t 'ignores 10 uploading rows older than 24 hours'` · 只加验收 1 时，10 条旧记录使发起请求返回 429，期望 201，1 项失败。
- 绿 · `pnpm exec vitest run tests/uploads-initiate.test.ts -t 'ignores 10 uploading rows older than 24 hours'` · 加入时间条件后同一请求返回 201，1 项通过。

## 验收

1. 10 条 `uploading` 都比 24 小时分界早 1 毫秒，发起成功，返回 201。
2. 同一 owner 连续发起 10 次成功，第 11 次返回 429 和 `UPLOAD_QUOTA_EXCEEDED`，签名次数仍为 10。
3. 9 条恰好满 24 小时的记录加 5 条更早记录，下一次发起返回 201。此时窗口内有 10 条，再发起返回 429 和原错误码。
4. `uploading`、`completing`、`aborting` 分别通过上述混合场景。`pnpm exec vitest run tests/uploads-initiate.test.ts -t 'quota' --reporter=verbose` 不需监听端口，5/5 通过。
5. `NODE_OPTIONS=--require=/private/tmp/074v-memory.cjs pnpm test` 全量 2723 通过、0 失败、13 项原有跳过。6 个 `uploads-*` 文件和 `chat-uploads` 合计 54/54 通过。`pnpm typecheck`、`pnpm lint` 均通过。

## 验证环境与限制

沙箱禁止 TCP 监听。原样 `pnpm test` 改前 2151 通过、568 失败、13 跳过，改后 2155 通过、568 失败、13 跳过，均退出 1。改后 563 项 Supertest 读取不到端口，另 5 项直接报 `listen EPERM`。上面的全量绿测复用本机已有脚本 `/private/tmp/074v-memory.cjs`，用 Node `duplexPair` 在进程内传输 HTTP 和 WebSocket。相同环境的基线为 2719 通过、0 失败、13 跳过。没有修改仓内配置或跳过失败用例，未验证真实 TCP。

另用 `node --require tsx/cjs` 载入仓内 pg-mem 与进程内 HTTP 工具实测。2 个创建于 25 小时前的会话和 10 个新会话共存时，本人再发起返回 429，另一 owner 返回 201。旧会话分别完成（200，`ready`）和中止（204）。基线未提供独立的 `sign-parts` 路由，现有签名逻辑未改。

## 独立审查

- Standards 一轮，0 项发现。时间窗按请求计算并参数化，测试隔离且恢复时钟。
- Spec 一轮，0 项发现。验收 1–4 和范围符合卡片，验收 5 在进程内传输下通过，原生监听限制见上。

## 设计冲突

无 CHALLENGE，无需 David 另行决定。恰好 24 小时仍计入，超过才释放名额。没有迁移、存量数据变更、清理任务或客户端改动。
