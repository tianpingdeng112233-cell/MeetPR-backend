# 074 试用期视频开放

按 David 2026-12-16 修订执行，基线 `origin/staging` 为 `eec0e94`。规格修订另走 #560。仅将 `resolveEntitlement` 非到期分支的 `canVideo` 设为 true。试用仍合计导入 10 次、接受学员不限、无宽限。开关、路由、响应结构和迁移未改。

## 红绿验证

两次均运行 `npm test -- tests/services/coach-entitlements.test.ts tests/coach-entitlement-routes.test.ts`。

- 红，先改测试。32 通过、5 失败。试用至前一天、当天和免费月结束回到试用的 3 例仍得到 false。2 个路由用例中试用取不到签名地址，矩阵收到 402 video_requires_vip。
- 绿，再改实现。37 通过（纯函数 20，路由 17）。试用次日即 expired。矩阵覆盖训练和聊天视频取址、标记读写删除、已看和视频反馈，三类列表无 video_locked 且有签名封面，聊天视频有签名播放地址。另测试用转到期后返回 402、列表锁定且不签名、续费恢复。
- 沙箱禁止监听端口，上述路由测试自动用仓内 inMemoryRequest。另以 `MEM_PROBE=1 NODE_OPTIONS=--require=/tmp/074v-memory.cjs` 前缀重复红绿，临时用 Node 双工流承载 Supertest 请求，结果相同。未验证真实 TCP 监听。

## 全仓检索

检查 trial、试用、视频、video_locked、canVideo、video_requires_vip 和路由守卫。后端及邮件、短信未见独立限制或旧文案。CONTEXT、074 和 076 规格、旧 074 日志及 web/assets/index-Ci143T1G.js 仍有旧口径，按范围保留。

## 全量与审查

- 离线安装缺少 AWS SDK 缓存，从锁文件相同的本机 082 工作树复制 node_modules。未改锁文件。
- 基线 `pnpm test` 与改后 `npm test` 均为 2128 通过、566 失败、13 跳过。按文件与用例名归一化 UUID 后失败集合一致。561 例因监听失败拿不到 port，5 例直接报 listen EPERM。
- `NODE_OPTIONS=--require=/tmp/074v-memory.cjs npm test` 临时内存传输补跑，2694 通过、13 跳过、0 失败。适配脚本仅在本机临时目录，无仓内依赖。
- `npm run typecheck`、`npm run lint`、`npm run build`、`npm run format:check` 和 `git diff --check` 通过。
- T1 一轮独立审查，Standards 0 项，Spec 0 项。原生全量仍需可监听端口的环境验证。
