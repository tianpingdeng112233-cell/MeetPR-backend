# 导入：有一天星期认不出时不再整周失败 · backend 089

定稿 · 2026-12-21 · T1 / P1。网页端配套是 meetpr-plan-web `specs/055-import-weekday-question/SPEC.md`。David 12/21 在可点屏幕稿上说「可以就这样」。

开工前先读仓根 `CONTEXT.md` 和 `CLAUDE.md`，再读 `specs/052-plan-import-ai/SPEC.md`。

## 背景

12/21 一位教练反馈：同一套版式，只有一位学员的表导不进去，每一周都显示「这一周没读懂」。

根因已用真模型复现：

- 这位学员有一天的日标签写的是 `DAY4 周末`。
- 模型把四天的星期回成 `[0, 1, 3, null]`，四天的动作全部读对。它没猜「周末」是周六还是周日，这符合提示词「没写明星期就留空」。
- `WeekSkeletonSchema` 要求同一周的 `weekday` 要么全是 null、要么全不是 null，于是整周被拒，原因记成 `BAD_OUTPUT`。
- `parseWeekSkeleton` 里的补救（`groundWeek(..., true)`）靠 `dayBlocks` 找日标签，而 `dayBlocks` 只认单独的「周一」或单独的「Day1」，不认 `DAY1 周一` 这种合写，所以补救必然失败。

模型的答案里只缺一条信息：那一天排到星期几。这条信息应该由网页去问教练，而不是把读对的 29 个动作一起扔掉。两天写了同一个星期（复制后忘了改）是同一类问题，一起处理。

回归基线在 `fixtures/weekend-week.json`：合成样表（不含真实教练数据）的一周格子、表头格子，以及 2026-12-21 `deepseek-chat` 对这份输入的原始回复。

## 接口

`POST /plan-imports/:import_id/weeks` 的请求体新增一个可选布尔字段：

```json
{ "partial_weekdays": true, "weeks": [...], "header_cells": [...] }
```

- 不带或为 `false`：行为与今天**完全一样**。发给 DeepSeek 的请求体逐字节不变，校验规则不变。这是给还开着旧页面的教练留的。
- 为 `true`：按下面三节处理。

### 1. 星期可以只认出一部分

只对「日历周」生效。日历周指模型回复里至少有一天 `weekday` 不是 null 的周。

- 有的天 `weekday` 是 null、有的不是：接受，原样返回。
- 两天或更多天 `weekday` 相同：保留 `day_index` 最小的那一天；其余几天的 `weekday` 改成 null，并各带一个 `weekday_conflict`，值是被保留那一天的 `day_index`。
- 全部是 null 的周（表里只写了 Day1–DayN）不变，仍走现有的整周选星期流程。
- 超过 7 天、`day_index` 不递增、休息日带动作，照旧拒绝。

`unreadable` 里属于这一天的条目，`weekday` 跟着这一天走（null）。

### 2. 每一天带上日标签的位置

带 `partial_weekdays` 时，在周提示词末尾追加一段，要求模型给每一天多返回一个字段：

- `label_cell: [行, 列]`，指向这一天日标签所在的格子（如 `DAY4 周末`、`周一`、`第3天`）；表里找不到日标签就填 null。
- 同时写明：「周末」「机动」「待定」这类不指向具体某一天的写法，`weekday` 填 null，不要猜；同一周其他写明了星期的天照常填。此时不再要求「要么全有、要么全没有」。

后端收到后：

- `label_cell` 必须落在这一周的 `cells` 里，并且那一格有内容，才算有效。
- 有效时，这一天的返回值带 `label: { "cell": [行, 列], "text": "<那一格的原文>" }`。`text` 取自请求里的 `cells`，不取模型的输出。
- 缺失、越界、指向空格、格式不对：这一天不带 `label`，其余照常。**不得因为 `label_cell` 有问题让整周失败。**
- 每一天都按这条规则带 `label`，不只是星期没认出来的那一天。网页问「DAY3 和 DAY4 都写了周四」时要用到另一天的标签。

返回示例（节选）：

```json
{ "weeks": [{ "index": 0, "start_date": null, "unreadable": [], "days": [
  { "day_index": 3, "weekday": 3, "rest": false, "label": { "cell": [46, 1], "text": "DAY3 周四" }, "exercises": [] },
  { "day_index": 4, "weekday": null, "rest": false, "label": { "cell": [59, 1], "text": "DAY4 周末" }, "exercises": [] }
] }] }
```

### 3. 后面的落格校验不能把这一天弄丢

`groundWeek` 及其下游在 `partial_weekdays` 下要满足：

- `weekday` 为 null 的那一天，动作不得并进别的天，也不得因为它让整周变成 `REGION_SUSPECT`。
- 表里的日标签各占一格（`周一`、`周二`、`周四`、`周末` 各一格）时同样成立。现有逻辑会把「周末」下面的动作算到「周四」那一块里，需要用有效的 `label_cell` 把这一天当成一个没有星期的日块。
- 已写明星期的天，照旧按表头校正。

## 不变的部分

- 不带 `partial_weekdays` 的全部行为。
- 大纲接口 `POST /plan-imports`、额度与次数规则、`week_calls` 计数。
- 日志仍然只记计数与结果码。日标签原文只出现在返回体里，**不得写进日志**。
- 无迁移，无新依赖，无新环境变量。

## 测试 seam

1. **`parseWeeks(model, inputs, onUsage)` + 假 `PlanImportModel`**（最高层，主 seam）。验收 1–8 在这里先红后绿，新建 `tests/services/plan-import-partial-weekdays.test.ts`，读 `fixtures/weekend-week.json`。
2. **`createDeepSeekPlanImportModel` + 假 `fetch`**（`tests/services/plan-import-deepseek.test.ts`）：验收 5 的「请求体逐字节不变」和带开关时提示词多出的那一段。
3. **路由** `tests/plan-imports.test.ts`：只补一条，`partial_weekdays` 能从请求体传到模型调用；带未知字段仍然 400。

## 验收清单

1. 基线原样（`[0,1,3,null]`，无 `label_cell`）+ 开关开：这一周成功，4 天，星期为 `[0,1,3,null]`，动作共 29 个，`unreadable` 为空，没有任何一天带 `label`。
2. 基线回复给每一天补上 `label_cell`（第四天是 `[59,1]`）：第四天带 `label.text = "DAY4 周末"`、`label.cell = [59,1]`，其余三天带各自的标签。
3. 把第四天的 `weekday` 改成 3（与第三天相同）：第三天仍是 3；第四天变成 null 且 `weekday_conflict = 3`（第三天的 `day_index`）；动作数不变。
4. 日标签各占一格的版式（测试里自造一周：A 列依次是 `周一`、`周二`、`周四`、`周末`，各自下面几行动作），模型回 `[0,1,3,null]` 并带 `label_cell`：成功，第四天的动作一个不少，没有并进周四，原因不是 `REGION_SUSPECT`。
5. 开关不带：基线得到 `PARSE_FAILED / BAD_OUTPUT`（与今天一致）；发给 DeepSeek 的请求体与改动前逐字节相同。
6. 全部是 null 的周、全部写明星期的周：开关开与不开结果相同，现有测试全绿。
7. `label_cell` 越界、指向空格、不是两个正整数：这一天不带 `label`，这一周照常成功。
8. 8 天的周，开关开：仍是 `BAD_OUTPUT`。
9. 路由：带 `partial_weekdays: true` 的请求 200；多带一个未知字段仍 400。
10. 开关开且发生上述任何一种情况时，日志里没有日标签原文。
11. `pnpm test`、`pnpm lint`、`pnpm build`（以 `package.json` 的脚本名为准）全绿。
12. （收货时由主代理做，不属于实装自测）用真 DeepSeek 跑复现包里的「DAY4 周末」样表，四周全部成功，第四天带 `label`。复现包在主代理手里，Codex 不需要 key。

## Out of Scope

- 让 `dayBlocks` 认识 `DAY1 周一` 这种合写标签并据此校正星期。本卡只保证不失败、不丢动作。
- 其他识别失败的改造（模型没响应时自动重试、内容太多时自动拆开、动作行没读懂时的选项、去掉原始格子编辑）。David 已定这些都按「询问 + 选项」重做，另出 spec。
- 「周末」该排周六还是周日的推荐顺序，由网页端决定，后端不猜。
- Global 环境。从表格导入只在国内开放。
