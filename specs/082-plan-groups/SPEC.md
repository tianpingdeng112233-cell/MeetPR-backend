# Spec 082 · 周期组 + 总览比赛成绩待处理

- 触发：plan-web spec 046（总览第二版 + 一次新建多个周期）。完整界面、文案与验收见 plan-web `specs/046-overview-v2-blocks/SPEC.md` §9、§10。
- 状态：2026-12-11 David 在可交互稿上定稿，同日 spec 定稿并要求推进到上线。级别 T2（新表 + 新接口 + 现有返回加字段）。
- 迁移：**0102**（纯新增：一张表、`plans` 一个可空列、一个索引）。

## 0. 名词

**周期组**：一次新建的几个连续周期（计划）合成的一组，有组名。组里每个周期仍是独立计划，各自编辑、各自发布、各自交接（spec 110 不变）。只建一个周期时不成组。见 CONTEXT.md。

## 1. 迁移 0102

```sql
CREATE TABLE plan_groups (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  coach_id    UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  trainee_id  UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name        TEXT        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE plans ADD COLUMN group_id UUID REFERENCES plan_groups(id) ON DELETE SET NULL;
CREATE INDEX plans_group_id ON plans(group_id) WHERE group_id IS NOT NULL;
```

- 存量计划 `group_id` 全部为 NULL（不成组），**不回填**。旧代码不读这一列，迁移先于镜像应用也安全。
- 组里的顺序不存列：按 `start_date`（相同时按 `created_at`）现算。

## 2. 接口

### 2.1 `POST /plan-groups`（教练鉴权）

一次建组 + N 份草稿计划，**同一事务**。

```json
{
  "trainee_id": "uuid",
  "name": "2027 春季备赛",
  "plans": [
    { "name": "储备期", "start_date": "2026-12-21", "end_date": "2027-01-24", "plan_weeks": 5, "anchor_weekday": 1 },
    { "name": "转化期", "start_date": "2027-01-25", "end_date": "2027-02-21", "plan_weeks": 4, "anchor_weekday": 1 }
  ]
}
```

- `plans` 每项字段与现有 `POST /plans` 完全一致（`source` 固定 `coach`、`kind` 固定 `regular`、状态 `draft`），逐项沿用现有创建校验（周数范围、日期、教练对该学员的权限、学员未解绑等）。
- 额外校验：`plans` 2–6 项；组名 1–60 字（去首尾空格）；按给定顺序首尾相接（后一项 `start_date` = 前一项 `end_date` + 1 天），否则 400 `plan_group_not_contiguous`；任何一项与该学员**已发布**计划日期重叠 → 409，错误体沿用 spec 110 的重叠格式（列出冲突计划名与起止）。
- 返回 201：`{ "group": { "id", "name" }, "plans": [PlanResponse…] }`，`plans` 按开始日期排序，每项带 §2.2 的 `group` 字段。
- 训练日不在这里建：前端拿到计划 id 后按现有单份计划的方式生成训练日。

### 2.2 计划返回加 `group`

以下返回里的每份计划都加：

```json
"group": { "id": "uuid", "name": "2027 春季备赛", "position": 1, "size": 3 } | null
```

- 覆盖：`GET /students/:id/plans`、`GET /plans/:id`、学员交接（handoff）里的计划列表、`POST /plans`、`PATCH /plans/:id`、发布返回，以及总览「在训」卡片用来取学员当前计划的那个接口（实装时找准 plan-web `OverviewWall` 的数据来源，一并加上）。
- `position` / `size` 按组里**现存**计划现算（删掉一份后其余重新编号）。组里只剩一份时仍返回 `size: 1`，前端按 `1/1` 显示。
- 学员端接口（`/students/me/...`）**不加**这个字段。

### 2.3 `GET /coach/overview-alerts` 加 `meet_prompts`

```json
"meet_prompts": [ { "student_id": "uuid", "meet_result_id": "uuid", "meet_date": "2026-12-06", "name": "省力量举锦标赛" } ]
```

- 口径与现有 `GET /coach/students/:id/meet-results` 返回的 `one_rm_prompt` **完全一致**（同一个判断函数，别另写一套）：每个在训学员最多一条，有待处理的「是否更新训练 1RM」才出现。按 `meet_date` 新的在前。
- 处理（采纳 / 不更新）仍走现有 `POST /coach/students/:id/meet-results/:meetId/one-rm-prompt`，处理后下次读取不再出现。

## 3. 删除

- 删组里的计划：`ON DELETE` 不涉及（删的是 plans 行），其余计划 `group_id` 不变，`position/size` 现算。
- 组里最后一份计划被删后组行留空（无害，不清理）。

## 4. Out of Scope

- 不做：把已有计划加入组、改组名、调组内顺序、组级发布、学员端显示。
- 不改 spec 110 的交接与重叠规则。
- Global 本次不上。

## 5. 测试 seam

- 迁移测试（`tests/migrations/0102-*.test.ts`）：表、列、索引存在；存量计划 `group_id` 为 NULL；组名长度约束。
- `POST /plan-groups` 真库测试：成功建 3 份（同事务、按日期排序、`group` 字段正确）；不相接 400；与已发布计划重叠 409 且**一份都不落库**；1 份或 7 份 400；别的教练的学员 403。
- `group` 字段：删组中一份后其余 `position/size` 重算；不成组计划为 `null`。
- `meet_prompts`：与单学员 `one_rm_prompt` 同口径（同一夹具下两处结果一致）；处理后消失。
- 上线前：带存量数据的库上跑 0102 与上述接口，老计划返回 `group: null`，教练网页第一屏正常。
