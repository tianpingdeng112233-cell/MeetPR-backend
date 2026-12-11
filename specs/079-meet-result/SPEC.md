# 123 — 比赛成绩（backend 079）

- **状态**：Confirmed（2026-12-06 /grill，David「确认」）+ 定稿（屏幕稿，2026-12-08 David「定稿」；本次跳过可交互稿，按 David 意见直接定稿）。可派四仓卡。
- **来源**：学员比完赛后没有地方留成绩；教练排下个周期时最需要的输入就是这场比赛的结果。
- **分级**：T2（新表、新接口、四仓）/ P1，随下一班车。四仓：backend / iOS / Android / plan-web。
- **正典范围**：本文件管学员录入、查看比赛成绩，成长页的「我的比赛」入口与 e1RM 图上的比赛点，赛后提醒卡，以及教练网页的只读展示和「采纳为训练 1RM」。目标比赛（`is_competing` / `competition_date` / `target_weight_class`）的现有编辑入口与「比赛 / 体重条」不变，本文件只规定录完后如何清空它。
- **词汇**：见各仓 CONTEXT.md：比赛成绩、总成绩、九把、裁判灯、GL 分、训练 1RM、Total（三项合计 e1RM）。本 spec 合入时一并修订。

先读各仓根 CONTEXT.md、AGENTS.md / CLAUDE.md。屏幕定稿见同目录 `approved-screens.html`（静态导出，浏览器直接打开）与 `assets/`。

## 已核实的现状（2026-12-08，各集成分支）

- 后端没有任何比赛成绩表，也没有 GL / Wilks / DOTS 计算。
- 目标比赛存在 `student_onboarding_profiles`：`is_competing`、`competition_date DATE`、`target_weight_class TEXT`（没有比赛名称、没有协会）。学员经 `PUT /students/me/onboarding` 修改。
- 性别 `student_onboarding_profiles.gender`：`'male' | 'female' | 'other'`，可为空。
- 训练 1RM 存在同表 `squat_1rm_kg / bench_1rm_kg / deadlift_1rm_kg`；学员完成问卷后锁定，唯一写入口是教练 `PUT /coach/students/:id/one-rm`（`setStudentOneRm`）。
- 体重记录：`body_weight_records`（0071），`/students/:id/body-weights`。
- 协会与体重级别列表：安卓已有 CPA / IPF / IPL / WP 及各自级别表；iOS 开工时对齐同一份。
- 训练页「比赛 / 体重条」：iOS `BodyWeight/MeetWeightStrip.swift`，安卓 `features/training/MeetWeightStrip.tsx`。
- 成长页：iOS `Features/TrainingHistory/`（`TrainingHistoryView`、`GrowthE1RMCard` 等），安卓 `features/history/GrowthScreen.tsx`。e1RM 图：iOS `DesignSystem/Components/Charts/E1RMChart.swift`，安卓 `design/E1RMChart.tsx`。
- 数字面板（spec 105）：iOS `TodayWorkout/WorkoutKeypad*.swift`，安卓 `design/NumberPad.tsx`。
- 奖励页：iOS `TodayWorkout/SessionSummaryView.swift` 一带，安卓 `design/TrainingRewardMotion.tsx` + `features/training/CompletionControls.tsx`。
- 教练网页学员侧栏：`src/features/plan-editor/components/ContextRail.tsx`（1RM 行标签现为「自报」，字符串 `strings-stats.ts selfReport`）。

## 规则

### R1 比赛成绩的内容

- 必填：比赛名称、日期（不晚于今天）、协会（CPA / IPF / IPL / WP 单选）、体重级别（按协会与性别给出列表）、称重体重（kg，两位小数）、装备（无装备 / 装备，默认无装备）。
- 选填：名次（正整数）。
- 成绩有两种填法，由学员在表单里切换，默认「最好成绩」：
  - **最好成绩**：三项各填一个重量，或点「无成绩」。
  - **九把**：三项各三把，每把一个重量。「记录裁判灯」开关默认开：开时每把记三盏灯（左、主裁、右），默认全白，点一下变红；**两盏及以上白灯算成功**。开关关时每把记「成功 / 失败」，默认成功。没填重量的一把视为没上场。
- 九把模式下每项的最好成绩 = 成功的最重一把；一项没有成功的一把就是「无成绩」。
- **总成绩** = 三项最好成绩之和；任一项无成绩则没有总成绩。
- **GL 分**（IPF GL，2020 系数）= 总成绩 × 100 ÷ (A − B·e^(−C·称重体重))：

  | 性别 · 装备 | A | B | C |
  |---|---|---|---|
  | 男 · 无装备 | 1199.72839 | 1025.18162 | 0.00921 |
  | 女 · 无装备 | 610.32796 | 1045.59282 | 0.03048 |
  | 男 · 装备 | 1236.25115 | 1449.21864 | 0.01644 |
  | 女 · 装备 | 758.63878 | 949.31382 | 0.02435 |

  保留两位小数。没有总成绩、或性别不是男 / 女时，没有 GL 分。参考值：女 · 无装备 · 75.40 kg · 512.5 → **101.42**；男 · 无装备 · 83 kg · 700 → **96.90**；男 · 装备 · 105 kg · 900 → **91.99**；女 · 装备 · 63 kg · 500 → **90.27**。
- 资料里性别为空时，表单顶部多一行「性别 男 / 女」必选，保存时写回资料。性别为 `other` 时不问、不出 GL 分。
- 重量为 0.5 kg 的倍数，0 < 重量 ≤ 600。
- 只做三项赛。可以补录以前的比赛。保存后可在比赛详情里修改；本期不做删除。
- **比赛成绩永远不会自动改训练 1RM。**

### R2 服务端是唯一算账方

最好成绩、总成绩、GL 分由服务端在每次保存时算出并存下；客户端表单里实时显示的总成绩与 GL 分只是预览，算法必须与服务端一致（同一组参考值做单测）。

### R3 目标比赛与赛后提醒

- **待录入**：`is_competing = true` 且 `competition_date` 早于今天（学员本地日期），并且还没有一份 `from_target = true` 且 `meet_date = competition_date` 的比赛成绩。
- 从待录入进入表单时，日期、体重级别按目标比赛预填，`from_target = true`；保存成功后服务端在同一事务里清空目标比赛（`is_competing = false`、`competition_date = NULL`、`target_weight_class = NULL`），训练页的「比赛 / 体重条」随之消失（现有规则）。
- **赛后提醒卡**（训练页，标题行与周条之间）：待录入且 `competition_date ≥ 本机首次运行含本功能版本的日期` 时出现，标题「比赛辛苦了」，副标题「日期 · 协会 级别」，下方整宽「录入成绩」按钮进表单。卡右上角可关；关掉后这一场不再出现（本机记录，按比赛日期记）。升级前就已过去的比赛日不出卡，只在成长页显示待录入。
- 「设下一场」：打开现有的目标比赛编辑（与「我的」页现有入口同一个），不新写编辑器。

### R4 入口与页面

1. **成长页顶部「我的比赛」行**（在 E1RM 曲线卡之上，暖色底）：
   - 待录入：「我的比赛」+「MM-DD · 协会 级别」+ 金点「待录入成绩」+ 箭头，点整行进表单（`from_target`）。
   - 有成绩：「我的比赛 N 场 · GL x」+ 右侧最好总成绩大号数字，点整行进「我的比赛」页。
   - 都没有：「我的比赛」+ 灰字「记录一场比赛」+ 箭头，进「我的比赛」页（空列表 + 补录）。
2. **「我的比赛」页**：顶部 BEST TOTAL 卡（最好总成绩、GL、三项、日期 · 名称）与「设下一场」；下面「全部比赛 · N」+ 右侧「+ 补录」浅金胶囊按钮；列表按日期倒序，每行：名次圆片（单色浅金底棕字，无名次时不显示）、名称、最好总成绩那一场带描边「PR」小标、「日期 · 协会 级别」、总成绩（无总成绩显示「—」）、「深蹲 / 卧推 / 硬拉 · GL」（无成绩的一项显示「×」）。点行进详情。
3. **录入表单**：按定稿两屏（最好成绩 / 九把）。底部固定：总成绩（棕色）与 GL 实时预览、铅笔图标提示「保存后可在比赛详情里修改」、黑色「保存」。九把模式三项 × 三把格子，每格像输入框（浅底描边），显示重量与裁判灯；各项成功的最重一把浅金底；失败的一把灰字删除线。
4. **点一格弹出的面板**：标题「深蹲 · 第二把」+ 关闭；「重量 kg」输入框获得焦点（金色描边 + 光标），弹出与训练页同款的数字面板（复用 spec 105 组件的外观与按键，不用系统键盘）；面板右列「下一把」（副标题为下一格，如「深蹲 第三把」，跳到下一格继续填）与黑色「完成」。输入框和面板之间是「裁判灯」：三个圆形按钮，下标「左 / 主裁 / 右」，白灯白底灰描边带投影，红灯实心红；灯开关关时换成「成功 / 失败」两段切换。
5. **裁判灯在格子与详情里的画法（定稿 B）**：三个 9 pt 圆点并排；白灯 = 白底 + 1.5 pt 灰描边（#8A919C）+ 轻投影，红灯 = 实心红（#F04438）。不记灯的比赛不画灯。
6. **存档页**（只在新建保存成功后出现；编辑保存后回详情页，不出存档页）：结构仿今日训练完成。奖牌在「雕刻斜纹」「月桂环」两款里**随机**出一款（`assets/medal-ridges.*`、`assets/medal-laurel.*`，中间压印深金色 MeetPR 定稿字标）；「比赛成绩已存档」；名次圆片 +「名称 · 第 N 名」（无名次只显示名称）；总成绩大号单色棕；「总成绩」；一行「深蹲 x · 卧推 y · 硬拉 z」；一行小灰「GL x」；新纪录条（皇冠）；黑色胶囊「查看比赛详情」；「完成」回成长页。无总成绩时大号数字换成「无总成绩」，不出 GL 与新纪录条。
7. **详情页**：头部返回、名称、「MM/DD · 协会 级别 · 装备 · 称重 x」、名次圆片；暖色总成绩卡（总成绩、GL、「比上一场 ±x」——与日期更早的最近一场有总成绩的比赛比，正数绿色、负数灰色，没有上一场不显示）；记录条（见 R5）；记了九把时显示「九把 · 成功数 / 上场数 成功」与 3 × 3 格子，只记最好成绩时显示三项三行；底部白色胶囊「编辑成绩」（铅笔图标）进表单。
8. **e1RM 曲线**：在比赛日期的位置打比赛点（金色描边圆点）。「合计」页签标总成绩，单项页签标该项最好成绩；点比赛点显示「MM/DD 名称 总成绩/单项」。不改任何计算，不改纵轴口径。
9. 「我的」页不加任何比赛成绩内容（2026-12-08 David 改拍）。

### R5 新纪录（只在比赛成绩之间比）

- **总成绩新纪录**：这一场的总成绩高于所有日期更早的比赛的总成绩，且之前至少有一场有总成绩。存档页文案「总成绩新纪录 · 比上一场 +x kg」（x = 与日期更早的最近一场有总成绩的比赛之差）。
- **单项新纪录**：某项最好成绩高于所有日期更早的比赛同一项。
- 详情页记录条：总成绩与三项都是新纪录 →「总成绩和三项都是比赛最好成绩」；只有总成绩 →「总成绩是比赛最好成绩」；只有单项 →「深蹲、硬拉是比赛最好成绩」（按项列出）；都没有不显示。
- 补录更早的比赛不回头改其他比赛已经显示过的标记（标记在读取时按日期现算，不存）。

### R6 教练网页

- 学员侧栏「1RM」行：标签由「自报」改为「1RM」（仅侧栏这一处；绑定请求页的「自报 1RM」不动）。
- **采纳提示**（1RM 行下方）：学员最近一场比赛成绩里有任一项最好成绩高于当前训练 1RM，且这场还没被处理时出现：「MM/DD 比赛成绩更高」，每个更高的项一行「深蹲 190.5 → [192.5] kg」，输入框预填比赛成绩、教练可改；「忽略」「采纳」。采纳 = 用输入值调用现有 1RM 写入并标记已处理；忽略 = 只标记已处理。处理一场即把日期不晚于它的所有比赛成绩都标为已处理。
- **比赛成绩区**（侧栏，伤病 / 备赛之后）：「比赛成绩 N 场」，每行「MM/DD 名称 · 第 N  总成绩  GL x」，无总成绩显示「—」。只读，不能编辑。
- 简繁英文案齐。

## 各端改动

### backend（spec 079）

- 迁移 **0100**（additive，开工核实空号）：
  - `meet_results`：`id uuid pk`、`student_id uuid fk users`、`name text`、`meet_date date`、`federation text CHECK IN ('CPA','IPF','IPL','WP')`、`weight_class text`、`bodyweight_kg numeric(5,2)`、`equipment text CHECK IN ('raw','equipped') DEFAULT 'raw'`、`entry_mode text CHECK IN ('best','attempts')`、`lights_recorded boolean`、`place int NULL CHECK > 0`、`squat_best_kg / bench_best_kg / deadlift_best_kg numeric(5,2) NULL`、`total_kg numeric(6,2) NULL`、`gl_points numeric(6,2) NULL`、`from_target boolean DEFAULT false`、`one_rm_prompt_resolved_at timestamptz NULL`、`created_at`、`updated_at`。索引 `(student_id, meet_date desc)`。
  - `meet_result_attempts`：`meet_result_id fk ON DELETE CASCADE`、`lift text CHECK IN ('squat','bench','deadlift')`、`attempt_no smallint CHECK 1..3`、`weight_kg numeric(5,2) NULL`、`lights text NULL CHECK ~ '^[wr]{3}$'`（左、主裁、右）、`good boolean NULL`，主键 `(meet_result_id, lift, attempt_no)`。`entry_mode='best'` 时没有行。
  - `src/db/types.ts` 手动同步；迁移台账照仓规登记。
- 纯函数 `src/domain/meet-result.ts`：成败判定、最好成绩、总成绩、GL 分（R1 系数与参考值）。
- 学员接口（`coached_student`、`self_train_student`）：
  - `GET /students/me/meet-results` → 列表（日期倒序，含三项、总成绩、GL、名次、`entry_mode`）+ `pending_target`（R3 的待录入判定所需的目标比赛日期与级别，或 null）。
  - `GET /students/me/meet-results/:id` → 详情，含 attempts 与 R5 的新纪录标记、「比上一场」差值。
  - `POST /students/me/meet-results` → 新建。body：R1 各字段 + `entry_mode`、`lights_recorded`、`best`（best 模式：`{squat, bench, deadlift}`，null = 无成绩）或 `attempts`（九把模式：九格 `{lift, attempt_no, weight_kg, lights | good}`）、`from_target`、可选 `gender`（仅当资料性别为空时写回，否则忽略）。`from_target=true` 时同一事务清空目标比赛（R3）。返回详情（含新纪录标记，供存档页用）。
  - `PUT /students/me/meet-results/:id` → 整体替换（同 POST 校验与重算），不改 `from_target`。
  - 校验失败 422 带字段名；访问别人的记录 404。
- 教练接口（已绑定的教练，复用现有学员访问校验）：
  - `GET /coach/students/:id/meet-results` → 列表 + `one_rm_prompt`（R6 判定：最近一场未处理且有项高于当前训练 1RM 时给出该场 id、日期、各项比赛值与当前 1RM，否则 null）。
  - `POST /coach/students/:id/meet-results/:mid/one-rm-prompt` body `{ action: 'adopt' | 'dismiss', one_rm?: { squat_1rm_kg?, bench_1rm_kg?, deadlift_1rm_kg? } }`：adopt 在同一事务里调用 `setStudentOneRm` 并处理标记；两种动作都把该学员日期 ≤ 该场的比赛成绩标为已处理。
- 不加开关：新表新接口，旧客户端不受影响。

### iOS（release/1.0）

- 网络层与模型（`StudentKit`），成长页「我的比赛」行三态、「我的比赛」页、表单两种填法、填一把面板（复用 spec 105 数字面板外观与按键逻辑）、存档页（两款奖牌随机）、详情页、e1RM 图比赛点、训练页赛后提醒卡（R3，本机记录首次运行日期与已关闭的比赛日期）。
- 协会与级别表与安卓对齐（以安卓现有表为准）。
- 表单实时预览用与服务端同一套算法（Swift 单测覆盖 R1 参考值）。
- 简体、繁体、英文文案齐。模拟器只用 `iPhone 17e`。

### Android（main）

与 iOS 同一套：成长页行、「我的比赛」页、表单、面板（`design/NumberPad.tsx`）、存档页、详情、`E1RMChart` 比赛点、训练页提醒卡；算法 TS 单测覆盖 R1 参考值；`StudentKit.json` 简繁英文案。

### plan-web（main）

- `ContextRail` 1RM 行标签「1RM」、采纳提示、比赛成绩区（R6）；数据来自 `GET /coach/students/:id/meet-results`，动作走 `POST .../one-rm-prompt`；采纳成功后刷新侧栏 1RM。
- `ContextRail.view.test.tsx` 里断言「自报」的地方随之更新。

## 屏幕定稿转写

以 `approved-screens.html` 为准，颜色与间距沿用现有设计 token（`goldText #9A4A06`、`gold500 #D97706`、`reviewHeroTop #F7F0E4`、`success #15803D`、`borderSubtle #E5E7EB`）。

1. 训练页 · 赛后提醒卡：标题行与周条之间的暖色卡（浅金底、金色细描边），左侧奖杯图标，「比赛辛苦了」/ 等宽小字「2026-12-05 · IPF 76 kg」，右上角关闭（×），下方整宽黑色「录入成绩」按钮。
2. 成长页 · 待录入 / 已录入：见 R4.1。
3. 录入 · 只填最好成绩：顶部「录入比赛成绩」+ 关闭；白卡里「比赛名称」「日期」；「协会」四格胶囊（选中黑底白字）；「体重级别 (kg)」四列胶囊；白卡里「称重体重 75.40 kg」与「装备 无装备 | 装备」分段；「成绩 (kg)」标题右侧「最好成绩 | 九把」分段；三行「深蹲 [192.5] [无成绩]」；「名次 选填」；底部固定栏见 R4.3。
4. 录入 · 填九把：同上，成绩区多「记录裁判灯」开关（金色）与 3 × 3 格子（表头「第一把 第二把 第三把」）。
5. 点一格 · 填重量和裁判灯：见 R4.4。
6. 录完 · 成绩已存档（两款奖牌随机）：见 R4.6。
7. 我的比赛：见 R4.2。
8. 单场比赛详情：见 R4.7。
9. E1RM 曲线 · 比赛点：见 R4.8。
10. 教练网页 · 学员侧栏：见 R6。

## 存量与上线

- 纯新增，没有存量数据要迁移。老学员升级后第一屏：训练页只在 R3 条件下出卡（升级前已过的比赛日不出）；成长页多出「我的比赛」行（目标比赛已过的老账号会看到「待录入成绩」，这是预期）。
- 顺序：后端迁移 0100 与接口先上 staging（prod 门禁照旧等 David）→ 网页 → 两端随下一班车。客户端在后端未上时，「我的比赛」行与提醒卡不得报错（接口 404 时整块不显示）。

## 验收清单

服务端（HTTP 层）：
- [ ] A1 最好成绩模式新建：三项、总成绩、GL 按 R1 算对（四组参考值）；一项无成绩时总成绩与 GL 为空。
- [ ] A2 九把模式：两白及以上算成功、取成功最重一把；三把全败该项无成绩；灯关时按 `good`；空重量视为没上场。
- [ ] A3 `from_target=true` 新建后目标比赛三个字段被清空；`false` 时不动。
- [ ] A4 资料性别为空时 body 的 `gender` 写回；已有性别时忽略；`other` 时 GL 为空。
- [ ] A5 PUT 整体替换并重算；别人的记录 404；校验失败 422 带字段名。
- [ ] A6 详情的新纪录标记与「比上一场」差值符合 R5（含补录更早比赛的情况）。
- [ ] A7 教练 `one_rm_prompt` 只在最近一场未处理且有项高于训练 1RM 时出现；adopt 改训练 1RM 并标记，dismiss 只标记；处理后不再出现；未绑定教练 403/404。
- [ ] A8 比赛成绩的任何写入都不改训练 1RM（只有 adopt 改）。

学员端（iOS 用 `iPhone 17e`，安卓用验收专用模拟器，两端同批验）：
- [ ] B1 目标比赛日已过、升级后才到：训练页出提醒卡；关掉后不再出现；升级前已过的不出卡。
- [ ] B2 成长页「我的比赛」行三态正确，点击去向正确。
- [ ] B3 最好成绩模式录一场：实时总成绩与 GL 与服务端一致；保存出存档页；两款奖牌都能出现（多次保存或测试注入）。
- [ ] B4 九把模式：点格子弹面板，数字面板输入、「下一把」跳格、灯点按切换、灯开关关时换成功/失败；最好一把金底、失败灰字删除线；保存后详情 3 × 3 与灯画法符合定稿 B。
- [ ] B5 从待录入录完：训练页「比赛 / 体重条」消失，成长页行变为已录入。
- [ ] B6 详情「编辑成绩」改完保存回详情，不出存档页；数据已更新。
- [ ] B7 「我的比赛」页 BEST TOTAL、PR 标、无成绩「×」「—」、补录、设下一场正确。
- [ ] B8 e1RM 图合计与单项页签都有比赛点，点开显示正确；曲线数值与改动前一致。
- [ ] B9 性别为空的账号录入时要求选性别并写回。
- [ ] B10 带历史的老学员升级后第一屏正常，无崩溃、无多余弹窗；后端未上时整块不显示、不报错。
- [ ] B11 简体、繁体、英文三种语言下文案完整不截断。

教练网页：
- [ ] C1 侧栏标签「1RM」；比赛成绩区列表正确。
- [ ] C2 有更高的项时出现采纳提示，预填比赛值；改值后采纳，侧栏 1RM 更新；忽略后提示消失且刷新后不再出现。
- [ ] C3 学员没有比赛成绩时整区不显示，不报错。

## 测试 seam（先红后绿，越少越好）

1. **backend**：`tests/meet-results.test.ts`（supertest + `createApp`，同 `tests/body-weights.test.ts` 写法）覆盖 A1–A8；`tests/unit/meet-result.test.ts` 覆盖 R1 算法与四组参考值。
2. **iOS**：`StudentKitTests` 里一个纯逻辑测试（成败 / 最好 / 总成绩 / GL / 新纪录，与服务端同参考值）+ 一个成长页行三态与提醒卡出现条件的 Presentation 测试（仿 `MeetWeightStripPresentationTests`）。
3. **Android**：`__tests__` 里同样两组：算法纯函数测试 + 成长页行三态与提醒卡条件测试。
4. **plan-web**：`ContextRail.view.test.tsx` 扩展：采纳提示显示条件、采纳 / 忽略调用的接口与参数、比赛成绩区渲染。

## Out of Scope

- 删除比赛成绩；卧推单项赛；每把挂视频；比赛现场排把（meetcard）。
- 「我的」页任何比赛成绩内容；顶部训练 1RM 卡不动。
- 教练在 App 内查看（教练端 App 已暂停，spec 120）；教练编辑学员的比赛成绩。
- 比赛成绩进入 e1RM、周总量、PR 或任何计算；自动改训练 1RM。
- 比赛之间的分享、海报、排行。
- 推送通知（录完不推教练）。
