# Spec 083 · 计划模板（存取接口）

- **状态**：2026-12-11 David「定稿」网页 spec 047（`meetpr-plan-web/specs/047-plan-templates/SPEC.md`），同日要求「推进至上线部署」。
- **级别**：T2（新表 + 新接口）。纯新增，不改现有表、不改现有接口响应，老客户端不受影响（CLAUDE.md 硬规则 8）。
- **范围**：只提供教练自己的模板增删改查。存模板时的强度转换、放进计划（整段替换 / 加长）都在网页端完成，放进计划沿用现有 `POST /plans/:id/days/batch`。

## 0. 名词

计划模板：教练自己存的一段连续几周的训练安排，不属于任何学员；只记位置（第几周、星期几），强度只带 %1RM 和 RPE，不带公斤、备注、实际、日期。

## 1. 迁移 0103（编号开工时现场核实）

新表 `plan_templates`：

| 列 | 类型 | 约束 |
|---|---|---|
| id | uuid | PK，默认 gen_random_uuid() |
| coach_id | uuid | NOT NULL，FK users(id) ON DELETE CASCADE |
| name | text | NOT NULL，去空白后 1–60 字符 |
| weeks_count | smallint | NOT NULL，1–52，等于 content.weeks 的长度（服务端写入时计算） |
| content | jsonb | NOT NULL |
| created_at / updated_at | timestamptz | NOT NULL DEFAULT now() |

索引 `(coach_id, updated_at DESC)`。纯新增，无回填。`plans.source_template_id` 不动、不加外键（spec 047 §3.9：计划不记来源）。

## 2. content 形状（zod 严格校验）

```jsonc
{
  "weeks": [                       // 1..52
    { "days": [                    // 只存训练日，0..7，day_of_week 不重复
      { "day_of_week": 1,          // 1..7（周一=1）
        "exercises": [             // 0..30
          { "exercise_id": "uuid",
            "is_main_lift": true,
            "sort_order": 0,
            "target": "squat",     // 可选，同 plan_exercises.target
            "needs_review": false, // 待核对
            "sets": [              // 1..30
              { "set_number": 1, "target_reps": 3, "target_reps_max": null,
                "set_type": "working",
                "load_mode": "pct",   // null | "pct" | "rpe" | "free_weight" | "bodyweight"（后两者不带任何数值，12/11 追加）
                "target_pct": 80,     // load_mode=pct 时必填，20..110，参照固定 1RM
                "target_rpe": null }  // load_mode=rpe 时必填，同 plan_sets.target_rpe 范围
            ] } ] } ] } ]
}
```

- 字段范围与 `PlanSetBodySchema` 同口径（复用已有校验，不另写一套）。
- `exercise_id` 必须是该教练当前能用的动作（同建计划时的校验）；不通过返回 422 `invalid_exercise`。
- 不接受任何重量字段、备注、`coach_note`、`rest_seconds`、`pct_anchor`。

## 3. 接口（全部教练鉴权，只能看到和改自己的）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/coach/plan-templates` | 列表，`updated_at` 降序。每项 `{ id, name, weeks_count, training_days: boolean[][], updated_at }`，`training_days[w][d]` 表示第 w 周星期 d+1 是否训练（给缩略图用，不返回 content） |
| GET | `/coach/plan-templates/:id` | 全量 `{ id, name, weeks_count, content, created_at, updated_at }` |
| POST | `/coach/plan-templates` | body `{ name, content }` → 201 全量 |
| PUT | `/coach/plan-templates/:id` | body `{ name, content, expected_updated_at? }` 整份替换（网页自动保存用）；带 `expected_updated_at` 且不一致 → 409 `template_conflict` |
| DELETE | `/coach/plan-templates/:id` | 204 |

- 别人的或不存在的 id → 404 `template_not_found`。
- 每位教练最多 200 个模板，超出 POST 返回 409 `template_limit`。
- 非教练角色 403。

## 4. Out of Scope

- 模板共享、系统模板、分类、搜索。
- 服务端做「模板放进计划」的接口（网页用现有 batch 接口）。
- 修改 `plans.source` / `source_template_id` 语义。

## 5. 测试 seam

- 迁移测试：建表、约束（名字长度、weeks_count 范围）、删除教练级联。
- HTTP 合约（supertest）：五个接口的成功路径；他人模板 404；非教练 403；content 校验失败 422（含带重量字段、load_mode=rir、day_of_week 重复、超过 52 周）；409 冲突；上限 409；列表 `training_days` 正确。
- 真库用例按仓内现有 postgres 测试方式补一条建表 + 写入回读。

## 6. 上线

- 生产迁移前：只读确认 `plan_templates` 不存在；用仓库备份脚本全库备份并核对（同 0102 流程）；**执行迁移需 David 明确放行**，记入 `db/MIGRATIONS-APPLIED.md`。
- 回退：重部署上一镜像；0103 纯新增，旧代码可继续运行。
