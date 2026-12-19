# 教练提醒状态跟账号走 · backend 087

定稿 · 2026-12-19 · T2 / P1。网页端配套是 meetpr-plan-web `specs/051-alert-bell/SPEC.md`。David 12/19 看过屏幕稿后说「就按稿子来，一起改，改完推进上线」。

开工前先读仓根 `CONTEXT.md` 和 `CLAUDE.md`。

## 背景

教练网页右上角的训练提醒有两种：

- RPE 超了、组失败。叉掉时走 `POST /coach/students/:id/plan-viewed`，已经存在服务器上（0079 `coach_student_plan_views`）。
- 计划快结束。叉掉只记在浏览器 localStorage（`meetpr:plan-ending-dismissed:<coachId>`），换电脑又会出来。

网页端 051 把提醒改成 Mac 式：每条提醒只在第一次出现时弹横幅，之后只在铃铛上计数。「弹过」和「叉掉」这两种状态都要跟着账号走，换电脑、换浏览器都一样。本 spec 只提供存这两种状态的接口。提醒怎么算、哪些出现，都不改。

## 数据

迁移 `0108-coach-alert-states.sql`（开工时按 CLAUDE.md 现场核实号码；staging 头是 0107，开着的 PR 里没有占 0108 的），纯新增：

```sql
CREATE TABLE IF NOT EXISTS coach_alert_states (
  coach_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  alert_key    TEXT NOT NULL CHECK (char_length(alert_key) BETWEEN 1 AND 200),
  shown_at     TIMESTAMPTZ,
  dismissed_at TIMESTAMPTZ,
  PRIMARY KEY (coach_id, alert_key)
);
```

`alert_key` 由网页端定义，对后端是不透明字符串。后端只按教练隔离存取，不解析内容。不回填存量数据；本机 localStorage 里的旧叉掉记录由网页端首次加载时上传（见 051）。

`src/db/types.ts` 手工补上这张表。

## 接口

两个接口都只给教练（`requireRole('coach')`），挂在现有 `/coach` 下，和 `overview-alerts` 放在同一个 router 文件里。

**`GET /coach/alert-states`**

返回当前教练最近 90 天内有过变化的状态：

```json
{ "states": [ { "key": "…", "shown_at": "ISO 或 null", "dismissed_at": "ISO 或 null" } ] }
```

90 天以前的行不返回，但也不删。

**`POST /coach/alert-states`**

请求体：

```json
{ "action": "shown" | "dismissed", "keys": ["…"] }
```

- `keys` 1 到 200 条，每条 1 到 200 个字符。超出返回 400，用现有的 `validationEnvelope`。
- 按 (coach_id, key) upsert。`shown` 只在 `shown_at` 为空时写入 now()；`dismissed` 只在 `dismissed_at` 为空时写入 now()。重复调用是幂等的，不覆盖第一次的时间。
- 返回 204。

`plan-viewed` 接口不变，RPE、失败提醒的叉掉照旧走它。

## 兼容

- 纯新增表和新增接口，已上线的网页、iOS、安卓都不受影响。
- 不加环境变量开关：新接口只有新版网页会调。

## 验收清单

1. 迁移在空库和带数据的本机库上都能跑通；重跑不报错（`IF NOT EXISTS`）。
2. 教练 A 写入的状态，教练 B 用 GET 读不到。
3. `shown` 重复调用两次，`shown_at` 保持第一次的时间；`dismissed` 同理。
4. 同一个 key 先 `shown` 后 `dismissed`，两列都有值。
5. 学员、管理员、未登录调用分别返回 403、403、401（以现有 `requireRole` 的行为为准）。
6. `keys` 为空数组、201 条、含 201 字符的 key、`action` 不合法，都返回 400。
7. 超过 90 天的行 GET 不返回。
8. 全量 `pnpm test` 绿，lint 和类型检查绿。

## 测试 seam（先红后绿）

1. 新增 `tests/coach-alert-states.test.ts`，用 supertest 打真实 router 和测试库，覆盖验收清单的 2–7 条。写法照 `tests/` 里现有的 overview-alerts 测试。
2. 不新增其它 seam。

## Out of Scope

- 提醒的计算逻辑、种类、文案。
- 提醒推送到 App 或邮件。
- 定时清理旧行。
- Global 部署。

## 上线

1. 合并前，David 在 DMS 执行 0108。执行前先只读确认表不存在，执行后回读列与主键。
2. 合入 staging，构建镜像后手动部署国内。
3. 台账记入 `db/MIGRATIONS-APPLIED.md`。
4. 网页 051 经下一个换装 PR 同镜像带上；也可以先部署后端，旧网页不调新接口，不受影响。
