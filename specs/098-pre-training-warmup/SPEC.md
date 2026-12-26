# 098 · 练前热身：热身模板、自动带上与热身完成（跨四端契约正典）· 网页 139 / 学员端 139

Ready · 2026-12-26 · T2 / P1。David 当天在 /grill 三轮与十余版可交互稿后「定稿」。本仓是契约正典；网页见 meetpr-plan-web `specs/139-pre-training-warmup`，两端见各仓 `specs/139-pre-training-warmup`（都含 `prototype.html`）。

先读 `CONTEXT.md`、`CLAUDE.md`。本文没提到的行为一律保持现状。

## 背景

教练在表格里都写「练前热身」（灵活度、激活、呼吸），产品里没有地方放：训练日没有备注或标题字段。教练要的是写一次、以后每个训练日自动带上，并能看到学员做没做。

## 术语（写入 `CONTEXT.md`）

- **练前热身（pre-training warmup）**：训练日开始前做的一整套灵活度、激活动作，不记重量、不计容量，不算进训练日完成。
- **热身模板（warmup template）**：教练存的一套可复用的练前热身，标明自动用于哪一族动作或通用。
- 两者都不是「热身组」。热身组是某个动作正式组之前的递增组（spec 068），本功能不碰。

## 1. 拍板

| # | 决定 |
|---|---|
| 1 | 模板可标深蹲族、卧推族、硬拉族（可多选），或「通用」；通用与三族二选一；都不标 = 只能手动加 |
| 2 | 某训练日排了某族的主项或变式，标了这一族的模板自动带上；通用的每个训练日都带 |
| 3 | 教练可在某一天摘掉、手动加、调先后，只影响这一天 |
| 4 | 改或删模板，所有还没练的日子跟着变；练过的日子保留当时的样子 |
| 5 | 模板里一行一个动作：动作从动作库选，容量是自由文字，可带一句备注；可插小标题 |
| 6 | 学员整套点一次「热身完成」，不逐条勾，不能撤销 |
| 7 | 热身不算进训练日完成，不计容量、e1RM、PR，不进总览、提醒、统计；教练只在点开那一天时看到已做 / 没做 |

## 2. 数据契约

### 2.1 表（迁移，预计 `0114-warmup-templates.sql`，编号开工现场核实）

`warmup_templates`：`id`、`coach_id`（→ users，级联删）、`name`、`families TEXT[]`、`content JSONB`、`created_at`、`updated_at`、`deleted_at NULL`。索引（coach_id, created_at）。

`plan_day_warmups`：`plan_day_id` 主键（→ plan_days，级联删）、`overrides JSONB NULL`、`frozen JSONB NULL`、`frozen_at NULL`、`done_at NULL`。CHECK：`done_at` 非空时 `frozen` 必须非空。

只加表，不改存量列、不回填。附回滚段。`src/db/types.ts` 补类型。上生产由 David 放行。

### 2.2 模板内容

```json
{ "items": [
  { "kind": "heading", "text": "灵活度" },
  { "kind": "exercise", "exercise_id": "…", "volume": "2 组 × 10", "note": null }
] }
```

- `name` 去首尾空白后 1–60 字。`families`：`squat` / `bench` / `deadlift` 去重的子集，或恰好 `["all"]`，或 `[]`。
- `items` 0–60 项；`text` 1–40 字；`volume` 0–40 字；`note` 0–120 字，空串存 `null`；含控制字符或孤立代理码 → 422。不接受多余的键。
- `exercise_id` 必须是这位教练可见的动作（系统或自己的）；同一动作可以出现多次。存的时候服务端把动作的 `name`、`name_en` 一起记进该项，动作以后被删、改名也还能显示。响应优先给目录现名，查不到用记下的名字。
- 每位教练未删除的模板最多 100 套，超过 409 `warmup_template_limit`。

### 2.3 模板接口（仅教练，只碰自己的；别人的一律 404）

| 接口 | 说明 |
|---|---|
| `GET /warmup-templates` | 未删除的全部，带内容，按 `created_at, id` 升序。这个顺序就是一天里多套热身的默认先后 |
| `POST /warmup-templates` | 新建。可带客户端生成的 `id`（uuid）；同一教练重发同一 `id` 返回已有的那套，不重复建 |
| `PUT /warmup-templates/:id` | 整份替换，带 `expected_updated_at`；对不上 → 409 `warmup_template_conflict` 并带服务端当前内容 |
| `DELETE /warmup-templates/:id` | 软删除，幂等 |
| `POST /warmup-templates/:id/restore` | 撤销删除，`id` 与 `created_at` 不变 |
| `GET /warmup-templates/:id/usage` | `{ "days": N }`：这位教练所有学员的已发布计划里，日期在今天及以后、还没定格、会带上这套的训练日数 |

模板改动不推送、不改 `plans.updated_at`。

### 2.4 一天带哪些热身（唯一规则，纯函数）

`contract-samples.json` 是黄金样例，后端与网页各跑一遍，逐条相等。

输入：未删除的模板（按 §2.3 顺序）、当天动作的族（`exercises.main_lift_family` 非空的去重）、当天动作数、`overrides`。

1. 休息日、占位日、没有动作的日子：没有热身。
2. 自动：`families` 含 `all`，或与当天的族有交集。
3. 结果 = （自动 ∪ `added`）− `removed`，只留还存在的模板。
4. 先后：没有 `order` 时按模板顺序；有 `order` 时先按 `order`，不在里面的按模板顺序接在后面。

`overrides`：`{ "added": [uuid], "removed": [uuid], "order": [uuid] | null }`，每个数组最多 100 个、不重复。三者都空等于 `null`。引用了已删除或不存在的模板不报错，计算时忽略（删除可以撤销）。引用别的教练的模板 → 422。

### 2.5 定格

「练过」= 这一天被**定格**：把当时算出来的模板名和内容整份存进 `frozen`，以后模板怎么改都不变。

- 时机（谁先到算谁，只定格一次，与触发它的写入在同一事务）：① 学员点「热身完成」；② 这一天写入第一条真实打卡；③ 这一天生成完成记录（手动、自动、静默）。
- ②③ 只在请求头 `X-MeetPR-Caps` 含 `warmup` 时定格。旧版 App 的学员看不到热身，不能替他记成「没做」。
- 触发时这一天之前已经有打卡或完成记录、却没有定格 → 不补，这一天视为没有热身。导入历史和系统补齐不触发定格。
- 当时算出来没有热身 → 不建行。
- 撤销训练日完成、删掉打卡，都不解除定格，也不动 `done_at`。

读一天时：有 `frozen` → 用它；没有 `frozen` 但有打卡或完成记录 → 没有热身；其余 → 按 §2.4 现算。**所以上线前练过的日子不会冒出热身。**

### 2.6 训练日的手动调整

- `days/batch`：`upsert_days[]` 加可选 `warmup_overrides`；另加顶层可选 `day_warmups: [{ day_id, warmup_overrides }]`，给只改热身、不重建当天的情况用。缺省 = 不改，`null` = 清掉。
- `days/batch` 把训练日删掉重建。同一份计划里被删的训练日与新建的训练日同周同星期时，**整行 `plan_day_warmups` 挪到新的一天**（`overrides`、`frozen`、`done_at` 都在），做法参照现有 `plan_day_shifts` 的改挂；重建请求带了 `warmup_overrides` 时只覆盖 `overrides`。旧网页不带这个字段，也不能把它弄丢。
- 已定格、已有打卡或已完成的一天，收到 `overrides` 时静默跳过，不报错，响应以服务端为准（学员刚开练，教练的页面还没刷新）。
- 占位日就地改成训练日的路径同样接受 `warmup_overrides`。
- `day_warmups` 里不属于这份计划的 `day_id` → 404 `PLAN_NOT_FOUND`，整批不写。只有 `day_warmups` 的请求照样推进 `plans.updated_at`，不触发「计划更新」推送。
- 计划模板（spec 083）不带这些调整，放进计划后按 §2.4 重新自动带。

### 2.7 读出

计划响应的能力标记新增 `warmup`。学员不带标记时，响应与今天逐字段一致。

学员带标记、教练视图（一直）都多：

- 计划级 `warmup_contents`：`{ "<key>": { "name", "items": [...] } }`。`key` 是内容的短散列，相同内容只出现一次，避免几十天重复同一份。
- 训练日级 `warmup`：`null` 或 `{ "keys": ["…"], "done_at": "…" | null }`，按先后排好。

教练视图里，没定格的日子 `warmup` 为 `null`，由网页按草稿现算；另加 `warmup_overrides`（或 null）与 `warmup_frozen`（布尔）。没定格、但已有打卡或完成记录的日子 `warmup_frozen` 为 `true`、`warmup` 为 `null`，网页据此不显示热身。

模板改动不推进 `plans.updated_at`，所以任何按它判断「计划没变」的缓存、条件请求或摘要，都不能让学员下次刷新时拿到旧热身。开工先全仓查一遍，结论写进 JOURNAL。

### 2.8 热身完成

`POST /plans/days/:dayId/warmup/complete`（仅这份计划的学员，计划须是已发布）。

- 首次：需要时定格，写 `done_at`，返回该天的 `warmup` 与 `warmup_contents`。
- 重复：返回第一次的结果，时间不变。没有撤销接口。
- 没有热身 → 409 `WARMUP_NOT_AVAILABLE`。其他错误码与 `days/:dayId/complete` 一致。
- 任何日期都能点（提前、补点都行）；这一天已经完成也能点。
- 不建训练日完成记录，不触发静默完成，不推送，不计入任何统计。

## 3. 验收清单

- [ ] 仓内 lint / typecheck / test / build 全绿。
- [ ] 迁移在干净库与含存量数据的库上都能应用；存量表逐列不变；回滚段可执行。
- [ ] `contract-samples.json` 全部通过。
- [ ] 模板增删改查、恢复、上限、版本冲突、重复 `id`、别人的模板 404、§2.2 每条禁止输入 422。
- [ ] 动作改名、自建动作删除后，模板与已定格的日子仍能显示名字。
- [ ] §2.5 三个时机各有用例；定格后改、删模板该天不变，没定格的天跟着变；旧版 App 打卡不定格。
- [ ] §2.6：旧网页（不带新字段）重建同一天后 `overrides`、`frozen`、`done_at` 都在；只改热身的请求不重建动作（动作 id 不变）；已开练的天静默跳过。
- [ ] 学员做完热身、还没打卡，教练随后改了当天动作并更新计划：学员仍是「已完成」，内容仍是当时那份。
- [ ] `complete` 重复、并发两次、休息日、别人的计划、草稿计划、没有热身。
- [ ] 热身完成前后，训练日完成、周完成率、活跃账本、e1RM、教练总览与提醒的结果逐项相等。
- [ ] ★ **带历史的老用户**：上线前练到一半的已发布计划（含完成、部分打卡、退让组、参照组、改过日期），教练新建通用模板后：练过和练了一半的天没有热身，没练的天有；学员不带标记时响应逐字段不变。
- [ ] 教练账号注销、学员匿名化路径不因新表报错。

## 4. 测试 seam

1. plans 路由层 supertest（`days/batch`、计划读取、`complete` 现有测试处）。
2. 模板路由照 `plan_templates` 现有测试。
3. §2.4 纯函数单测，数据来自 `contract-samples.json`。
4. `tests/migrations/` 现有模式。

先红后绿，不新开测试层。

## 5. 上线顺序

后端先部署（迁移由 David 放行）→ 两端随下一班车 → 网页。网页放在最后：教练一建模板，还没更新 App 的学员看不到热身，教练会以为已经发到了。网页具体哪天上由 David 放行时定。

## Out of Scope

- 手动热身组（spec 068）的任何改动；自动计算热身重量。
- 动作示范视频与讲解、热身计时、热身视频。
- 从表格导入热身；MeetPR 官方模板；教练之间分享模板。
- 学员自己改热身；热身完成的撤销。
- 热身数据进总览、提醒、统计。
- iOS 教练端。
