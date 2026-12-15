# 126 — 伤病信息单独同意（伤病授权）

- **状态**：InProgress
- **PR**：后端 / iOS / 安卓各一个（填入链接）
- **来源**：grill 记录 `~/Projects/scratch/2026-12-12-injury-consent-grill.md`（12/12 共识经 David「确认」，12/14 屏幕稿通过，可交互稿「定稿」）
- **定稿参照物**：同目录 `approved-prototype.html`（单文件，浏览器直接打开，顶部切三个场景；Codex 以它为准，不以外链为准）
- **等级**：T2（三端、数据模型、迁移）；**发布**：P1，iOS / 安卓同一班车，后端先行

## 目标
学员的伤病部位和伤病说明属于《个人信息保护法》第 28 条所说的敏感个人信息。按第 29、30 条，处理前要单独同意，并告知必要性和对个人权益的影响。本 spec 加上这道单独同意：没有同意的伤病信息不会发给任何教练；学员可以撤回，撤回就删除。

## 词汇（写进三仓 CONTEXT.md）
- **伤病信息**：学员填的伤病部位（`injury_areas`）和伤病说明（`injury_notes`）。_Avoid_：健康信息、伤病记录（「伤病记录」只用作界面上的入口名）
- **伤病授权**：学员对伤病信息的单独同意，记在服务端，可以撤回，撤回就删除伤病信息。_Avoid_：伤病同意、健康授权
- 授权状态共三种：`granted`（已同意）、`pending`（有伤病信息但没有同意，即老数据或旧版 App 写入）、`none`（没有同意，也没有伤病信息）

## 行为（以 approved-prototype.html 为准）
1. **问卷「第 4 步 / 共 4 步 · 补充信息」**：伤病区块顶部加告知卡和勾选框，默认不勾。不勾时伤病说明和伤病部位置灰锁住，占位文字写「勾选上方同意后可填写」。勾上后才能填。不勾也能点「完成，开始训练!」，伤病信息留空。勾了以后又取消，清空已填的伤病。完成时如果勾着，就记一次授权。
2. **我的 → 伤病记录**：
   - `none`：告知卡、勾选框，字段锁住；勾上后可以填，点「保存」记授权并保存伤病信息。
   - `granted`：字段可编辑；页底卡片写「已同意处理伤病信息 · 日期」和「你绑定或正在申请绑定的教练能看到以上内容」，以及红字「撤回同意并删除伤病信息」。点红字弹二次确认（取消 / 撤回并删除）；确认后删除伤病信息，状态变成 `none`。
   - `pending`：顶部是金色横幅「待你确认 · 教练暂时看不到」，有「同意」和「不同意，删除」两个按钮和隐私政策链接；下面只读显示已有内容，写「同意后才能编辑」。「不同意，删除」走同一个二次确认。
3. **「我的」tab 的伤病记录行**：`pending` 显示金色圆点加「待授权」，卡片描金边；`granted` 照旧显示「n部伤病」；`none` 显示「未填写」。
4. **老用户补同意弹层**：登录后有 `pending` 的学员，第一次进入主界面时从底部弹一次。内容是告知、他填过的内容，以及「同意」「不同意，删除这些内容」、关闭 ×。点 × 或点遮罩都算关闭，**不算拒绝**；关掉后同一账号在本机不再弹，改由第 3 条的「待授权」承接。
5. **撤回与拒绝不通知教练**。教练那边伤病一栏显示「未填写」，和从没填过的人一样。
6. **告知文案**：初稿见原型。至少要说清：收集什么；为什么需要（让教练排计划时避开伤处）；谁能看到（已绑定和正在申请绑定的教练）；不填不影响其他功能；可以随时撤回，撤回就删除。附隐私政策链接。法律措辞以政策 v2.2 会话审定稿为准，文案进本地化表，不写死在视图里。

## 技术要求

### 后端（MeetPR-backend，`staging`）
- **迁移**（编号以开工时 `db/migrations/` 的最大号 +1 为准，写本文时最大号是 0103）：
  - `student_onboarding_profiles` 加三列：`injury_consent_at timestamptz null`、`injury_consent_version text null`、`injury_consent_platform text null`（取值 `ios` / `android`）。
  - 新表 `injury_consent_events`：`id`、`user_id`、`action`（`grant` / `withdraw` / `reject`）、`notice_version`、`platform`、`created_at`。只追加不改，作为留证；不存伤病内容。
  - **存量照护**：不回填授权。现有伤病信息一律算 `pending`，数据原样保留，不删任何一行。
- **接口**：
  - `GET /students/:id/onboarding`（`src/routes/onboarding.ts`；教练网页走的也是它）：本人请求时多返回 `injury_consent: { status, granted_at, notice_version }`。**教练请求时**，只要状态不是 `granted`，`injury_areas` 返回 `[]`、`injury_notes` 返回 `null`；有没有 `injury_consent` 这个字段不影响教练端。
  - `PUT /students/me/injury-consent`（只许学员本人），body `{ notice_version, platform }`：记授权，写一条 `grant` 事件，幂等。
  - `DELETE /students/me/injury-consent?reason=withdraw|reject`：在一个事务里清空 `injury_areas` / `injury_notes`、清空三列授权字段、写一条事件。没有授权也没有数据时，返回 204，不报错。
  - `PUT /students/me/onboarding`（现有接口）：照旧接收伤病字段，**不因为没有授权而拒收**，保证线上旧包（iOS 1.0(49)、安卓 CN24）的问卷不出错。旧包写进来的伤病信息在没有授权时就是 `pending`。
  - **其他给教练的出口**都要同样把关，至少有绑定申请列表 `coach-bind-requests`（`op.injury_notes` / `op.injury_areas`）。实装时在 `src/` 里 grep `injury_` 全量排查，排查结果写进 PR 描述。
- **开关**：环境变量 `INJURY_CONSENT_ENFORCED`，默认 `false`。为 `false` 时，教练出口照旧下发伤病（行为和现在一样），授权接口照常可用。什么时候打开属于上线决定，不在本 spec 里，由 David 拍板后在部署单里执行。

### iOS（MeetPR，`release/1.0`）
- 改动点：`Modules/StudentKit/.../Onboarding/Steps/Step7ExtrasSection.swift` 的 `InjuryFieldsSection`（问卷和伤病记录编辑共用），我的页伤病记录行（`MyProfileV3Presentation` / `ProfileMenuValues`），伤病记录页，Networking DTO（`OnboardingDTOs.swift` 加 `injury_consent`，新增授权两个接口）。
- 告知卡和勾选框做成一个组件，两处共用。补同意弹层挂在学员主界面根部；「本机已弹过」按 `userId` 记在 UserDefaults。
- 教练端（CoachKit）不改：后端返回空，它自然显示「未填写」。

### 安卓（meetpr-rn，`main`）
- 改动点：`src/features/onboarding/OnboardingSteps.tsx` 的 `InjuriesSection`（问卷与 `ProfileHealthScreen` / `ProfileEditor` 共用），`src/features/profile/` 的伤病记录行与页面，API 层加 `injury_consent` 和两个接口。
- 「本机已弹过」按 `userId` 记在 AsyncStorage。教练端不改。

## 测试 seam（先红后绿；复用已有 seam，取最高层）
- **后端**：复用 onboarding 路由集成测试（pg-mem + 路由层）。至少覆盖：教练读 `pending` / `none` 时伤病为空、读 `granted` 时完整；绑定申请列表同理；本人读能拿到自己的 `pending` 数据和状态；没有授权的 PUT 仍然 200，而且对教练不可见；DELETE 清空数据并写事件；开关为 `false` 时教练出口和现在完全一样；迁移测试（`tests/migrations`）确认存量行不变。
- **iOS**：在 StudentKit 里把「授权状态 + 勾选 → 字段可编辑 / 行显示 / 是否弹补同意」写成纯函数或 presentation，单元测试覆盖三种状态；再加一个 UI 测试：问卷不勾时伤病不可编辑、勾上后可编辑。
- **安卓**：同样把状态推导写成纯函数（放 `model.ts` 一类的地方），用 Jest 覆盖三种状态；再用组件测试覆盖 `InjuriesSection` 不勾锁住、勾上可填。

## 验收清单（Opus 收货逐项过，模拟器亲眼看）
- [ ] 新学员：问卷第 4 步不勾，伤病两项锁住，能完成问卷；教练端（iOS 教练端、网页）伤病显示「未填写」。
- [ ] 新学员：勾上、填「肩 + 说明」、完成；教练端看到完整伤病；学员的伤病记录行显示「1部伤病」。
- [ ] 已同意学员：伤病记录页撤回，二次确认取消后数据还在；确认后数据清空，教练端变成「未填写」，教练不收到任何通知；`injury_consent_events` 多一条 `withdraw`。
- [ ] 撤回后在伤病记录页重新勾选、填写、保存，教练端又能看到。
- [ ] **带历史的老用户**：用旧包填了伤病，升级到新包，进主界面第一屏弹补同意；关掉后不再弹，「我的」显示「待授权」；伤病记录页点「同意」后教练端可见。
- [ ] 老用户在弹层点「不同意，删除这些内容」，先确认，取消后回到弹层；确认后删除，教练端显示「未填写」。
- [ ] 旧包（iOS 1.0(49) / 安卓 CN24）对着新后端走一遍问卷，不报错；填的伤病在开关打开后教练看不到。
- [ ] 开关为 `false` 时，教练端行为与现在完全一致（回归）。
- [ ] 深色模式与浅色模式都看一遍告知卡、横幅、弹层。
- [ ] 证据：后端测试输出、两端单测与 UI 测试、模拟器截图（iOS 用 iPhone 17e，安卓用 meetpr16），放进各仓 `docs/journal`。

## Out of Scope
- 教练端 iOS 与网页的界面（只靠后端返回空）。
- 「给教练的留言」等其他自由文本里学员自己写的伤病（由政策兜底）。
- 隐私政策正文的改写（政策 v2.2 会话负责；本 spec 上线后通知那边补写「单独同意」段落）。
- 告知文本改版后要求重新同意的流程（这次只记版本号，不做重弹）。
- 开关什么时候打开（上线决定）。
- 学员端以外的同意管理页、导出同意记录。
