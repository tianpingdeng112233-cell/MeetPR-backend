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
