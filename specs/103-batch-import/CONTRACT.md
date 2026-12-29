# 103 / 067 接口契约

后端与网页同时开工，以本文为准；要改先停下写明原因，不各自改。所有路径在 `/coach/plan-imports` 下，仅教练。时间是 ISO 8601，日期是 `YYYY-MM-DD`。

## 识别

- `GET /status`（不带 `trainee_id`）→ `{ enabled, rule?, daily_limit: 60, remaining_today }`
- `POST /`：body `{ mode: 'batch', trainee_id?: uuid, source: 'file', sheets }` → 与现有响应相同
- `POST /:import_id/weeks`：请求与响应形状不变。批量识别传入学员时只在识别入口校验绑定。批量记录不存学员 ID，读周和额度不受解绑、学员注销影响。

## 条目

```ts
interface ImportItem {
  id: string
  client_key: string
  student_label: string
  trainee_id: string | null
  plan_id: string | null
  name: string
  start_date: string
  plan_weeks: number          // 1–12
  date_estimated: boolean
  content_hash: string        // 64 字符以内
  ended: boolean              // 没归到学员时按上海今天算；已归的 = 计划是历史周期
  created_at: string
  assigned_at: string | null
}
```

- `POST /items`，body：

```ts
{
  client_key: string          // uuid
  student_label: string       // 去首尾空格后 1–60 个 Unicode 码点
  trainee_id?: string | null
  name: string                // 与新建计划的名字同规则
  start_date: string
  plan_weeks: number
  date_estimated: boolean
  content_hash: string
  content: { upsert_days: BatchDay[] }   // 复用 days/batch 的训练日结构，禁止 warmup_overrides（包括 null），带此字段返回 400
  review: { version: number; content_hash: string; content: object } | null  // 沿用 pending-revision 结构，version 最多 2147483647
}
```

  新建 201、`client_key` 已存在 200，都返回 `ImportItem`。`anchor_weekday` 由后端按 `start_date` 算。请求体上限 2 MB。训练日和动作的 `sort_order` 最大 2147483647，`set_number` 最大 32767。开关关闭时不能传 `is_rest`，包括 false。开启时休息日可保留处方。
- `GET /items` → `{ items: ImportItem[] }`，新的在前
- `GET /items/:id` → `ImportItem & { content, review }`；已归到学员的两项为 `null`，内容去 `plan_id` 读
- `DELETE /items/:id` → 204
- `POST /assign`，body `{ student_label, trainee_id }` → `{ items: ImportItem[], plans: Plan[] }`。`Plan` 与 `POST /plans` 的响应同形。没有可归的回 200 和两个空数组

## 错误

| 状态 | `error` | 何时 |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | 形状不对、包含 `warmup_overrides` 或整数字段越界 |
| 403 | `AUTHORIZATION_FORBIDDEN` | 与该学员没有绑定 |
| 404 | `IMPORT_ITEM_NOT_FOUND` | 不存在或不是自己的 |
| 409 | `IMPORT_ITEM_LIMIT` | 没归到学员的满 500 条 |
| 409 | `PLAN_NOT_DELETABLE` | 已发布，或有学员记录 |
| 409 | `REST_DAYS_DISABLED` | 休息日开关关闭时保存或归属含 `is_rest` 的内容 |
| 409 | `PLAN_TARGETS_REQUIRE_UPDATE` | 旧客户端不能删除包含受保护参照组或待推送修订的计划 |
| 422 | `invalid_exercise` | 有动作对该教练不可见 |
| 429 | `IMPORT_DAILY_LIMIT` | 当天 60 张用完 |

付费拦截沿用现有的 `ENTITLEMENT_REQUIRED`。

## 计划

教练读到的计划（列表和详情）多 `imported_history: boolean`、`date_estimated: boolean`。旧后端没有这两个字段时，网页当 `false`。
