# 2026-12-28 · 周期组允许空 0–6 天

任务卡 102 · [SPEC 102](../../specs/102-plan-group-gaps/SPEC.md) · T1 / P1 · `feat/102-plan-group-gaps` · 基线 `b717039`。SPEC 标为 Ready，按派卡直接实装，未改规格状态。

## 实装

- `src/routes/plans/groups.ts` 在事务前逐对计算两个 UTC 日历日的差值，扣除前一周期结束当天，得到中间空出的天数。沿用 `draftEnd`，接受 0–6 天，超出范围仍返回原错误。撞期仍按首个开始日到最后一个结束日整段检查。响应构造未动。
- `tests/plans/plan-groups.test.ts` 扩展现有周期组用例。新增请求只走 `POST /plan-groups`，通过仓内 `supertestApp` 使用 Supertest 和内存连接，沿用 pg-mem 夹具核对写入结果。

## 验收

基线定向 12/12 通过。先加测试，旧逻辑对合法间隔和空档内撞期都返回 400 `plan_group_not_contiguous`，预期分别为 201 和 409。改后用 `npm test -- tests/plans/plan-groups.test.ts` 得到 `Test Files 1 passed (1)`、`Tests 15 passed (15)`。

| 场景                                              | 结果                                                                          |
| ------------------------------------------------- | ----------------------------------------------------------------------------- |
| 2027 年 2 月 1、8、15 日各开始一周，空 0 天       | 201，原三周期用例通过                                                         |
| 2 月 1、9、22 日各开始一周，依次空 1、6 天        | 201，名称顺序、组内位置 1–3、总数 3 正确                                      |
| 前一周期 2 月 7 日结束，后一周期 15 日或 7 日开始 | 空 7 天和重叠 1 天均为 400 `plan_group_not_contiguous`，计划和周期组均为 0 条 |
| 空档为 2 月 8–13 日，另有已发布计划仅占 10–11 日  | 409 `PLAN_DATES_OVERLAP`，冲突详情准确，仅保留原计划，未建组                  |

旧网页兼容性另做改前改后比对。用原测试的 `inMemoryRequest` 发送同一份首尾相连的三周期请求，测试进程中固定时钟和 UUID 序列。均为 201，直接比较原始 JSON 正文完全相同，均为 1,962 字节，SHA-256 为 `4841bac032250db9e4ca4e89bbb6adb00e0689d0d95d379a2090e630029ec3a1`。

## 自检

`npm run typecheck`、`npm run lint`、`npm run build`、`npm run format:check` 和 `git diff --check` 通过。按卡仅在最后跑一次全量 `npm test -- --maxWorkers=3 --minWorkers=1`，退出码 1。输出尾部如下。

```text
Test Files  37 failed | 215 passed | 5 skipped (257)
     Tests  423 failed | 2787 passed | 39 skipped (3249)
    Errors  416 errors
  Duration  94.89s
```

全量中周期组文件 15 项通过。其他测试出现 `listen EPERM` 和读取空地址的 `port` 错误。失败、跳过和错误数与 [101 记录](2026-12-27-101.md) 一致，本卡未另跑全量基线，未逐项比对失败名单。依赖监听端口的行为没验，未绕过沙箱。

## 审查与范围

Standards 与 Spec 独立只读审查均为 0 项发现。未改其他工作树、切分支、commit、push、开 PR、应用外部数据库迁移或部署。真实数据库、远端 CI 和线上环境没验。按规格，后端须先于网页 066 上线。

## 追加 · 2026-12-28 · 提高待推送草稿快照上限

基线 `8882f17`，沿用原分支。排得很满的计划带上待核对标记后，快照可能超过 1 MiB，教练无法保存标记。已在 [SPEC 102](../../specs/102-plan-group-gaps/SPEC.md) 追加写入约定，同步 [SPEC 044](../../specs/044-plan-pending-revision/SPEC.md) 的 PUT 契约与测试要求。

- `src/routes/plans/index.ts` 按归一化、序列化后 `content` 的 UTF-8 字节数校验，上限由 1 MiB 提到 4 MiB，含边界。
- `src/app.ts` 对 `PUT /plans/:id/pending-revision` 先执行 `5mb` 解析器，给外层字段留空间。同路径其他方法保留 `2mb`，普通 JSON 接口仍为 `1mb`。两层超限都沿用原有错误体。
- 排查旧值命中 PUT 业务校验、解析器注释、原边界测试及 SPEC 044 两处。迁移 0068 的 `content JSONB NOT NULL` 无字节限制，后续迁移未加限。请求 schema、GET 的 JSON 读取和快照投影没有 1 MiB 限制，列表与计划详情仅附带暂存时间。无需迁移或修改读取逻辑。

### 红测与验收

原测试 6/6 通过。在 `tests/plans/plan-pending-revision.test.ts` 加入含中文待核对标记的快照，1,048,577 和 4,194,304 字节在原代码均返回 413。只放宽业务校验后，前者通过，后者与 5 MiB 请求体仍返回 413。放宽 PUT 解析上限后全部通过。

| HTTP 边界                                     | 结果                                                   |
| --------------------------------------------- | ------------------------------------------------------ |
| `content` 为 1 MiB 加 1 字节或恰好 4 MiB      | PUT 200，GET 200，内容与标记完整一致                   |
| `content` 为 4 MiB 加 1 字节                  | 413 `PAYLOAD_TOO_LARGE`                                |
| 小快照用 JSON 尾部空格补足 5 MiB，再多 1 字节 | 先 200，后 413 `PAYLOAD_TOO_LARGE`                     |
| 同路径 DELETE 请求体超过 2 MiB 1 字节         | 413 `PAYLOAD_TOO_LARGE`                                |
| `POST /plans` 请求体恰好 1 MiB，再多 1 字节   | 先 201，后 413 `payload_too_large`，保留普通接口错误码 |

Standards 初审指出原测试工具与 SPEC 044 的 Supertest 约定有差异，已改用仓内 `supertestApp` 并复测，复审无遗留。Spec 独立审查无发现。

### 追加自检

`npm test -- --maxWorkers=2 --minWorkers=1 tests/plans/plan-pending-revision.test.ts tests/migrations/0068-plan-pending-revisions.test.ts tests/plans/load-types-api.test.ts -t 'pending|revision'` 通过。待推送草稿 11 项、表结构 2 项、快照投影与覆盖保护 8 项。112 项未命中名称过滤条件。

```text
Test Files  3 passed (3)
     Tests  21 passed | 112 skipped (133)
  Duration  4.39s
```

`npm run lint`、`npm run typecheck`、`npm run format:check` 通过。按追加要求未跑全量测试和 build。仅用内存 HTTP 与 pg-mem，未验真实数据库、线上代理或客户端。未 commit、push 或部署。

## 上限调整（主代理直写）

网页按字节拆批会打断同一次保存里的跨日移动（动作键冲突 422）和已发布计划的完整性检查，所以网页撤掉拆批，改由后端放宽：

- `POST /plans/:id/days/batch` 请求体 `1mb` → `5mb`。模板最大 1 MiB，展开成训练日约 2.2 倍。
- 快照 `content` 4 MiB → 8 MiB，请求体 `5mb` → `10mb`。实测 771 KB 模板的快照为 4.67 MB，约 6 倍。
- 其他接口不变。
- 真 PostgreSQL 实测：快照 6.5 MiB、恰好 8 MiB 存取 200，多 1 字节 413；训练日请求恰好 5 MiB 通过解析，多 1 字节 413。pg-mem 装不下单条 8 MiB，往返用例用 6 MiB。
- 改名不再让待核对快照过期：线上现状是带待核对的草稿改名后再打开，标记全部丢失（本机实测 12 处变 0）。只在 `name` 单独变化时顺延快照时间。
