# 126 后端伤病授权 · 2026-12-14

[Spec 126](../../specs/126-injury-consent/SPEC.md) · Claude 委派卡 · `feat/126-injury-consent`，起点 `origin/staging@fef0c97`。按仓规将 Ready 标为 InProgress。基线最大迁移号 0103，按卡跳过 spec 085 预留的 0104。

## 行为与交接

- 先应用 [0105](../../db/migrations/0105-injury-consent.sql) 再部署。只加三列和事件表，不回填。回退可换回老镜像并保留新增结构，老镜像仍照旧下发伤病。
- `INJURY_CONSENT_ENFORCED` 默认 false。关闭时两个教练出口原样返回，包括原本为 null 的部位。开启时仅 granted 可见，其余统一为 `[]` 和 `null`。本人 GET 始终返回自己的内容和状态。没有档案时沿用原 404。
- 授权接口仅限本人，两种学员角色都可用。PUT 成功返回 204，可先授权再填问卷。仅从未授权进入 granted 时记录一次，保留首次时间、版本和平台。旧包 PUT 问卷仍可写伤病，不允许借此改授权。
- DELETE 在同一事务锁定档案，清空五个字段并追加事件。withdraw 保留授权时的版本、平台，未授权时 reject 的这两项为空。无内容且未授权时返回 204，不造空档案、不重复留证。不通知教练。
- 事件只存授权元数据。应用只 INSERT，Kysely 禁止更新列。没有为直接 SQL 增设触发器，注销账号沿用 spec 011 的级联清理。

## 教练出口排查

实查 `rg -n 'injury_' src`，再用 `rg -n 'student_onboarding_profiles' src` 复核整行读取及 JOIN。共两个教练出口。

| 路径                                                                                      | 核查结果                                                                                                                        |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `src/routes/onboarding.ts`、`src/handlers/onboarding.ts`                                  | GET /students/:id/onboarding 的绑定教练和待绑定教练共用过滤。问卷 PUT、complete 只回本人。教练写 1RM 只返回三项数值与更新时间。 |
| `src/routes/bind-requests.ts`、`src/handlers/coach-bind-requests.ts`                      | GET /coach/bind-requests 的 onboarding 摘要与详情共用过滤。左连接无档案也覆盖。                                                 |
| `src/handlers/injury-consent.ts`                                                          | 状态推导、教练过滤、本人授权及删除事务。没有其他响应出口。                                                                      |
| `src/db/types.ts`、`src/config.ts`、`src/routes/index.ts`                                 | 类型、开关解析和注入。                                                                                                          |
| `src/handlers/body-weights.ts`、`exercise-stats.ts`、`meet-results.ts`、`pr-detection.ts` | 仅涉及体重、1RM、动作姿势、性别及参赛字段，未下发伤病。                                                                         |

## 先红后绿

Node 22.23.5，pnpm 9.15.9。沙箱内 Supertest 首次报 `listen EPERM`，放行本机监听后复跑基线，2666 通过、8 跳过。功能红测来自 `pnpm run test tests/migrations/0105-injury-consent.test.ts` 和 `pnpm run test tests/onboarding.test.ts -t "injury consent"`，逐项实装后复跑。

```text
0105 preserves existing profiles
  ENOENT: no such file or directory, open 'db/migrations/0105-injury-consent.sql'
  check constraint "student_onboarding_profiles_constraint_21" is violated by some row
accepts legacy saves
  - "injury_consent": Object { "granted_at": null, "notice_version": null, "status": "none" }
grants before the first onboarding save
  expected 204 "No Content", got 404 "Not Found"
filters the bound coach profile only when enforced=true
filters binding summaries when enforced=true
  - "injury_areas": Array [], "injury_notes": null
  + "injury_areas": Array ["shoulder"], "injury_notes": "左肩撞击综合征"
filters binding summaries when enforced=true (no profile)
  - "injury_areas": Array []
  + "injury_areas": null
clears injury data and appends one withdraw / reject event
  expected 204 "No Content", got 404 "Not Found"
```

平台约束显式允许 NULL 后，迁移测试对比旧档案整行，三列均为空且事件表无记录。路由测试复用 bindEval 的 pg-mem，夹具直接运行 0105。定向执行 onboarding、coach-bind-requests、0105 三文件，64 项通过。

## 自检与审查

- `pnpm run test --minWorkers=1 --maxWorkers=4` 全量 228 个文件通过、2 个跳过，2676 项通过、8 项按原条件跳过，0 失败。较基线新增 10 项。
- `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build`、`git diff --check` 通过。
- Standards 独立只读审查无阻塞。采纳去除事件类型重复声明的建议，统一为 `InsertOnlyColumn`。
- Spec 独立只读审查无阻塞。事件只追加与账号注销的边界已在上文注明。
- 初次实装仅做本地自测。未连接共享数据库、未执行线上迁移、未部署或开启开关，未验证客户端。后续 PostgreSQL 并发验证见各轮返修记录。按卡不提交、不推送。

## 第 1 轮互审返修 · 2026-12-14

### 教练读取与红测

沿用路由 + pg-mem，onboarding 改用仓内 `supertestApp`。Supertest 通过进程内双向流走 HTTP 解析、鉴权和 Express 路由。先授权、解绑，再写伤病。修前 `pnpm run test tests/onboarding.test.ts -t 'ended coach'` 的关闭开关对照通过，开启开关失败。

```text
FAIL  tests/onboarding.test.ts > injury consent > keeps the historical profile readable by an ended coach when enforced=true
- Expected
+ Received

  Object {
-   "injury_areas": Array [],
-   "injury_notes": null,
+   "injury_areas": Array [
+     "shoulder",
+   ],
+   "injury_notes": "左肩撞击综合征",
    "training_years": 3,
  }
Tests  1 failed | 1 passed | 44 skipped (46)
```

初修把关系检查放在读档案之后。两名只读 reviewer 均复现并发缺口。前教练已读到旧档案时，学员撤回并向同一教练重新申请，后一次查询会把新关系套到旧伤病上。补测在数据库交付旧档案前插入这两个 HTTP 请求。修前 `pnpm run test tests/onboarding.test.ts -t 'never combines'` 输出如下。

```text
FAIL  tests/onboarding.test.ts > injury consent > never combines withdrawn injury data with a later application during a coach read
- Expected
+ Received

  Object {
-   "injury_areas": Array [],
-   "injury_notes": null,
+   "injury_areas": Array [
+     "shoulder",
+   ],
+   "injury_notes": "左肩撞击综合征",
  }
Tests  1 failed | 51 skipped (52)
```

- 最终方案保留 ended 的历史档案读取权。开启开关时，详情在读取档案的同一条 SQL 用 EXISTS 判断同一对教练、学员是否有 accepted 或未过期 pending。申请列表在 JOIN 中同时读取 pending 有效期和授权。两处统一要求有效关系且 granted，否则伤病返回 `[]` 和 `null`。重新申请和申请过期均已覆盖。
- 关闭开关时，固定时间和申请 ID，对无档案、none、pending、granted 分别用 `toStrictEqual` 比较两个完整 HTTP 响应体，另断言状态码。无档案详情仍为 404，列表仍保留空摘要。临时加载 `fef0c97` 的 onboarding 和 coach-bind-requests 两个原始 handler，用同一套断言复核，4/4 通过。
- 开启开关后，撤回或拒绝、重新授权、确认旧伤病为空、填写新膝伤，绑定教练 GET 能读到新部位和说明。

### 写入锁顺序

grant 与 clear（withdraw、reject）均在同一事务按 `users FOR UPDATE` → `student_onboarding_profiles` → `injury_consent_events` 顺序执行。先复用 `lockBodyWeightUser`，再创建或锁定并更新档案，最后按状态变化追加事件。与体重写入、含体重的问卷保存保持同一学员先用户后档案的顺序，避免写事件时外键检查反向等待用户锁。pg-mem 跟踪显示，修前两条事务首句分别为档案 INSERT、档案 SELECT FOR UPDATE，修后均为 `select "timezone" from "users" ... FOR UPDATE`。该跟踪只验证发出的 SQL 顺序。

新增 [双连接回归](../../tests/injury-consent-postgres.test.ts)，沿用仓内本地 PostgreSQL 随机 schema 做法。连接 A 按体重写入顺序锁用户，连接 B 通过 HTTP 发起 grant 或 withdraw，A 用 `pg_blocking_pids` 确认 B 正在等待后限时更新档案。提交后检查 B 返回 204、事件和体重均落库。启用命令为 `SPEC126_TEST_POSTGRES=1 DATABASE_URL=postgresql://127.0.0.1:55432/postgres pnpm run test tests/injury-consent-postgres.test.ts`。

Claude 随后在本机临时 PostgreSQL 17 实例上跑完仓内 0001 → 0105 全部迁移，验证无档案时可仅凭 `user_id` 插入最小档案行，体重方向双连接回归 2/2 通过。以下保留此前沙箱内的失败记录，两条用例当时均停在连接阶段。

```text
FATAL:  could not create shared memory segment: Operation not permitted
× grant waits for the weight writer without holding the profile on PostgreSQL
× withdraw waits for the weight writer without holding the profile on PostgreSQL
Error: connect EPERM 127.0.0.1:55432 - Local (0.0.0.0:0)
```

### 复核与验证

- Standards 独立复审无阻塞，已重放撤回与重新申请的交错场景。PG 双连接用例仅静态核对。
- Spec 独立复审无阻塞，已复核四项要求。与前教练交错的请求仍返回 200，两项伤病均为空。
- 默认配置定向执行 onboarding、coach-bind-requests、bonds、0105 迁移和双连接用例，78 通过，2 项真 PG 按条件跳过。
- 默认全量 `pnpm run test --minWorkers=1 --maxWorkers=4` 受沙箱监听限制。改前 2074 通过、602 失败、8 跳过，改后 2126 通过、558 失败、10 跳过。改后 553 项 Supertest 获取端口失败并伴随 `listen EPERM`，5 项 WebSocket 监听直接报 `EPERM`。按文件和用例名归一 UUID 比对，新增失败 0，消失的 44 项均为 onboarding。自动审批拒绝本机监听和 PG 连接的提权请求，仅返回 `approval request failed`。
- 进程内全量 `pnpm run test --config /private/tmp/meetpr-126-review.J5ASbG/local.mjs --minWorkers=1 --maxWorkers=3`，228 个文件通过、3 个跳过，2684 项通过、10 项按条件跳过，0 失败。临时配置只替换测试传输，HTTP 复用仓内 `supertestApp`，WebSocket 通过 `duplexPair` 走真实 upgrade 和消息处理。未改仓内 Vitest 配置或跳过失败断言。该结果不覆盖 TCP 监听和真 PG。
- Node 22.23.5、pnpm 9.15.9。返修后 `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build`、`git diff --check` 通过。改动留在原工作区，未 commit、push 或部署。

## 第 2 轮互审返修 · 2026-12-14

- grant 与 clear（withdraw、reject）先用授权专用的 `lockConsentUser` 对用户行取 `FOR NO KEY UPDATE`，再写档案和事件。它与体重写入的 `FOR UPDATE` 互斥，允许不含体重的问卷在持有档案锁时取得附件外键所需的 `KEY SHARE`。`lockBodyWeightUser` 和问卷逻辑未改。
- [双连接回归](../../tests/injury-consent-postgres.test.ts) 新增附件方向 grant、withdraw 两例。A 按只提交 `upload_attachment_ids` 的问卷路径 upsert 档案、清理旧关联，确认 B 的 HTTP 请求已被 A 阻塞后再插入附件关联。A 必须提交成功，B 必须返回 204 且无 `40P01`，回读核对附件和授权事件。
- 修前启用真 PG 跑附件两例，修后跑全部四例，均在连接 `127.0.0.1:55432` 时遇到 `EPERM`。隔离实例初始化也受共享内存限制，自动审批拒绝初始化和连接请求。未能实测旧锁死锁或新锁并发结果。上轮 Claude 的 2/2 仅覆盖体重方向。
- 临时 pg-mem 跟踪中，grant、withdraw 的用户锁断言修前失败（均为 `FOR UPDATE`），修后通过（均为 `FOR NO KEY UPDATE`）。此项只核对发出的 SQL。onboarding 与 0105 迁移定向 53/53 通过。
- 沿用第 1 轮进程内配置，全量 228 个文件通过、3 个跳过，2684 项通过、12 项按条件跳过、0 失败。较修前多跳过的两项是新增的真 PG 附件回归。`pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build`、`git diff --check` 通过。
- Standards 独立审查 0 项发现，核对了锁兼容性和双连接阻塞同步。Spec 独立审查 0 项发现，核对了两条授权事务、附件路径与验证记录。并发路径仅做静态审查。
