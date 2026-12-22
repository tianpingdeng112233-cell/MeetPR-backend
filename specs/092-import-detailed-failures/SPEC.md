# 导入：读不出来时先自己拆开重读，剩下的说清原因 · backend 092

定稿 · 2026-12-22 · T2 / P1。网页端配套是 meetpr-plan-web `specs/059-import-questions/SPEC.md`，可交互稿在同目录 `design/import-questions.html`。David 12/22 看过四版后说「定稿」。

开工前先读仓根 `CONTEXT.md`、`CLAUDE.md`，再读 `specs/052-plan-import-ai/SPEC.md` 和 `specs/089-import-partial-weekdays/SPEC.md`。

## 背景

12/21 David 定：系统认不出来的地方，直接问教练，不让教练改原始格子。089 先做了「星期几」。12/22 他看到「W4 没读出来，先怎么办」这张卡时又问：「怎么还会有读不出来的？如果实在读不出来也应该给出原因」。

现状的三个问题：

1. 整周失败只有四个笼统的原因码。内容太长、格式不对这两种，把一周按天拆开再读多半能读出来，现在只会原样重读一次。
2. 单个动作不合格时，后端把已经读到的字段全部丢掉，只回坐标和原因。网页没法只问缺的那一项。
3. DeepSeek 拒绝请求（401 密钥无效、402 余额不足、403）被记成 `BAD_OUTPUT`，教练看到「这一周没读懂」，以为是表写错了。

另外，日志只记 `PARSE_FAILED` / `OK`，线上到底是哪种失败占多数，现在查不出来。

## 接口

`POST /plan-imports/:import_id/weeks` 请求体新增三处，都是可选：

```json
{
  "detailed_failures": true,
  "weeks": [
    { "index": 1, "cells": [], "day_starts": { "axis": "row", "at": [27, 32, 36] } },
    { "index": 3, "cells": [], "only_days": [2] }
  ],
  "header_cells": []
}
```

- `detailed_failures`：为 `true` 时启用本 spec 的全部新行为，并且等同于 `partial_weekdays: true`。不带或为 `false` 时行为不变，见「兼容」。
- `day_starts`：教练指出的每天开始的行号或列号。`axis` 是 `row` 或 `col`；`at` 是 1–7 个严格递增的正整数。
- `only_days`：只重读这几天，值是 `day_index`。1–7 个，不重复。
- 后两个字段只在 `detailed_failures: true` 时合法，否则 400。

一次请求仍然只占一次 `week_calls`，内部拆多少次都不多占。额度规则不变。

### 整周结果

读出来的周，形状同 089，另有两点不同：

- 某一天读不出来时，`days` 里仍有这一天，`rest: false`、`exercises: []`，并带 `failed: "INCOMPLETE"` 或 `failed: "SERVICE_UNAVAILABLE"`。它的 `weekday`、`label` 照填，其他天照常返回。
- `unreadable` 的条目多了内容，见「动作」。

整周都没读出来时：

```json
{ "index": 2, "error": "PARSE_FAILED", "reason": "REGION_SUSPECT", "evidence": { "cell": [67, 1], "text": "WEEK 4" } }
```

`detailed_failures` 下 `reason` 只会是这三种：

| reason | 含义 | evidence |
| --- | --- | --- |
| `SERVICE_UNAVAILABLE` | 识别服务没响应或拒绝了请求 | 无 |
| `DAYS_UNCLEAR` | 整周读不出来，又找不到每天从哪开始，没法拆 | 无 |
| `REGION_SUSPECT` | 这一块不是完整的一周 | 能指出混进来的另一周时才有：那一格的坐标和原文 |

`MODEL_BUSY`、`OUTPUT_TOO_LONG`、`BAD_OUTPUT` 不再出现在 `detailed_failures` 的返回里。

### 动作

`unreadable` 每一条多带 `parsed`，把能单独通过校验的字段都带回来，不合格的填 `null`：

```json
{
  "day_index": 1, "weekday": 0, "source_cells": [[8, 1], [8, 2]],
  "reason": "SETS_VALUES_MISMATCH",
  "detail": { "track": "weight", "sets": 4, "got": 3 },
  "parsed": {
    "name": "哈克深蹲", "sets": 4, "reps": "8",
    "intensity_kind": "rpe", "intensity_values": ["7", "7", "7", "7"],
    "weight_values": ["100", "105", "110"],
    "note": "", "family_guess": "squat", "flags": []
  }
}
```

- `SETS_VALUES_MISMATCH` 时，个数对不上的那条线**原样带回**，不置空。
- `sets` 为 0 时 `parsed.sets` 填 `null`；`reps` 为空串时填 `null`。
- `OTHER` 按实际情况换成具体原因，只有都不符合时才留 `OTHER`：
  - `MERGED_ROWS`：一个动作吞了两行名字。`detail: { "names": [{ "cell": [20, 1], "text": "传统硬拉" }, { "cell": [21, 1], "text": "罗马尼亚硬拉" }], "exercises": [<完整动作>, <完整动作>] }`。`exercises` 是按各自那一行的来源格重读出来的两个动作；重读失败的那个填 `null`。这次重读在现有的一次纠错之后做，每一行最多请求一次，计入下面的上限。
  - `UNSPLIT_SETS`：一行里写了几段处方，没拆开。`detail: { "segments": [{ "sets": 1, "reps": "5", "weight": "100" }] }`，按原表顺序；没写重量时 `weight` 为 `null`。
  - `INVALID_REPS`：次数写法不合规。`detail: { "value": "<原文>" }`，原文取自来源格；来源格里找不到时 `value` 为 `null`。
- `INVALID_NUMBER` 在来源格里找不到原文时，`detail.value` 为 `null`，不再退回 `OTHER`。

#### 单个动作的原表核对

仅在 `detailed_failures: true` 时启用。整周提示词 `DETAILED_WEEK_PROMPT` 在 `PARTIAL_WEEK_PROMPT` 后追加以下优先规则。按天的 `DAY_PROMPT` 在这些规则之后追加单日要求。普通和部分星期模式的原提示词保持不变。

- 只写名字的训练内容（如「髋部激活」「泡沫轴放松」）也要返回，`sets=0`、`reps=""`。分组标题、表头和整句说明不返回。**名字为空、只有组次的行仍是上一动作的追加组**，作为同名的另一个动作返回。
- 缺组数时 `sets=0`，照填表里的次数、重量和强度，数组长度不受组数限制。重量、强度与组数不符时照填实际个数，不补、不删、不清空、不放入 `unparsed`。`note` 只放原表内容，不写模型解释。

后端对整周和单日回复都执行以下检查，即使模型没有遵守提示词也能保留原表信息。

1. 若重量或强度数组为空，且对应 `unparsed` 项的 `text` 整串是数字或数字列表，用 `/`、`、`、`,`、`，` 分隔，逐段校验整数或小数。`*n` 表示该值共重复 n 次，如 `57.5/65/57.5*2` 展开为四个值。恢复到原数组并移除该项，其他项不动。按实际个数校验，4 组只写 `100/105/110` 时返回 `SETS_VALUES_MISMATCH`、`got: 3` 和三个原值。缺组数仍报 `MISSING_SETS`。
2. 对 `MISSING_SETS`，只补 `parsed` 里为空的重量或强度数组。按来源行在同一块里找上方最近的表头，没有才看 `header_cells`。只从「重量」「重量(kg)」「预期重量」「weight」「load」和「RPE」「RIR」列读数字或上述数字列表，强度种类随列名。已有值不覆盖，认不出表头、不在本日列内或不是完整数字列表都不补。
3. 整行只有一个名字格，且没有任何动作或失败项的 `source_cells` 引用它时，先按同一天其他动作的名字确定动作名列。只有在该列里才补一条 `MISSING_SETS`，来源为这个格子，`parsed` 仅 `name` 有值。排除日标签、周标签、表头、休息、分组标题、整句说明、超过 12 个字或含句号、逗号、分号的内容。分组标题包括热身、激活、主项、辅助、辅助项、力量、放松、拉伸、有氧、备注，以及这些词加中英文冒号的写法。
4. 对动作和失败项的 `note`，按中英文分号、`·` 或换行分段。只删除在来源行的所有格子中都找不到、且匹配 `未写|未写明|仅列|仅\s*\d+\s*个|无法|不匹配|未展开|留空` 的段。教练原文和其他段（含繁简转换、规范化写法）保留。

## 读一周的顺序

只在 `detailed_failures: true` 时这样做。

1. **先整周读**，规则同 089。成功就结束；`OTHER` 的一次纠错照旧。
2. **服务问题**（断网、429、5xx）：等 2 秒重试一次，还不行就是 `SERVICE_UNAVAILABLE`。401、402、403 不重试，直接是 `SERVICE_UNAVAILABLE`。
3. **超时或输出被截断**：不原样重读，直接按天拆。单次 60 秒超时多半是这一周太长。
4. **输出不合格**：原样重读一次，还不行就按天拆。
5. **模型说范围可疑**：
   - 先用代码找证据：这一块里有第二个周标签（`WEEK 4`、`W4`、`第4周` 这类单独一格的写法），或有两个不同周的日期。
   - 如果第一个周标签就在这块的最前面，并且第二个周标签能用一整行或一整列切开，就切掉第二周的部分，再读一次。
   - 切不了或切完仍可疑：能找到日标签就按天拆；拆出来至少一天有动作，就按拆开的结果返回。否则返回 `REGION_SUSPECT`，有证据就带 `evidence`。

带 `day_starts` 或 `only_days` 时跳过整周读，直接按天拆。

### 按天拆

- 没有 `day_starts` 时，每次按天拆都先用 `findSecondWeek` 检查范围。能切掉第二周就先切，再识别日标签并编号，最后才按 `only_days` 筛选。这样首次拆读和用原始格子重读时，同一天的 `day_index` 一致。
- 一格可以只写一种日标签，也可以连写几种，如 `周一`、`DAY1`、`第3天`、`DAY1 周一`、`2026-01-05 周一`、`DAY4 周末`。
- 以 `DAY n`、`第 n 天` 开头时，序号后可以用空格或标点隔开，再写不超过 12 个字的说明，如 `DAY1 腿日`、`DAY 2 - 推`、`第3天 深蹲`。这条规则不适用于星期和 `D1` 这类缩写，`周二减7.5`、`星期三 说明`、`D1 腿日` 都不算日标签。`第1天：周一 腿日` 写明了周一，`DAY1 周二减7.5` 只取序号，不从说明推断星期。
- 同一天的标签可以分写在左右或上下两格，横排的多天也可以分两行写。两格之间没有训练内容（空白或只写「休息」）且标签互补时，合为一天。互补的组合有三种，分别是序号和星期、序号和日期、日期和与其相符的星期。相邻的 `周一`、`周二` 仍是两天，周一没内容就是休息日。
- 合并时 `label` 取左边或上面第一格的坐标和原文，`weekday` 取写明的星期或日期对应的星期。两格都随该天发给模型，判断休息日时都不算训练内容。
- 合并后各天的首格必须同在一行或同在一列，按 1–7 天判断。
- 这个判断写成新函数，**不要改 `dayBlocks`**，它还管着旧路径的校正。
- 有 `day_starts` 时只用它，不找日标签。
- 每天的格子 = 这一天的块 + 不属于任何一天的格子（第一天之前的列头，或几天共用的动作名列）。
- 每天单独请求一次，提示词在 089 那版后面补一句「这次只给了一天，`days` 只返回一个」。模型返回多个 `days` 时，动作按顺序并成一天。
- `day_index` 是块的顺序，从 1 起。`weekday` 先看日标签写没写，没写再用模型的，都没有就是 null。星期相同按 089 处理。
- 各天单独校验和校正，再合成一周。某天输出不合格重读一次，还不行这天就是 `failed: "INCOMPLETE"`；服务问题或超时是 `failed: "SERVICE_UNAVAILABLE"`。
- 块里没有任何动作内容（空的、只写「休息」）按休息日处理，不请求模型。
- 每一天都因为服务问题失败：整周返回 `SERVICE_UNAVAILABLE`。
- 找不到日标签、也没有 `day_starts`：因超时或截断来的返回 `DAYS_UNCLEAR`；因输出不合格来的也返回 `DAYS_UNCLEAR`。

### 上限

- 一次 HTTP 请求里同时进行的模型调用不超过 8 个。
- 请求开始 90 秒后不再发起新的模型调用，没读的按服务问题处理。现在最坏情况是 180 秒，改完最坏约 150 秒。

## 兼容

- 不带 `detailed_failures`：发给 DeepSeek 的请求体逐字节不变，返回结构不变。还开着旧页面的教练不受影响。
- 唯一的例外：401、402、403 从 `BAD_OUTPUT` 改成 `MODEL_BUSY`，不再重试。旧页面会显示「DeepSeek 暂时没响应」。大纲接口 `POST /plan-imports` 同样处理。

## 日志

`plan_import` 那条日志增加计数，用来回答「线上到底是哪种读不出来」：

- `week_failures`：按 `reason` 计数。
- `day_failures`：按 `failed` 计数。
- `unreadable`：按 `reason` 计数。
- `split_weeks`：按天拆过的周数。
- `provider_status`：DeepSeek 返回 401、402、403 时记状态码，并用 `error` 级别单独记一条，方便告警。

仍然不得记录任何单元格原文、日标签、动作名、`evidence.text`。

## 不变的部分

额度、`week_calls` 上限 8 次、大纲识别的流程。无迁移，无新依赖，无新环境变量。

## 测试 seam

1. **`parseWeeks(model, inputs, onUsage)` + 假 `PlanImportModel`**（主 seam）。新建 `tests/services/plan-import-detailed-failures.test.ts`，验收 2–14 在这里先红后绿。等待和 90 秒上限用假计时器。
2. **`createDeepSeekPlanImportModel` + 假 `fetch`**：验收 1、2、3 里和 HTTP 状态、请求体有关的部分。
3. **路由** `tests/plan-imports.test.ts`：新字段能传到底、非法组合 400、一次请求只占一次 `week_calls`、日志计数。

基线数据用 `specs/089-import-partial-weekdays/fixtures/weekend-week.json`，只读不改；其余合成。

## 验收清单

1. 不带 `detailed_failures`：普通和纠错请求体与改动前逐字节相同（沿用 089 的摘要测试），现有测试除第 2 条涉及的断言外全绿。
2. DeepSeek 返回 402：只请求一次。带开关得 `SERVICE_UNAVAILABLE`；不带开关得 `MODEL_BUSY`；日志有 `provider_status: 402`。
3. 429 一次后成功：这一周正常返回。连续两次 429：`SERVICE_UNAVAILABLE`，没有按天拆。
4. 整周截断、三天各自成功：返回完整三天，动作数与三次回复之和一致，没有 `failed`。整周只请求过一次。
5. 整周两次输出不合格、按天拆后第二天仍不合格：第一、三天正常，第二天 `failed: "INCOMPLETE"`、`exercises: []`，`weekday` 和 `label` 正确。
6. 日标签写成 `DAY1 周一`：能拆。日标签在同一行、几天横着排、动作名在最左共用一列：能拆，每天的请求都带共用列。
7. 整周不合格且没有日标签：`DAYS_UNCLEAR`。同样的格子带 `day_starts: { axis: "row", at: [27, 32, 36] }`：不再整周请求，返回三天，`day_index` 为 1、2、3，边界正确。`axis: "col"` 同样成立。
8. `only_days: [2]`：只请求第二天，返回里只有 `day_index` 为 2 的那天。
9. 模型说范围可疑，块的最前面是 `WEEK 3`、后面有 `WEEK 4`：切掉后重读成功，结果不含第四周的动作。切完仍可疑且拆不出动作：`REGION_SUSPECT` 带 `evidence.text = "WEEK 4"`。没有第二个周标签：不带 `evidence`。
10. 4 组只有 3 个重量：`parsed.weight_values` 是原来那 3 个，其余字段齐全。没写组数、没写动作名：各自那一项为 `null`，其余齐全。
11. 一个动作吞了两行名字、纠错后仍如此：`MERGED_ROWS`，两个名字的坐标和原文正确，`exercises` 有两个动作。
12. `100*5/110*3` 没拆开：`UNSPLIT_SETS`，两段依次是 `100 × 5`、`110 × 3`。次数写 `看情况`：`INVALID_REPS`，`value` 是原文。
13. 12 周都要按天拆：同时进行的模型调用不超过 8 个。
14. 90 秒后不再有新调用，没读的天或周是 `SERVICE_UNAVAILABLE`，已读的照常返回。
15. 一次请求内部拆了多次，`week_calls` 只加 1。
16. 日志有各项计数，不含任何合成表里的动作名、日标签、周标签。
17. `day_starts` 或 `only_days` 单独出现而没有 `detailed_failures`、`at` 不递增、超过 7 个：400。
18. `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` 全绿；`pnpm test` 除沙箱监听限制外无新增失败。
19. （收货时由主代理做）用真 DeepSeek 跑：089 复现包的「DAY4 周末」表结果与现在一致；一张故意超长的合成周表能按天读全；一张没有日标签的合成表能用 `day_starts` 读出来。Codex 不需要 key。

## Out of Scope

- 大纲阶段「整张表没找到训练周」的改造。
- 把 `dayBlocks` 改成认识合写日标签。
- 换模型、改识别提示词的动作规则。
- 服务失败时退还 `week_calls`。
- Global 环境。从表格导入只在国内开放。
