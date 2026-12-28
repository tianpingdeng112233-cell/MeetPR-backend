# DB 迁移应用账本（staging）

> 为什么有这份文件:本仓**没有 `schema_migrations` 账本表**,迁移与 SAE 部署**都是手动**两步。
> 2026-06-24 起这两步静默停摆,线上库停在 0028 而镜像代码已需要 0031→0037,
> 导致 `POST /sets/log` 等端点 42703 → 500,且**无处可查漂移**。此文件即人肉账本:
> **每次对某环境应用迁移后,在这里追加一行**,让漂移不再隐形。

## 生产库 · 2026-12-11

Claude 经 David 批准，手工执行 0101 的 `CREATE TABLE IF NOT EXISTS coach_review_words` 热修。执行后回读确认表存在，共 0 行，两列为 `id uuid`、`word text`。0101 在生产已等效应用，重跑为空操作。0084 仍待应用。

## 机制备忘（下次手动跑迁移前必读）

- CI 自动 build+push 镜像到 ACR(tag `v0.1-staging` / `sha-<sha>`);**迁移仍要人手做(DMS)**。
- SAE 滚镜像自 spec 018 起一键化:`gh workflow run deploy-staging.yml -f migrations_applied=true`
  (手动 dispatch,不随 push 自动——"先迁移后滚镜像"顺序不变,`migrations_applied` 不勾会直接红);
  可选 `-f image_sha=<full sha>` 指定非 HEAD 镜像。控制台手点仅作 fallback。
- 迁移文件自带 `BEGIN/COMMIT`,失败自动回滚该文件;逐个跑逐个看返回。
- **DMS 控制台跑迁移的坑**:DMS 默认连接 schema 是 `information_schema`,不带前缀的
  `CREATE TABLE/TYPE` 会试图建进系统库 → `permission denied for schema information_schema`。
  解法:每份迁移在 `BEGIN;` 后加一行 **`SET search_path TO public;`**。
  (用 `psql` 且默认 search_path=public 时无此问题。)
- `0033` 的 `CREATE TYPE` 非幂等:若中途失败重跑前,先查并清掉半建的枚举类型。

## 数据备份与测试账号清理 SOP

- 每次迁移或危险数据清理前,先运行
  `pnpm tsx scripts/backup-db.ts`(需要时用 `--out-dir <目录>` 覆盖默认 `./backups/`),确认命令打印
  备份绝对路径与非零文件大小后再继续。
- 清理内测账号一律先运行 `pnpm tsx scripts/delete-test-accounts.ts` 查看 dry-run 清单与级联影响;
  复核后复制脚本打印的 `--apply --id <uuid> ...` 命令。apply 只处理显式 ID 与当前白名单候选的交集,
  任一传入 ID 不合格则整次回滚;未传入的白名单账号不删。apply 会先强制完成同一套全库备份,
  备份失败不会删除。
- **禁止再手抄 `DELETE FROM users` SQL**。只有同时满足 `users.is_test=true` 与脚本内测试 phone/UUID
  白名单的账号才允许进入删除语句;误标行会告警并跳过。
- 0049 只精确回填 0004 seed 的两组 `(id, phone)`。其它测试账号须在造号时写 `is_test=true`,或核验后用
  `UPDATE public.users SET is_test = true WHERE id = '<reviewed-uuid>';` 精确置位;禁止按号段批量标记。

## staging (`meetpr-rds-v01-staging`, pgm-bp1h7t65b7if01rq, 华东1杭州) 应用状态

| 迁移                                            | 应用状态                                                                                                                                                                                           |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0001 → 0028（含 0002.1 / 0003.5 / 0003.6）      | ✅ 漂移前已应用(库长期在 0028 稳定运行)                                                                                                                                                            |
| 0029-init-events / 0030-init-analytics-feedback | ✅ 2026-07-13 手动应用(DMS,David)                                                                                                                                                                  |
| 0031-adhoc-set-logs                             | ✅ 2026-07-10 手动应用(DMS)                                                                                                                                                                        |
| 0032-init-session-reviews                       | ✅ 2026-07-10 手动应用(DMS)                                                                                                                                                                        |
| 0033-algo-foundation-schema                     | ✅ 2026-07-10 手动应用(DMS)                                                                                                                                                                        |
| 0034-imported-history-assumed                   | ✅ 2026-07-10 手动应用(DMS)                                                                                                                                                                        |
| 0035-attachment-lifecycle                       | ✅ 2026-07-10 手动应用(DMS)                                                                                                                                                                        |
| 0036-notification-outbox                        | ✅ 2026-07-10 手动应用(DMS)                                                                                                                                                                        |
| 0037-add-plan-day-shifts                        | ✅ 2026-07-10 手动应用(DMS)                                                                                                                                                                        |
| 0038-whole-plan-shift                           | ✅ 2026-07-12 手动应用(DMS,David)                                                                                                                                                                  |
| 0040-exercise-competition-stance                | ✅ 应用时点未见于账本(早于对账);2026-07-16 对账发现已在库并补记                                                                                                                                    |
| 0039-multi-device-sessions                      | ✅ 2026-07-17 手动应用(psql,Claude)                                                                                                                                                                |
| 0041-init-activity-ledger                       | ✅ 2026-07-17 手动应用(psql,Claude)                                                                                                                                                                |
| 0042-init-device-tokens                         | ✅ 2026-07-17 手动应用(psql,Claude)                                                                                                                                                                |
| 0044-add-admin-role                             | ✅ 2026-07-18 手动应用(DMS,David;执行成功 5 条语句)                                                                                                                                                |
| 0045-init-chat                                  | ✅ 2026-07-22 手动应用(DMS,David;执行成功 11 条语句)                                                                                                                                               |
| 0046-add-feedback-video-id                      | ✅ 2026-07-22 手动应用(DMS,David;执行成功 4 条语句)                                                                                                                                                |
| 0049-add-users-is-test                          | ✅ 2026-07-23 手动应用(DMS,David;执行成功 5 条语句,标记 2 个 seed 账号)                                                                                                                            |
| 0051-add-message-set-ref                        | ✅ 2026-07-28 手动应用(DMS,David;详见下方 sha-e2f32b2 部署条目,此行为表格回补)                                                                                                                     |
| 0052-add-set-log-coach-rpe                      | ✅ 2026-07-28 手动应用(psql 本地→RDS xo 外网,Claude;ALTER+CHECK,information_schema 验证列与约束在)                                                                                                 |
| 0054-video-markers                              | ✅ 2026-07-31 手动应用(psql 本地→RDS xo 外网,Claude;CREATE TABLE+INDEX,to_regclass/pg_indexes 验证表与索引在)                                                                                      |
| 0055-marker-annotation-attachment               | ✅ 2026-08-01 手动应用(psql 本地→RDS xo 外网,Claude;详见下方 sha-3ebd9c7 部署条目,此行为表格回补)                                                                                                  |
| 0056-promote-barbell-bench-main-lift-variation  | ✅ 2026-08-02 手动应用(psql 本地→RDS xo 外网,Claude;UPDATE 1 行 + 存在性护栏,SELECT 验证两条卧推口径正确)                                                                                          |
| 0057-sequence-progression                       | ✅ 2026-08-07 手动应用(DMS SQLConsole,David;7 条语句全成:completions 表+索引+plans.published_at+存量回填,推进制 W1)                                                                                |
| 0058-intensity-system                           | ✅ 2026-08-09 手动应用(psql 本地→RDS xo 外网,Claude;7 条 ALTER 全成,information_schema 验七列类型+两 CHECK 到位,spec 034 W1)                                                                       |
| 0059-backfill-sequence-completions              | ✅ 2026-08-10 手动应用(psql 本地→RDS xo 外网,David;`INSERT 0 393` + COMMIT——P0 修复:0057 未回填换制前历史完成,1.0(18) 学员游标回卷 W1;详见下方 sha-81d4ad6 部署条目)                               |
| 0060-plan-anchor-weekday                        | ✅ 2026-08-10 手动应用(DMS SQLConsole,David;5 条语句全成:plans.anchor_weekday SMALLINT + 1-7 CHECK,spec 037 W0。注:Claude 本机 psql→RDS xo 外网当日起连接超时,疑白名单/本机 IP 变动,故回 DMS 通道) |
| 0061-plan-exercise-target                       | ✅ 2026-08-10 手动应用(DMS SQLConsole,David;5 条语句全成:plan_exercises.target TEXT + 长度 1-32 CHECK,spec 037 v1.1。⚠️v1.2 已翻案改回派生徽章,字段休眠无写入方,留作后手)                          |
| 0062-video-coach-viewed                         | ✅ 2026-08-11 手动应用(psql 本地→RDS xo 外网,Claude;BEGIN/SET/ALTER/UPDATE 5/COMMIT 全成,attachments.coach_viewed_at TIMESTAMPTZ + 反馈/打点存量回填 5 条,information_schema 验列在,spec 038)      |

> 号段说明:0039 曾被未合的 PR #59(多设备会话)占号,期间 0038 直跳 0040;#59 于 2026-07-17 合并后 0039 落库,号段现已连续(0029/0030 为历史补号)。0043 现由 open PR #77/#79(账本扩展)占号,0044 先行落库,库内号段暂跳 0043——#77/#79 合并应用后回续。0047 已被 open PR #95、0048 已被 #99 占用,因此下一份空号取 0049。

**本账本最后记录的 staging schema head = 0078（2026-10-22 DMS 核对；0076 被 open PR 占号未应用；0069、0071 尚未应用；0073 本分支无此文件）。** 0063–0067 的应用记录见各日期条目，0065 晚于 0066/0067 应用。缺号与 open PR 的现状须在分配新号前重新核实，编号不代表连续应用。
(此行 2026-08-02 修正:此前长期停在 0052,0054/0055 只记在变更历史漏更此行。)

**0079 已应用（2026-10-24）**：spec 054 教练总览提醒，`db/migrations/0079-coach-student-plan-views.sql`（随 #328 `e5dd7bb` 入库）：新建 `coach_student_plan_views`（`coach_id` / `student_id` 双 FK 级联删除、`seen_at TIMESTAMPTZ NOT NULL`、复合主键），纯新增，不改任何存量行、无回填。David 经 DMS SQLConsole 于 `meetpr-rds-v01-staging` 整段执行（4/4 成功，8ms）；执行时顶栏选的是 `information_schema`，脚本自带 `SET search_path TO public`，随后 `SELECT table_schema FROM information_schema.tables WHERE table_name = 'coach_student_plan_views'` 回 `public`，David 核对。**迁移前备份：未做**（纯新增空表，回滚 = `DROP TABLE`）。执行人：David。

**0078 已应用（2026-10-22）**：spec 053 教练自建动作收录，`db/migrations/0078-exercise-adoption.sql`（随 #323 `0840421` 入库）：`exercises` 加 `canonical_exercise_id UUID NULL REFERENCES exercises(id) ON DELETE RESTRICT`、`adopted_at TIMESTAMPTZ NULL` 与部分索引 `exercises_canonical_exercise_id_idx`，纯新增，存量全为 NULL、无回填，不改任何计划 / 训练记录 / 动作 id 与名字。David 经 DMS SQLConsole 整段执行，随后 `information_schema` 核对两列均在（据繁体中文适配会话转述 David 的核对结果）。**迁移前备份：未记录**（RDS 手动快照是否触发未确认）。执行顺序：先应用 0078，再合并 #323，避免新代码先于字段上线。执行人：David。

**0077 已应用（2026-10-22）**：spec 052 繁体中文，`db/migrations/0077-users-preferred-locale.sql`（随 #321 `e493432` 入库）：`users.preferred_locale TEXT NULL` + CHECK（`zh-Hans`/`zh-Hant`/`en`），无回填，不改存量数据（空值=沿用部署默认语言）。David 经 DMS SQLConsole（`meetpr-rds-v01-staging`，库 `meetpr`）整段执行，4/4 语句成功；随后 `information_schema.columns` 查得 `preferred_locale | text | YES`。**迁移前备份：未记录**（DMS 回滚备份未开启；RDS 手动快照是否触发未确认）。执行人：David。号段：0076 被 open PR（`0076-plan-import-runs`）占号，库内暂跳 0076。回滚策略：换回旧镜像，保留该可空列，不 DROP。部署：待与 0078（另一会话 #323）一起部署 staging，部署条目另记。

**0075 已应用（2026-10-17，具体时刻未记录）**：spec 093 教练入驻，`db/migrations/0075-coach-applications.sql`（SHA-256 `4fa93cf28b510387fcde057b2688911172d6baa859776aea33c8b4be5b6bb5bc`，随 #299 `29dd55a` 入库）：新表 `coach_applications` + `password_reset_codes.purpose TEXT NOT NULL DEFAULT 'password_reset'`，存量找回码按默认值归为 `password_reset`，其余表不动。授权：David 批准本轮国内 staging 新全库备份、0075 与 `COACH_ONBOARDING` 两项配置（`docs/CODEX-JOURNAL.md` 第 348 行）；该日志第 354 行（提交 `1532e98`，2026-10-17 07:17 UTC）仍写备份、DMS 0075、SAE 配置待在控制台操作，第 358 行（提交 `294454c`，2026-10-17 09:42 UTC）记 0075 已在 DMS 核对，故应用时间落在两次提交之间。验证（第 358 行）：`coach_applications` 11 列、3 个索引，`purpose` NOT NULL 默认 `password_reset`；原始查询结果未入仓。**执行人：未记录**（第 354 行只写计划由 David 在控制台操作，无执行回执）。**迁移前备份：未记录**——第 348 行有批准，未见备份 ID、完成时间或成功状态；B0 两行补邮箱备份不是本次恢复点。首个含 0075 的镜像为 `973f224`（[ACR build run 39013505126](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39013505126) 绿），第 358 行记其已部署并经线上 bundle 哈希核对；`deploy-staging.yml` 在 2026-10-14 与 2026-10-18 之间无 run，**该次部署渠道与时间未记录**。回滚策略：关 `COACH_ONBOARDING_ENABLED` 和/或换回旧镜像，保留新表、列与数据，不 DROP/DELETE。

**0074 已应用（2026-10-14）**：真实 RDS `meetpr-rds-v01-staging`（PostgreSQL 18.3），库 `public@meetpr`。David 经 DMS SQLConsole 整段执行 `db/migrations/0074-student-added-logs.sql`（`set_logs.plan_day_id UUID NULL REFERENCES plan_days(id) ON DELETE SET NULL`、CHECK `set_logs_plan_day_adhoc_check`、部分索引 `set_logs_plan_day_idx`），纯新增，存量行不动。验证：`information_schema.columns` 返回 `plan_day_id | uuid | YES`；`pg_constraint` 有 `set_logs_plan_day_adhoc_check`；`pg_indexes` 有 `set_logs_plan_day_idx`。**迁移前未单独打手动快照**，恢复点依赖 RDS 自动备份；回滚见迁移文件尾注释（删索引、约束、列，丢训练日归属不丢记录）。

**0072 已应用（2026-10-11）**：真实 RDS `meetpr-rds-v01-staging`（PostgreSQL 18.3），库 `public@meetpr`。迁移前触发 RDS 手动全量快照备份（2026-10-11 03:56:05–03:58:41，完成备份），备份完成后才执行。经 DMS SQLConsole 整段「直接执行」，5/5 语句成功；随后同一脚本重跑 5/5 成功（可重入）。验证：`email_signup_codes` 7 列（`id uuid` 默认 `gen_random_uuid()`、`email`/`code_hash text`、`expires_at`/`created_at timestamptz`、`attempts integer` 默认 0、`used_at` 可空），索引 `email_signup_codes_pkey` 与 `email_signup_codes_email_idx`；`SELECT pg_advisory_xact_lock(hashtext(...))` 在该库上正常返回（spec 048 验收第 13 条）。执行人：Claude（Opus），经 David 已登录的浏览器会话操作，David 当日授权。0071 属在途的 046（未合并），号段空缺属预期。**本账本最新 staging schema head = 0072（0069、0071 未应用）。**

**0070 已应用（2026-09-16）**：真实 RDS PostgreSQL 18.3；迁移前逻辑备份通过，持久恢复点为 RDS 手动全量快照任务 `t-0mqie3hpxlx0zw6o6u`（执行成功）。原始 SQL 事务执行后保留 7 条天级行、回填 2 条父批次，seq 无空值且唯一、序列值 7。backend #276 已合并并部署 `d0b919d`；gate 已核验生效，web #101/#53 已换装；实际证据见 [本批部署记录](../docs/deployment-045-web101-53-2026-09-16.md)。0069 与 F-001 contract 迁移未执行。

**0080 已应用（2026-10-30，spec 056 卡 A）**：`db/migrations/0080-load-types.sql`（随 #341 `5dc3aa7` 入库）：放宽两种新负荷类型（`free_weight` / `bodyweight`）的旧目标非空约束；把整个动作都是「`load_mode` 空 + rpe 10 + 备注自重标记」的组回填为 `load_mode='bodyweight'` 并去掉标记，原行存入回滚表 `plan_sets_load_types_0080_backup`。David 经 DMS SQLConsole 在 `meetpr-rds-v01-staging` 执行，顶栏库选 `public@…:5432:meetpr`。执行前只读预跑计数 466；执行后回滚表 466 行、`load_mode='bodyweight'` 466 行，三数一致。**例外顺序（David 2026-10-30 同意）**：先部署镜像 `5dc3aa7`，再执行迁移。若先迁移，旧镜像会把回填行原样下发为 `bodyweight`，旧版 iOS 1.0(27)/(28) 与安卓 v5 解码失败；新镜像对这些行仍下发老格式（`load_mode` null + rpe 10 + 标记），读未迁移的库不受影响。**迁移前备份**：回滚表（迁移内置），回滚 SQL 见迁移文件尾，回滚前须先回退镜像。执行人：David。

**0081 未应用（2026-10-30，spec 056 rpe-mode 自重补漏）**：`db/migrations/0081-rpe-mode-bodyweight.sql` 已编写；本地与缓存的 `origin/staging` 迁移目录确认 0081 未占用，远端 HEAD / open PR 因沙箱网络限制未能复核。依赖 0080，仅回填整个动作均为 `load_mode='rpe'`、`target_rpe=10`、`intensity_mode='rpe'`、`target_value=10` 且含独立自重标记的组；清空 `target_rpe`、去掉一个标记，原字段存入 `plan_sets_load_types_0081_backup`。仅在内存数据库测试，staging / 其它真实库均未执行。回滚 SQL 与限制见迁移文件尾，验证证据见 [本卡 journal](../docs/journal/2026-10-30-056-rpe-mode-bodyweight.md)。

**0082 已应用（2026-11-02，spec 057 教练解绑 + 学员备注）**：`db/migrations/0082-coach-unbind-alias.sql`（随 #356 `b3e4593` 入库）：`bind_request_status` 加枚举值 `ended`、`bind_requests.ended_at TIMESTAMPTZ NULL`、新表 `coach_student_aliases`（`coach_id` / `student_id` 双 FK 级联删除、`alias` 1–100 字、复合主键）。纯新增，不改存量行、无回填。David 经 DMS SQLConsole 在 `meetpr-rds-v01-staging`（顶栏 `public@…:meetpr`）整段执行：前三条 DDL 成功；第 4 段为文件尾的纯注释 Down 说明，DMS 将其当作空语句报 `[3050] Multiple SQL statements are not supported: []`，无副作用。随后单条核对 `pg_enum` 的 `ended`、`information_schema` 的 `bind_requests.ended_at` 与 `coach_student_aliases` 表，三项均为 1。**迁移前备份：未做**（纯新增；回滚见文件尾 Down，枚举值无法单独删除、保留）。执行顺序：先迁移，后部署 `b3e4593`。执行人：David。**下次 DMS 执行提示：去掉文件尾纯注释段再执行，可避免第 4 段报错。**

**0083 已应用（2026-11-04，spec 059 学员服务期）**：`db/migrations/0083-service-term.sql`（随 #373 `845fc22` 入库）：`bind_requests.service_until DATE NULL`，纯新增、不回填（存量行全为 null = 不显示服务期）。David 经 DMS SQLConsole 在 `meetpr-rds-v01-staging` 单条执行 `ALTER TABLE bind_requests ADD COLUMN IF NOT EXISTS service_until DATE;`，返回执行成功（1 条语句）。**迁移前备份：未做**（纯新增；回滚见文件头 Down 注释）。执行顺序：先迁移，后部署 `845fc22`。执行人：David。

**0071 已应用（2026-11-10）**：真实 RDS `meetpr-rds-v01-staging`，库 `public@meetpr`，spec 046 每日体重记录（新表 `body_weight_records` + 从 `student_onboarding_profiles.weight_kg` 回填）。迁移前由 David 在控制台做 RDS 全量快照（完成时间未登记），随后 David 经 DMS SQLConsole 整段直接执行（加 `SET search_path TO public;`）。核对：`body_weight_records` 51 行 = 有体重的档案 51 行。

**0087 已应用（2026-11-13）**：David 批准 spec 066 具体上线方案后，经 CN RDS `meetpr-rds-v01-staging` / `meetpr` 的 DMS SQLConsole 逐条执行并提交。截图核验 `public.plan_days.is_rest` 为 `boolean / is_nullable=NO / default=false`，启用前 `rest_days=0`。现有处方和 ID 不改。整段提交曾报 SQL 解析错误，逐条执行后成功；不将未查明的 DMS 解析原因写为定论。证据：[字段](../docs/evidence/066-rest-day-prescriptions/migration-column.png)、[计数](../docs/evidence/066-rest-day-prescriptions/migration-rest-count.png)。David 补充 RDS 任务中心截图，目标实例“手动备份实例”任务显示执行成功：[备份证据](../docs/evidence/066-rest-day-prescriptions/rds-backup-success.png)；应用发布与开关状态见本卡 JOURNAL。

**0085 + 0086 已应用（2026-11-11）**：真实 RDS `meetpr-rds-v01-staging`，库 `public@meetpr`，spec 065 全天一览（`set_logs.weight_kg` 去掉 NOT NULL；`messages.exercise_ref JSONB NULL` + 三条 CHECK：仅 text、与 set_ref 互斥、与 video 互斥）。纯放宽 / 纯新增，存量行不变、无回填。迁移前由 David 在控制台做 RDS 手动快照，随后 David 经 DMS SQLConsole 在一个事务里整段执行（加 `SET search_path TO public;`、ADD COLUMN 用 IF NOT EXISTS）。核对：`information_schema.columns` 两行 `is_nullable = YES`（截图实证）。0084 仍未应用（spec 063 开关关），号段空缺属预期。执行人：David。

## 变更历史

- **2026-11-16（plan-web 030 卡 C 跨周期拖动复制）** — David 明确授权合并部署；[#421](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/421) 换装 plan-web #180 `82d6d73`。镜像 `sha-246c505da7091c7973266802e74731407eefb48c` 经 [ACR build 43863311261](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43863311261) 和 [deploy 43863931109](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43863931109) 成功上线。基于最新 staging，保留已部署 067；无新增迁移、后端代码或 env 改动，沿用已应用 0087。独立核对连续 3 次 HTML 与构建一致，入口 `assets/index-Dvc_Vh0T.js`，JS SHA-256 `c6890c09067b651eea5493b9bed5124cbe5c264a22c2f68d36d21b490b28e39c`，JS/CSS 逐字节一致，health 200，国内安装链接保留。详见 [JOURNAL](../docs/journal/2026-11-16-web030-C-deployment.md)。Global 未部署。
- **2026-11-16（spec 067 旧周期练完再接新计划）** — [#417](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/417) 已合并（`70ec6b6`）；收货方本机全量 194 文件 / 2211 passed / 6 skipped，typecheck、lint、format:check、build 及 PR CI 两项通过。`70ec6b6` 的镜像构建 run 43814750748 被随后合入的纯文档 #419 触发的并发取消；实际部署 `sha-2725df2892281bb25ff8ae6a352ccf46852069da`（部署时 staging HEAD，含 #417 与 plan-web spec 030 卡 B 换装 #418）。[镜像构建 run 43814830348](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43814830348)、[部署 run 43815510870](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43815510870)（`migrations_applied=true`）成功；无新迁移，沿用已应用的 0087，env 未动。部署后独立核对：`GET /health` 200、`GET /students/<uuid>/plan-handoff` 无 token 401（路由在线）。真实学员 / 教练目标场景、真实 PostgreSQL 并发与加锁顺序未验证；收货方另用测试账号在 staging 验证，结果待补。#412 按日期过滤已被 067 取代，垫片退场条件见 [067 SPEC](../specs/067-plan-handoff/SPEC.md#推导和旧包)。Global 生产未部署。以上按 David 提供事实补账，详见 [JOURNAL](../docs/journal/2026-11-16-067-plan-handoff.md#部署2026-11-16)。
- **2026-11-16（plan-web spec 030 卡 B 上一周期可编辑）** — `sha-0c4ec8dc1bc08f2aca4967514a93e14b228fba13`（=staging HEAD，#418 web/ 换装 plan-web main `3565dac` 即 plan-web#178：编辑器里带出的上一周期可像正常计划一样编辑，标题条有自己的「未更新」状态与「更新上一周期」；顶栏只提交当前周期，上一周期有未更新改动时先弹确认；两份计划的写入不并发；`VITE_API_BASE=''` + 国内 TestFlight / APK 链接各 1 处），无新迁移、后端代码未变（上一镜像 `0dac5a6` 之后仅文档提交）。[ACR build run 43814009379](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43814009379)、[部署 run 43814351772](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43814351772)（`migrations_applied=true`，`image_sha` 显式指定）绿。curl：/health 200；连续 3 次 GET / 均回新入口 `assets/index-BUc1SSPb.js`，线上 JS sha256 与构建一致（`3de0f1ed…`）；`/exercises` 无 token 401。env 未动。未做：staging 登录态下带历史账号的写入走查、学员端看到改动（凭证在 Bitwarden），待 David。
- **2026-11-16（plan-web spec 030 卡 A 编辑器带出上一周期）** — `sha-0dac5a63c24d3327d9fcbb6e7adf7580765a74b3`（=staging HEAD，#415 web/ 换装 plan-web main `67cb794` 即 plan-web#175：编辑器在当前周期 W1 之前只读带出同一学员的上一周期，默认最后 2 周，可逐周展开、折叠、复制到当前周期；`VITE_API_BASE=''` + 国内 TestFlight / APK 链接各 1 处；换装前用同一配置重建上一次上线的 plan-web 提交，入口哈希与当时线上 `index-siHd9hiZ.js` 一致），无新迁移、后端代码未变（上一镜像 `ef17157` 之后仅文档提交）。[ACR build run 43810483339](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43810483339)、[部署 run 43810877574](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43810877574)（`migrations_applied=true`，`image_sha` 显式指定）绿。curl：/health 200；连续 3 次 GET / 均回新入口 `assets/index-B6zFrBP9.js`，线上 JS sha256 与构建一致（`6a365658…`）；`/exercises` 无 token 401。env 未动。staging 登录态下带历史账号的走查未做（凭证在 Bitwarden），待 David。
- **2026-11-08（spec 062 e1RM 改用扩展版 RPE 表）** — `sha-f59b13c683306a3609158eb15684ecabfb04b2a9`（=staging HEAD，#386：`src/domain/e1rm.ts` 换扩展版表，e1RM 由 set_logs 现算、部署即全量生效；同批含 #361 CI 装机链接门禁，仅 workflow），无新迁移、无 web/ 换装。[ACR build run 42479263472](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42479263472)、[部署 run 42479635378](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42479635378)（`migrations_applied=true`，`image_sha` 显式指定）绿。curl：/health 200。env 未动。
- **2026-11-07（spec 060 热修：首图按视频方向自动旋转）** — `sha-21a44b931763e5955df8928bfc4503437e019336`（=staging HEAD，#383：截帧参数加 `ar_auto`，竖拍视频首图不再横着；起因 David 在 CN 0.1.0(9) 真机上看到老视频首图转了 90°），无新迁移、无 web/ 换装。[ACR build run 42370482665](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42370482665)、[部署 run 42370746664](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42370746664)（`migrations_applied=true`，`image_sha` 显式指定）绿。curl：/health 200。真机首图方向待 David 复看。env 未动。
- **2026-11-07（spec 060 视频首图 poster_url）** — `sha-78b580c3f56720fe20f6cd51e5f2924b824959e2`（=staging HEAD，#381：聊天消息顶层、反馈 `video`、`/students/:id/videos` 三处新增 `poster_url`（OSS `video/snapshot,t_1000,f_jpg,w_640,m_fast` 签名链接，15 分钟）与 `duration_seconds`（staging `video/info` 403，恒 null）），无新迁移、无 web/ 换装。[ACR build run 42333889611](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42333889611)、[部署 run 42334197504](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42334197504)（`migrations_applied=true`，`image_sha` 显式指定）绿。curl：/health 200；一次性学员号 `+8613810000059` 上传 4 秒 mp4 → `/students/:id/videos` 回非空 `poster_url`，取回 200 image/jpeg 640×360。env 未动。⚠️ 探针残留：testacct 号 `+8613810000040`~`059` 区间内本次新增 1 个 self_train_student 及其 1 条 ready set_video，可按需清理。
- **2026-11-03（plan-web spec 023 补充 粘贴超出末尾自动延长）** — `sha-c4ba51d02e2a823267fc663e9b282cf0c5e896ac`（=staging HEAD，#370 web/ 换装 plan-web main `91484aa` 即 plan-web#152：多天粘贴超出计划末尾时自动补整周（≤52），依赖 spec 058 纯延长放行（sha-e3bc8c2 已先行部署）；`VITE_API_BASE=''` + 国内 TestFlight / APK 链接各 1 处），无新迁移。[ACR build run 41592874986](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41592874986)、[部署 run 41593162289](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41593162289)（`migrations_applied=true`）绿。curl：/health 200；连续 3 次 GET / 均回新入口 `assets/index-f80e_c5D.js`，线上 JS sha256 与构建一致（`36a47f4e…`）。env 未动。
- **2026-11-03（spec 095 资料向导缩减 · 055 补充）** — `sha-b825e32d567acc52aa42ee897ebee19c09268321`（=staging HEAD，#359：`POST /students/me/onboarding/complete` 必填 17→12，去掉 `gym_tier` 与四项恢复量表；列与 PUT 字段不动，老客户端照常），无新迁移、无 web/ 换装。[ACR build run 41591029592](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41591029592)、[部署 run 41591509499](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41591509499)（`migrations_applied=true`，`image_sha` 显式指定）绿。curl：/health 200；complete 无 token 401。env 未动。Global 未部署（Global 安卓包在同步前不得带 095 缩减发版）。
- **2026-11-03（spec 058 有打卡的计划允许只延长）** — `sha-e3bc8c2e22572e6babf22d49fe60343e65a08b7f`（=staging HEAD，#367：`PATCH /plans/:id` 与 `days/batch` 对有打卡的计划放行纯延长——只增 `plan_weeks`（≤52）/ 推后 `end_date`、不改 `start_date`；缩短、改开始日、改模板仍 409 `PLAN_HISTORY_IMMUTABLE`），无新迁移、无 web/ 换装（网页 023 补充随后另行换装）。[ACR build run 41589969107](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41589969107)、[部署 run 41590401839](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41590401839)（`migrations_applied=true`）绿。curl：/health 200；`PATCH /plans/:id` 无 token 401。env 未动。
- **2026-11-02（plan-web spec 023 跨学员 / 跨计划复制粘贴）** — `sha-6d2e2853929f3edc4a91266874879fa090d07f81`（=staging HEAD，#364 web/ 换装 plan-web main `62792be` 即 plan-web#149：编辑器剪贴板按标签页保存，换学员、换计划、刷新后仍可粘贴；`VITE_API_BASE=''` + 国内 TestFlight / APK 链接各 1 处），无新迁移、后端代码未变。[ACR build run 41454057960](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41454057960)、[部署 run 41454655951](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41454655951)（`migrations_applied=true`）绿。curl：/health 200；连续 3 次 GET / 均回新入口 `assets/index-C6ZplcPA.js`，线上 JS sha256 与构建一致（`ce5cbe93…`）。env 未动。
- **2026-11-02（plan-web spec 022 动作块拖动排序）** — `sha-ea3de0cb2545f18944b9c49d39663b1c92d66345`（=staging HEAD，#362 web/ 换装 plan-web main `f920a90` 即 plan-web#148：折叠态动作块与展开态编辑行可在当天同一分区内拖动排序；`VITE_API_BASE=''` + 国内 TestFlight / APK 链接各 1 处），无新迁移、后端代码未变。[ACR build run 41448852252](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41448852252)、[部署 run 41449367380](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41449367380)（`migrations_applied=true`）绿。curl：/health 200；连续 3 次 GET / 均回新入口 `assets/index-2wdtFhiJ.js`，线上 JS sha256 与构建一致（`cb46a871…`）。env 未动。
- **2026-11-06（spec 061 撤销完成窗口放宽到 7 天，后端）** — 部署 `sha-87106f38dd419d6bd08378fafb72ccd7003a778b`（#379：`DELETE /plans/days/:dayId/complete` 窗口由同一训练日改为完成后 7×24h，仍只撤最近完成；错误码不变，换天撤销不变），无新迁移，web/ 未变（入口仍 `assets/index-Npf7pbLi.js`，连续 3 次 GET / 一致）。[ACR build run 42203200088](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42203200088)、[部署 run 42203907833](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42203907833)（`migrations_applied=true`）绿，curl：/health 200、undo 无 token 401。客户端 spec 104（iOS #418、安卓 #147）随下一班包。
- **2026-11-04（plan-web spec 024 服务期倒计时，网页）** — 部署 `sha-8c4e1dfb66a6a9864d01af384add7153731d867f`（#375 web/ 换装 plan-web main `f40c314` 即 plan-web#158；`VITE_API_BASE=''` + 国内 TestFlight / APK 链接），无新迁移，入口 `assets/index-Npf7pbLi.js`，[部署 run 41782113898](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41782113898) 绿，curl：连续 3 次 GET / 均回新入口，线上 JS sha256 与构建一致（`44bf7e72…`），两条安装链接各 1 处。staging 登录态走查待 David。
- **2026-11-04（spec 059 学员服务期，后端）** — 部署 `sha-845fc224cbc66140b81e73f4038f3c2023176831`（#373：accept 可选 `service_until`、`PUT /coach/students/:id/service-term`、花名册 `service_until`），依赖 0083（已先行应用），[部署 run 41780523236](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41780523236)（`migrations_applied=true`）绿，curl：/health 200。web/ 未换装（plan-web spec 024 待放行后另行 ship）。端到端由 Opus 在本机后端（同一代码 + 迁移 0001–0083）验收：设置/修改/清除、接收带日期、非法与超 5 年 400。Global 镜像推送 DOCR 失败（既有 403 问题，Global 未部署）。
- **2026-11-02（spec 057 + 021 教练解绑、学员备注、学员栏）** — 两次部署：① `sha-b3e45937ce74dce9f2bf68dad8e02a0168d7f5ed`（#356：`POST /coach/students/:id/unbind` + `bind_ended` 推送、对外 `ended`→`cancelled`+`ended_at`、已解绑教练只读权限、花名册 `include_ended` 与 `alias/bond_status/ended_at/today/pending_video_count`、备注改写 `coach_student_aliases`、申请 `previously_ended_at`），依赖 0082（已先行应用），[部署 run 41405295930](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41405295930)（`migrations_applied=true`）绿，curl：/health 200、unbind 无 token 401；② `sha-73007219a389522b02756b5401d397152735cc27`（#358 web/ 换装 plan-web main `25f4bb2` 即 plan-web#146：编辑器学员栏、学员备注、解绑与已解绑只读、老学员标签；`VITE_API_BASE=''` + 国内 TestFlight / APK 链接），入口 `assets/index-DuCVovjx.js`，[部署 run 41407824490](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/41407824490) 绿，curl：连续 3 次 GET / 均回新入口，线上 JS sha256 与构建一致（`fecd6971…`）。env 未动。端到端由 Opus 在本机后端（同一代码 + 迁移 0001–0082）验收：解绑/重复 404/学员 403、学员端 cancelled+ended_at、已解绑读 200 写 403、重新申请带 previously_ended_at、接受后备注保留；网页、iPhone 17e 绑定页提示亲验。staging 登录态真实数据走查待 David。
- **2026-10-30（spec 056 自选重量 / 自重 + 最低版本接口）** — `sha-5dc3aa7e925963281b2613deec55820b3616d97b`（=staging HEAD，#341：`load_mode` 新增 `free_weight` / `bodyweight`；对所有客户端，自重组仍按老格式下发；旧写入归一；`GET /app/min-version`，env 未配置时为 0）；无 web/ 换装。依赖迁移 0080，按例外顺序在部署之后执行（见上）。[ACR build run 40998249866](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40998249866)、[部署 run 40998616872](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40998616872)（`migrations_applied=true`，勾选时 0080 尚未执行，属有意的例外顺序）绿。curl 实证：/health 200；`/app/min-version?platform=ios` 与 `platform=android` 均回 `{"min_build":0}`，`platform=x` 回 400 `INVALID_PLATFORM`。`MIN_IOS_BUILD` / `MIN_ANDROID_VERSION_CODE` 未配置。
- **2026-10-28（spec 055 绑定接受推送 + 首次体验判定）** — `sha-3ee967697a8995e4f4ad266c373a5d899ea55764`（=staging HEAD，#338：教练接受绑定后给学员发 `bind_accepted` 推送；`GET /bind-requests/mine` 返回当前绑定的 `first_run`（欢迎页与第一份计划卡的判定，`first_plan` 只在已发布时返回）；埋点白名单新增 first-run 事件），无新迁移、无 web/ 换装。[ACR build run 40629666020](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40629666020)、[部署 run 40629928449](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40629928449)（`migrations_applied=true`）绿；同次 Global DOCR 镜像构建红（已知推送 403，未影响国内）。curl 实证：/health 200；`/bind-requests/mine` 无 token 回 401。env 未动。真推送送达与两端首次体验（rn#111 / ios#382）待真机验收。
- **2026-10-29（网页计划编辑器列按日历排序）** — `sha-dcec1b70cc17cbe9fe8089fa6223f90a95c90250`（=staging HEAD，#343：换装 plan-web main a56da09，即 plan-web#136——block 视图列按开始日的日历顺序显示，修复教练反馈的「周六 周日 周二 周三」乱序），无新迁移。[ACR build run 40804836459](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40804836459)、[部署 run 40805167994](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40805167994)（`migrations_applied=true`）绿。curl 实证：/health 200；线上入口 `assets/index-CFJ1VOS5.js`，sha256 与构建产物一致（7f99badb…）。env 未动。
- **2026-10-24（plan-web spec 020 反馈入口 + 整日反馈）** — `sha-31d471b20340e414a6c23510684ee386f780c1f3`（=staging HEAD，含 #335 web/ 换装 plan-web main `a174b42`：顶栏常驻「反馈」、点任何视频进反馈模式、反馈栏训练日与整日反馈、格头「已反馈」；#336 按 `VITE_API_BASE=''` + 国内 TestFlight / APK 链接重打包——#335 首次打包漏了两条安装链接，未部署即修正），入口 `assets/index-i-ZyAOIF.js`；无新迁移。[部署 run 40102911442](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40102911442)（`migrations_applied=true`）绿。curl 实证：/health 200；连续 3 次 GET / 均回新入口；线上 JS 与本地构建 sha256 一致（`ed83e0f7bfb3fa0f…`）。env 未动。登录态真实数据下的验收待 David 做。
- **2026-10-24（spec 054 + 019 总览重做）** — `sha-447d1ea2f4cb5547412e3cd320c0ac6740c3d104`（=staging HEAD，含 #328 spec 054 `GET /coach/overview-alerts` 与 `POST /coach/students/:id/plan-viewed`，及 #333 web/ 换装 plan-web main `1866523`：spec 019 总览并入邀请与申请、看板按「需要注意 / 正常」分段、可点提醒标签、后移按钮挪到展开卡右上角；按 `VITE_API_BASE=''` + 国内 TestFlight / APK 链接构建），入口 `assets/index-CpSWlOG0.js`；依赖迁移 0079（见上，已先行应用）。[部署 run 40066158878](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40066158878)（`migrations_applied=true`）绿。curl 实证：/health 200；连续 3 次 GET / 均回新入口；线上 JS 与本地构建 sha256 一致（`50eaf1bbf99a2c35…`）；两条新路由无 token 回 401（`/coach` 整组先鉴权，401 不能单独证明路由存在）。env 未动。登录态真实数据下的总览与提醒走查待 David 做。

- **2026-10-23（spec 053 + 017 教练动作收录）** — `sha-de8f31ff06bae2bcb67ade6fb240d0c7c258548c`（=staging HEAD，含 #323 spec 053 收录接口与可见性规则，及 #329 web/ 换装 plan-web main `f81f3c6`：spec 017 后台动作库「教练自建」与收录、教练端被收录动作只改名；同时带上 #327 已上的 spec 016 后台重做与 spec 018 繁体），入口 `assets/index-CEjmpDvS.js`；依赖迁移 0078（见上，已先行应用）。[部署 run 39897032154](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39897032154)（`migrations_applied=true`）绿。curl 实证：/health 200；连续 3 次 GET / 均回新入口；线上 JS 与本地 `VITE_API_BASE=''` 构建 sha256 一致（`eff5e981f0c800a1…`）；`/admin/custom-exercises` 与 `/exercises` 无 token 回 401（路由在线）；`/auth/login` 校验正常。env 未动。登录态真实数据下的收录 → 教练端 → 撤销走查待做。

- **2026-10-23** — `sha-1f635dcfe12722a64477bd24b4a46de4f4266ff7`（=staging HEAD，#327：含 #321 spec 052 繁体推送/邮件/动作名 + 0077、#323 spec 053 教练动作收录 + 0078；web/ 换装 plan-web main `985d03f`（spec 018 繁体、spec 016 管理后台重做），按 `VITE_API_BASE=''` + 国内 TestFlight / APK 链接构建，入口 `assets/index-GKaaP3Rv.js`）：部署前 David 经 DMS `information_schema` 核对 0077（`users.preferred_locale`）与 0078（`exercises.canonical_exercise_id`、`adopted_at`）均在；[ACR build run 39896294820](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39896294820)、[部署 run 39896617562](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39896617562) 绿。部署后核对：`/health` 200；入口 SHA-256 与本地构建一致（`240b79984e7f567e…`）；`?lang=zh-Hant` 登录页繁体、标题「MeetPR 課表編輯器」，默认仍简体。注：#325（c8956ae）漏了同源构建参数，c8956ae / 0840421 / 2d1a864 三次镜像构建红、未部署，由 #327 修复。登录态繁体推送与动作名由 David 走查验收。
- **2026-10-22（spec 014 按天排）** — `sha-6600381`（#322，仅换 web/ 产物：plan-web #125 `0a78687` 计划编排加「按天排」排版，行 = 星期、列 = 周，左上角切换，默认仍按周排），入口 `assets/index-Ca6vKyNa.js`：无迁移；[部署 run 39784751979](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39784751979)（`migrations_applied=true`，与上次部署 07a8ed3 相比只差 web/），/health 200、首页入口哈希一致、线上 JS 与构建产物 sha256 相同（`fd0094a2…`）。登录态真实数据下的验收待 David 在 staging 上看。
- **2026-10-29（数据修正：刘星计划按 10/31 重新分周）** — 非迁移。David 在 DMS 手动执行 `scripts/oneoff/2026-10-29-regroup-liuxing-plan-dms.sql` S0–S3：plan `02db605c-…431d` start 10/26→10/31、6→5 周、end 12/06→12/04、anchor*weekday=6，20 个训练日实际日期不变、处方与组未动，风险计数全 0。备份表 `public.rglx*{plans,days,exercises,sets}\_20261029` 保留，回滚用同文件 S4。网页编辑器实看 W1=10/31、11/1、11/3、11/4。原 DO 块版本在 DMS 报 dollar quote 错误未生效（无残留表）。
- **2026-10-29（网页表格导入开始日=首个处方日）** — `sha-e0e8cfa6b81f9b066dbfdf72873683e5d432a407`（=staging HEAD，#346：换装 plan-web main e3fe263 即 plan-web#138——带日期表格导入时开始日取第一个有处方的格子并重新分周，日期不变；截断提示改按真实丢弃的含处方源周判断），无新迁移。[ACR build run 40830731834](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40830731834)、[部署 run 40831074403](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/40831074403)（`migrations_applied=true`）绿。curl 实证：线上入口 `assets/index-CCGuXSLx.js`，sha256 与构建产物一致（8d213143…）。env 未动。
- **2026-10-19（spec 013）** — `sha-68bc5f3ffed31afec374aefc93b749186d43a5f1`（#316，仅换 web/ 产物：plan-web #121 `4c45e76` 视频反馈并入计划编排、积木视频标记、「显示实际」开关、聊天浮窗、总览待看 / 未读两列，删「反馈工作区」tab），入口 `assets/index-B3P--U5z.js`：无迁移；[ACR build run 39272628222](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39272628222)、[部署 run 39273173040](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39273173040)，/health 200、首页入口哈希一致、线上 JS 与构建产物 sha256 相同。
- **2026-10-19（spec 012 小热修）** — `sha-e079fd5201fe9853e8a641fa85768214232c1a59`（#314，仅换 web/ 产物：plan-web #120 `1f3ac14` 插入的训练日先显示为选中的空白卡、点击才编辑），入口 `assets/index-Ch_1-16h.js`：无迁移；[ACR build run 39229685939](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39229685939)、[部署 run 39230114962](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39230114962)，/health 200、首页入口哈希一致。
- **2026-10-19（spec 012 小热修）** — `sha-1117a00bec5dfb2601fc9cd476d6f56deafb8693`（#312，仅换 web/ 产物：plan-web #119 `cebb609` 插入「＋」改为居中 SVG、列头只写星期），入口 `assets/index-BTPnCYB1.js`：无迁移；[ACR build run 39227623604](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39227623604)、[部署 run 39227948563](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39227948563)，/health 200、首页入口哈希一致。
- **2026-10-19（spec 012 热修 E）** — `sha-1d6d862595b2c82be255ec8102ccf6a3672e9b03`（#310，仅换 web/ 产物：plan-web #118 `deedbae` 列头不再叠字、积木动作名不被挤、撤销插入不留空列、插入「＋」常驻），入口 `assets/index-ChCO68ht.js`：无迁移；[ACR build run 39225794291](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39225794291)、[部署 run 39226159950](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39226159950)，/health 200、首页入口哈希一致。
- **2026-10-19（spec 012）** — `sha-0310954208a78d79dea8c792cd01b38c09cb3fb3`（#308，仅换 web/ 产物：plan-web #116 `7641a14` 一周内插入 / 删除训练日、列头只写星期、卡片显示每周 Dx），入口 `assets/index-DLqZKyX2.js`：无迁移；[ACR build run 39221918295](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39221918295)、[部署 run 39222253372](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39222253372)，/health 200、首页入口哈希一致。
- **2026-10-19（热修）** — `sha-f989ebbab525708df819bdd7f0a01f1622bc86d7`（#306，仅换 web/ 产物：plan-web #115 `a41af9a` 编辑卡逐组强度 / 重量框换行显示，修上一版被裁切），入口 `assets/index-Bvf91qA6.js`：无迁移；[ACR build run 39210078031](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39210078031)、[部署 run 39210393916](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39210393916)，/health 200、首页入口哈希一致。
- **2026-10-19** — `sha-668552b5ede06afe31f9542797806eb312f35131`（=staging HEAD，#304：spec 051 动作历史按组 / 组×次筛选 + 组视频 id，纯读无迁移；web/ 换装 plan-web #113 `4b31241` spec 011 block 编辑器，入口 `assets/index-u4P-Dg4U.js`，沿用国内 TestFlight / APK 安装链接）：无新迁移，schema head 仍 0075；[ACR build run 39208228285](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39208228285)、[部署 run 39208553623](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39208553623)（/health 冒烟通过）。部署后核对：首页入口哈希一致、`/meetpr-icon-32.png` 200、`exercise-stats?sets=&reps=` 未登录 401。登录态功能验收由 David 在线上做。
- **2026-10-18** — `sha-e788574a5475da276cd65d687091660d99cd99c7`（#301，仅换 web/ 产物：plan-web #111 `a5611bb` iPhone TestFlight 下载引导）：[CI run 39022947779](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39022947779)、[ACR build run 39022947773](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39022947773)、[部署 run 39089552055](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/39089552055) 绿。无新增迁移，env 未动；回滚候选为上一镜像 `sha-973f224ea4791ff3f3796fe619233b9ee3613cb9`（spec 093 后端 + 0075，见上方 0075 条目，`docs/CODEX-JOURNAL.md` 第 358 行）。线上 `/health` 200，入口 `assets/index-DQZciHsL.js` SHA-256 `61529a1d158b796b27b1c4acdcadd49668232726dedcb4ede9fc5bdf6e6d6c08` 与本地构建一致（仓外部署核对记录）。Global 未部署。
- **2026-10-14** — `sha-1a1d6d702fce698abcc9d68abc66353e50340119`（=staging HEAD，含 #295 spec 050 学员自加记录与 #296 web/ 换装）：0074 已先行应用（见上）；[镜像 build run 38531905315](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/38531905315)、[部署 run 38532625578](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/38532625578) 绿（`migrations_applied=true`，David 网页手动 dispatch），env 未动。web/ 为 plan-web `b247c9f`（main `323b4ff` + #108 spec 010，`VITE_API_BASE=''` 构建；#108 合并后 main 为 `e6e9a14`，同带已合未换装的 #107）。David 本机 curl 实证：`/health` 200 `{"status":"ok"}`；首页入口 `assets/index-DWupIAVS.js`，SHA-256 `c8cfbbd7faaf8d17711f53c24bce5e5f1dfe9c5886c11462aa89979ef7878525` 与构建逐字节一致；`DELETE /sets/<uuid>` 未带令牌回 401（新路由在线，旧镜像为 404）。真机联调（David 同日走查通过）：安卓 CN 包自加动作写入与删除、plan-web 编辑器「实际」行显示当天记录 / 额外组 / 自加动作、教练 App 训练日详情「学员自加」。同日 env 变更：David 经 SAE 控制台新增 `RATE_LIMIT_MAX=1000`（原默认 100/分钟；本环境按负载均衡单一来源 IP 计数，内测时整站共用额度触发 429），线上 `RateLimit-Policy: 1000;w=60` 已核。
- **2026-10-12** — env 变更（无新镜像、无新迁移），David 经 SAE 控制台：10-11 新增 `MAIL_LOCALE=zh`、`EMAIL_SIGNUP_VERIFICATION=required`；10-12 把 `EMAIL_FROM` 由 `MeetPR <no-reply@send.meetpr.app>` 改为 `MeetPR <no-reply@meetpr.app>`（原值域名未在 Resend 验证，发信被 403 拒）。实证：163 邮箱收到中文注册验证码信（收件箱），带码注册回 201，库内新用户 `email_verified_at` 非空；手机号登录无回归。详见 `docs/deployment-048-2026-10-10.md` 完成记录。**国内 staging 邮箱注册现在必须带验证码。**
- **2026-10-11** — `sha-4a83c2240c7e12fdc555c2af66f5d30503af1ab3`（=staging HEAD，含 #290 spec 048 邮箱注册验证码与 #291 文档）：0072 已先行应用；[部署 run 38107234626](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/38107234626) 绿（`migrations_applied=true`），env 未动，新开关 `EMAIL_SIGNUP_VERIFICATION` 仍为默认 `off`。curl 实证（部署前后各一遍，结果一致）：`/health` 200；`POST /auth/login` 错误口令回 `AUTH_INVALID_CREDENTIALS`（手机号登录无回归）；`POST /auth/email/register/code` 回 404，body 与不存在的路径同形（`{"error":"not_found","path":…}`）；`POST /auth/email/forgot` 不存在邮箱 204；`POST /auth/email/login` 错误口令 401；`POST /auth/email/register` 非法邮箱 400 校验信封。**未做**：发信实测、打开 `required`、两个老账号补邮箱身份（见 `docs/deployment-048-2026-10-10.md` 第 3–6 步）。
- **2026-10-07** — `sha-7782a5945b9c9798cc20f5e69c576096cdb7cc64`（#282，纯 web/ 换装，P0）：plan-web main `f18ec2e`（#104，修复「复制上周计划到本周」只亮成功提示、不写入内容；根因是点击事件被当成目标选区传入，自 2026-08-10 起存在）。[镜像 build run 37599693656](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/37599693656)、[部署 run 37600110913](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/37600110913) 成功；health/登录路由/web bundle 冒烟通过。独立 curl 实证：/health 200，入口 `assets/index-C7mHqwjk.js` SHA-256 `e19c4cde1d0ec58b94ea49bb17ae9c4ecee37c138916311d84665faa227f5de1` 与构建逐字节一致，CSS 不变。无新增迁移，env 未动，schema head 仍 0070（0069 未应用）。David 于 2026-10-07 在国内站实点「复制上周计划到本周」确认正常；修复另由 web 仓 `copy-last-week.test.tsx` 回归测试（修复前红、修复后 7/7 绿）覆盖。Global 未随本次部署。
- **2026-10-07** — `sha-08403c1abe5099d937ffe9ea719b0835fb91e500`（#285，纯 web/ 换装，P0）：plan-web main `84985b1`（#106，修复草稿含已保存过的自重动作或旧 RPE 行时，改同日其他行或「复制上周」后整份草稿存不进去、发布被拦并误报「请检查网络」；根因是未改动行透传时带了 `load_mode: null` 等新强度字段，后端按键存在性走新强度校验、因缺 `target_weight` 以 422 拒收整批 `days/batch`，自 2026-09-02 plan-web #99 起存在；随车 #105 首帧定位不再覆盖已选训练日）。[镜像 build run 37605157900](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/37605157900)、[部署 run 37605534276](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/37605534276) 成功。独立 curl 实证：/health 200，入口 `assets/index-CDxuKwIk.js` SHA-256 `58b4d652d63fe92472bc6f01e07c30b31c869dd28e914abd014c7a4cefc70f8b` 与构建逐字节一致，CSS 不变，未登录 /plans 401。无新增迁移，env 未动，schema head 仍 0070（0069 未应用）。修复由 web 仓 `reconcile.test.ts`「opaque legacy set passthrough」回归测试（修复前 3 红、修复后全绿）与「网页请求体 × 后端 `BatchDaysBodySchema`」本地对照（修复前 3 拒、修复后 7/7 接受）覆盖；**尚未有登录态的线上实点验证**，待报障教练刷新后复测确认。Global 未随本次部署。

- **2026-09-16** — `sha-27bc3f7c938983ba6aeae9c3607a0b0d70415fbd`（#278，纯 web/ 换装与台账）：plan-web main `9cfc762`（#102，含 #101 后移与 #53 多日选择）。[部署 run 35074778452](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/35074778452) 成功；health/auth/sameorigin 冒烟通过，实际 JS/CSS 与构建逐字节一致，浏览器后移预览及多选工具栏可见。无新增迁移，schema head 0070（0069 未应用），APNs production 送达仍未验收。详情见 [上线记录](../docs/deployment-045-web101-53-2026-09-16.md)。

- **2026-09-16** — `sha-d0b919d7bc73979bfcafd370fc791ec6e4428747`（#276，spec 045 教练后移后端）。0070 已先行应用；[部署 run 35072260580](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/35072260580) 成功，旧实例退场，新镜像单实例 Running，health / 登录路由 / 同源 bundle 冒烟通过。随后完成 coach gate=true 的配置滚动并在新实例 Webshell 核验；web 换装验收见本批部署记录。

- **2026-08-11** — `sha-10f0db0`(=staging HEAD,#231 纯 web/ 换装:plan-web main@#84——David 反馈
  当日落地:追踪卡标题中文化(e1RM 趋势/容量趋势/平均 RPE 趋势/强度趋势/强度分布/次数分布/
  三项容量占比/体重),卡列表两列改单列一行一卡三 lift 图,图表 aspect-ratio 等比放大不拉扁)。
  同源 base(`VITE_API_BASE=''`)过闸。无迁移无 src 改动,schema head 仍 0062。经
  deploy-staging.yml(`migrations_applied=true`)部署,curl 验证:GET / 已回新入口
  index-CEt2pdyy.js。

- **2026-08-11** — `sha-5082c3e`(=staging HEAD,#229 纯 web/ 换装:plan-web main@#83 追踪图
  PowerSheets 式明暗/虚线/光幕——折线光幕渐变+glow+跨无记录日历周虚线段(含 Codex loop 抓出的
  共享槽位漏判修复),柱状图纵向明暗渐变,卡底图注)。前置 #228 首次换装被 build-push-staging 的
  same-origin 闸门拦下(产物误用 dev `/api` base,镜像未推),#229 以 `VITE_API_BASE=''` 重打
  同源包后过闸。无迁移无 src 改动,schema head 仍 0062。经 deploy-staging.yml
  (`migrations_applied=true`)部署,curl 验证:GET / 已回新入口 index-BQfkdoj-.js。

- **2026-08-11** — `sha-20ed5f7`(=staging HEAD,#223 纯 web/ 换装:plan-web main@881dfee = #82
  plan-web SPEC-038——追踪图横纵坐标轴+数据点常显数值;编排页已打卡行在强度/重量目标格下
  逐组显示学员实际完成,超阈红(重量±5kg/RPE±1/%±5pp)/力竭红/阈内黄。build 含 #81 viewed
  徽章为超集,顺带补齐 #222 的部署。经 deploy-staging.yml(`migrations_applied=true`)部署,
  无迁移无 src 改动,schema head 仍 0062。curl 验证:GET / 已回新入口 index-DinRWxUa.js(200)。
  注意:backend 仓另有「spec 038 = 视频徽章」,与 plan-web docs/SPEC-038 系两仓独立序号,勿混。

- **2026-08-11** — **0062 应用 + spec 038 全链路两连部**(视频「待审」徽章真观看语义,教练实测反馈当日修):
  psql 外网通道当日恢复(8/10 的超时未复现),先 `pg_dump` 全量备份(882KB,backups/…pre-0062)再应用 0062
  (回填命中 5 条历史视频)。部署 ①`sha-4de1481`(#220 backend:POST /videos/:id/viewed + 列表 viewed_at);
  ②`sha-7797535`(#222 web/ 换装,入口 index-D1139j5y.js)。中途两坑收档:#221 bundle 忘带
  `VITE_API_BASE=''` 被镜像门禁拦下(门禁工作正常);`gh run watch | tail` 吞退出码把 cancelled 构建
  报绿——用 `gh run view --json conclusion` 查真值,别信管道退出码。

- **2026-08-11** — `sha-7a18981`(=staging HEAD,#218 纯 web/ 换装:plan-web main@495efa4 = #80
  选中日页眉学员画像全量内联(未选动作/未绑定/填写完整三态)+动作态历史深度(次数 PR 表/
  逐组明细折列/组数桶最近 2 次)+名字防压裁、e1RM 缺失回退登记 1RM、组序号从 1 起)经
  deploy-staging.yml(`migrations_applied=true`)部署。无迁移、无 src 改动,schema head 不变(0061)。
  curl 验证:GET / 已回新入口 index-BWIPt9_J.js(与本地 VITE_API_BASE='' 产物一致,200)。env 未动。

- **2026-08-10** — `sha-7207ab6`(=staging HEAD,#217 纯 web/ 换装:plan-web main@1dd146f = #79
  拆除跨周并集幽灵行——David 真数据否决空槽设计,每天只渲染本周实际动作行,拖拽/剪贴板回归
  本周内)经 deploy-staging.yml 部署。无迁移、schema head 不变(0061)。
  curl 验证:入口 index-DASrgeqd.js 与本地构建一致。env 未动。当日周带第四次换装。

- **2026-08-10** — `sha-cd8876c`(=staging HEAD,#216 纯 web/ 换装:plan-web main@dc5a978 = #78
  周带体验批「训练日序数/休息细条层级/周几全卡/重量语义归重量列(强度五项·重量四态)/加动作与
  主项变式文案/D1 周几创建后锁定+存量逐组差异重量保真」)经 deploy-staging.yml 部署。
  无迁移、schema head 不变(0061)。curl 验证:入口 index-uhIR0-8-.js 与本地构建一致。env 未动。

- **2026-08-10** — `sha-af945b1`(=staging HEAD,#215 纯 web/ 换装:plan-web main@7f8b52d = #77
  周带回滚修复批「吸附整周/周间隔/‹›成对+⌥←→翻周/空槽=本周未安排/老kg行强度列显示固定重量承接/
  门禁任一即可全链」)经 deploy-staging.yml(`migrations_applied=true`)**重新上线周带编辑器**。
  无迁移、schema head 不变(0061)。curl 验证:入口 index-KpiD4wJS.js 与本地构建一致。
  **线上复查**:老 kg 行=固定重量+kg、老逐组 RPE 行=原值 7/8/9、空槽=本周未安排;
  打开存量计划除登录外全 GET 零写入(二次实证)。David 预览终验通过后上线。env 未动。

- **2026-08-10** — **回滚**:`image_sha=27e7131`(web=index-C3cacWwY,spec 034 v2.1 全景网格)经
  deploy-staging.yml 指定镜像重部署,覆盖 sha-3525216 的周带编辑器上线。原因:David 真数据走查,
  周带在两周交界滚动位+并集空槽的呈现被读成「组/次/重量丢失」(数据经核实完好:页眉统计来自
  服务端行数据、打开零写入已实证)——判定为设计缺陷即刻回滚,修复吸附/空槽样式后再重上。
  staging 代码分支不动(main/staging 仍含周带,仅线上镜像回退)。curl 验证:入口已回 C3cacWwY。

- **2026-08-10** — `sha-3525216`(=staging HEAD,#214 纯 web/ 换装:plan-web main@c9cf233 = #76
  spec 037 周带编辑器全批「横向周带+scroll-spy/冻结骨架对齐/派生徽章贴名/页眉集成上下文/
  七天全摆休息派生/D1 周几锚全链」)经 deploy-staging.yml(`migrations_applied=true`)部署
  `meetpr-backend-staging`。无迁移、schema head 不变(0061)。产物 origin/main 构建、
  pre-commit 未改字节(cmp 核过);curl 验证:GET / 回新入口 index-BaT3Mab4.js。
  **数据红线实测**:测试教练号线上打开存量 12 周计划,网络面板除登录外全 GET 零写入
  (存量行 reconcile 零写入契约活体实证)。env 未动。

- **2026-08-10** — `sha-27e7131`(=staging HEAD,#212 spec 037 v1.1 plan_exercises.target 三写路径 + 各 docs)经
  deploy-staging.yml(`migrations_applied=true`)部署 `meetpr-backend-staging`。
  **先应用 0061 再滚镜像**(DMS SQLConsole,David;schema head 0060→0061)。
  注:target 字段随 v1.2 翻案(目标列回派生徽章)成为休眠列,plan-web 不写入;字段保留防
  未部署代码 INSERT 引用缺列 500,亦留将来复用。curl 验证:/health 200。env 未动。

- **2026-08-10** — `sha-38587bb`(=staging HEAD,#211 spec 037 W0:plans.anchor_weekday D1 周几展示锚)经
  deploy-staging.yml(`migrations_applied=true`)部署 `meetpr-backend-staging`。
  **先应用 0060 再滚镜像**(DMS SQLConsole,David;schema head 0059→0060)。
  curl 验证:/health 200、登录 200;纯 API 冒烟因测试教练号无绑定学员止步于建计划
  (TRAINEE_NOT_FOUND),PATCH 活体验证归 spec 037 W1 预览走查。env 未动。
  ⚠️ 本机 psql→RDS xo 外网通道当日失效(TCP 通、PG 层超时,疑白名单/IP 变动),迁移改走 DMS。

- **2026-08-10** — `sha-d0e7777`(=staging HEAD,#210 纯 web/ 换装:plan-web main@f5b1e6d = #75
  spec 034 强度体系全量扩展 v2.1「强度列六选一+独立重量列+值层逐组化」;同车 #209 spec 037 文档)经
  deploy-staging.yml(`migrations_applied=true`)部署 `meetpr-backend-staging`。无迁移、schema head 不变
  (0059)。产物从 origin/main 以 VITE_API_BASE='' 构建,pre-commit prettier 未改产物字节(cmp 逐字节核过);
  curl 验证:GET / 回新入口 index-C3cacWwY.js(与本地 dist 一致)。env 未动。

- **2026-08-09** — `sha-cc9fada`(=staging HEAD,#206 spec 034 v2.1 稀疏逐组值放行:单值强度模式
  「该组强度或重量至少其一」,plan-web W2 互审跨契约 BLOCKER 的 backend 配套)经
  deploy-staging.yml(`migrations_applied=true`)部署 `meetpr-backend-staging`。
  无迁移、schema head 仍 0058;本次按 bd21805 教训先等镜像进 ACR 再 dispatch,一次绿。
  curl 验证:/health 200。env 未动。当日第四次部署。

- **2026-08-09** — `sha-9dc948e`(=staging HEAD,#204 纯 web/ 换装:plan-web main@c7caef8 =
  #73 追踪 tab 8 卡教练看板 + #74 花名册 e1RM 徽章列)经 deploy-staging.yml(`migrations_applied=true`)
  部署 `meetpr-backend-staging`。无迁移、schema head 不变。产物与本地 dist 逐字节比对一致后入库;
  curl 验证:GET / 回新入口 index-BHCfiquh.js。当日第三次部署。

- **2026-08-09** — `sha-fabe380`(#202 spec 036 追踪看板聚合:收编 #94 的 e1rm_series/weekly_volume
  基底并新增 weekly_family_metrics/intensity_distribution/rep_distribution,纯读无迁移)经
  deploy-staging.yml(`migrations_applied=true`)部署 `meetpr-backend-staging`。
  首次 dispatch 复踩「镜像未进 ACR」竞态,等 build-push 完成后二次 dispatch 绿(同 bd21805 教训)。
  curl 验证:教练号实测 exercise-stats overview 五个聚合字段齐全。当日第二次部署。

- **2026-08-09** — `sha-bd21805`(=staging HEAD,#203 spec 034 W1 强度体系全量扩展 + #194 spec + 账本)经
  deploy-staging.yml(`migrations_applied=true`)部署 `meetpr-backend-staging`。
  **先应用 0058 再滚镜像**(psql 本地→xo 外网,Claude;schema head 0057→0058):7 条 ALTER 全成,
  information_schema 验七列类型(rpe_low/high→NUMERIC(3,1) 等)+ 两 CHECK(load_mode 六值枚举、
  intensity_values 值域)到位。纯 additive 无数据变更,未做全量备份(同 0052/0054/0055 先例)。
  ⚠️ 部署踩坑记录:第一次 dispatch 失败于「Verify image exists in ACR」——连环合并(#203→#194→账本
  直推)让前两个 sha 的镜像构建被并发组逐个取消,HEAD 镜像尚未建成;等 bd21805 构建完成后二次
  dispatch 即绿。教训:**连环合并后先等最终 HEAD 的镜像进 ACR 再 dispatch 部署**。
  curl 验证:/health 200、/auth/login 空 body 400(非 5xx,登录红线守住)。env 未动。

- **2026-08-08** — `sha-2d148f8`(=staging HEAD,#199 纯 web/ 换装:plan-web 自定义动作新建
  支持选「主项变式」分类,plan-web main@89009f4)经 deploy-staging.yml(`migrations_applied=true`)
  部署 `meetpr-backend-staging`。无迁移、无 src 改动,schema head 不变。
  curl 验证:GET / 已回新入口 index-CcE7XtKu.js(与本地 VITE_API_BASE='' 产物哈希一致)。env 未动。

- **2026-08-02** — `sha-2adbbeb`(=staging HEAD,#188 仅新增迁移 0056 与测试,无 src 改动)经
  deploy-staging.yml(`migrations_applied=true`)部署 `meetpr-backend-staging`。
  **先应用 0056 再滚镜像**(psql 本地→xo 外网,Claude;schema head 0055→0056):
  杠铃卧推(ca70-…01b4)accessory→main_lift_variation/bench,竞技卧推不动;
  UPDATE 1 行,SELECT 验证「竞技卧推=main_lift/bench」「杠铃卧推=main_lift_variation/bench,非比赛」。
  迁移前全量备份 `backups/staging-pre-0056-20260802T120758.sql.gz`(720K,本地)。
  curl 验证:/health 200、/auth/login 空 body 400(非 5xx,登录红线守住)。env 未动。
  ⚠️ 备注:`scripts/backup-db.ts` 在 pg_dump 18 下失效(PGDATABASE 不展开 URL),本次为手动
  `pg_dump "$DATABASE_URL" | gzip` 等价备份,脚本修复已另立任务。

- **2026-07-22** — `sha-b62de27`(=staging HEAD,#97 纯 web/ 换装:三处误用品牌红的按钮改回设计系统
  规定的中性/主按钮填充——视频反馈「发送」、绑定请求「接受」、播放速度选中态,改用 `fg-primary`/`bg`
  以便浅色模式正确反色;bundle 源 plan-web `de40b53`/入口 `index-1lmGK0KK.js`)经 deploy-staging.yml
  (`migrations_applied=true`,**无迁移**,schema head 仍 0046)部署 `meetpr-backend-staging`;env 未动。
  curl 验证:GET / 回新入口(旧 `index-DnDfF7y7.js` → 新 `index-1lmGK0KK.js`)、/health 200、
  /auth/login 空 body 400(非 5xx,登录红线守住)、线上 CSS 三处均已无 `--brand-red`。
  换装前已核对旧 bundle 已含 PR #27/#28,本次不夹带其他未审改动。

- **2026-07-22** — 应用 **0045-init-chat**(PR #92,spec 024 教练↔学员 1:1 聊天 W1):建 `conversations`
  / `messages` / `conversation_reads` 三表 + 三索引,并把 `attachments_kind_check` 换成含 `chat_image`
  的新约束(枚举保留原有 `set_video` / `onboarding_video` / `onboarding_doc`,零 kind 丢失)。
  工具:DMS 控制台(David),执行成功 **11 条语句**。**号段回补**:0045 晚于已落库的 0046 应用,
  两者对象不相交(0046 只加 `feedback.video_id` 外键,0045 只换 `attachments.kind` 的 CHECK),
  无顺序依赖;schema head 仍为 **0046**。
  ⚠️ 本份迁移文件**未自带** `SET search_path TO public;`(0042/0044 同样没有,只有 0046 有),
  DMS 控制台跑必须手加该行,否则撞 `permission denied for schema information_schema`。
  同批滚镜像 `sha-7b65af4`(= #92 后端全部聊天代码,零 `web/` 改动)。
  curl 验证:`/health` 200;四条聊天路由 `GET/POST /conversations`、
  `GET /conversations/:id/messages`、`POST /conversations/:id/read` 全回 401 `AUTH_INVALID_TOKEN`
  (证明已挂载且受鉴权保护),对照 `/conversations-nope` 回 404(证明 401 不是兜底);
  既有 `POST /auth/login` 空体仍回 400,未被打坏。

- **2026-07-22** — 应用 **0046-add-feedback-video-id**(PR #93,spec 025 视频级教练反馈):`feedback`
  加可空 `video_id → attachments(id) ON DELETE SET NULL`,纯 additive。工具:DMS 控制台(David),
  执行成功 4 条语句(`BEGIN` / `SET search_path` / `ALTER TABLE` / `COMMIT`)。schema head 0044 → **0046**
  (0043 仍被 open PR #77/#79 占号、0045 被聊天波 #92 占号,两处待各自合并后回续)。
  同批滚镜像 `sha-cc1ba36`(= #93 后端改动 + plan-web 视频弹窗新 bundle 的 `web/` swap)。
  **⚠️ 本次差点重演 2026-07-20 全站 404**:裸 `npm run build` 会把 `/api` 烘进 bundle
  (`client.ts` 的 `VITE_API_BASE ?? '/api'` 是 dev 代理默认值),同源部署**必须** `VITE_API_BASE=''`。
  首次构建确实中招,靠 `bd4da5a` commit message 记的那条验证在 push 前发现并重建。上线后已 curl
  线上 chunk 实证:`const e=""`、`"/api"` 出现 **0** 次;`/coach/students` 未认证回 401(非 404/502)。
  注:机械闸早已存在(`fd674dc`,出镜像前验同源 marker + 部署后自动 smoke),坏包本来也进不了线上;
  本次的人工前置验证只是省了一轮红 CI,**不要再重复造这道闸**。

- **2026-07-17(晚)** — 应用 **0039-multi-device-sessions**(PR #59,多设备会话):建 `sessions` 表
  (每设备一行,60s 轮换宽限治丢包竞态,上限 5 活跃会话),backfill `INSERT 0 124`——124 个在用
  refresh token 全部平移,**零登出**;legacy 回退路径保证「迁移后、滚镜像前」窗口内旧代码继续轮换
  `users.refresh_token_jti` 的 token 也能在新代码下换入 session。同批补应用 **0041-init-activity-ledger**
  (`training_sessions`/`student_events`/`student_signals` 3 永久表 + backfill 临时表自建自删)与
  **0042-init-device-tokens**(`device_tokens`),两者代码(spec 018 账本 / #75 push pipeline)早已合入
  staging,属「合了未应用」补账。工具:本机 psql 直连(默认 search_path=public,无 DMS 坑);
  三文件逐个 ON_ERROR_STOP 执行,均 COMMIT;事后校验 5 张新表全在、`sessions` 计 124 行。

- **2026-07-17** — 滚镜像 `sha-0c16428`(#76 auth refresh 接受 snake_case `refresh_token`,治 iOS 全员 15 分钟 token 刷新 400/BindGate 死锁;**零迁移**,schema head 仍 0040)。本次为**一键部署 workflow(#71,spec 018)首跑**,凭证已配,此后部署 `gh workflow run deploy-staging.yml`。同日 OSS 开**传输加速**,SAE env `OSS_ENDPOINT` 改 `https://oss-accelerate.aliyuncs.com` 并再滚一次生效(治海外上传 ~20KB/s 卡 0%)。curl 验证三绿:refresh 探针 400→401、`/uploads/initiate` 签名域名=`meetpr-videos-prod.oss-accelerate.aliyuncs.com`、5MB 分片 PUT 1.7s(~~3MB/s)。⚠️ 探针残留:一次性测试号 `+8613900008871`~~`8875`(self_train_student,无业务数据)+ 数条 1KB/5MB `uploading` 状态 attachments,可按需清理。

- **2026-07-16** — 对账 0040-exercise-competition-stance(#69 e1RM 竞技动作解析)。**发现该列早已在库,漂移只在账本**:
  部署镜像 `sha-caf7796`(=caf7796,含 #69 代码)在 [exercise-stats.ts:32](../src/handlers/exercise-stats.ts)
  等 4 文件约 8 处显式引用 `exercises.competition_stance`,而账本 head 停在 0038,原判「未 apply → 42703→500」。
  DMS 实查(`SET search_path TO public;`):`information_schema.columns` 命中 `competition_stance text`(9ms);
  `SELECT name, competition_stance FROM exercises WHERE competition_stance IS NOT NULL` 返回 **4 行齐**(5ms):
  传统硬拉→conventional / 高杠位深蹲→high_bar / 低杠位深蹲→low_bar / 相扑硬拉→sumo,即 0040 的 ALTER+4 UPDATE
  已完整提交。**应用时点未见于账本**(caf7796 部署行当时记「零迁移」,推测 0040 随 #69 前后手动应用但漏记本文件);
  本次纯补账本,**无任何 DB 写操作**。curl 佐证线上健康(踩之前会 42703 的路径):`/health` 200、
  `GET /coach/students/:id/exercise-stats`(overview,走 line 221 select) 200、同端点带 `?exercise_id=传统硬拉`
  (detail,强制 line 32 `e.competition_stance` join select) 200——均未 500。
  ⚠️ **验证探针在 staging 造了测试数据**:教练 `+8613900000042`(id `1237a673-0ab1-49b2-9fbe-c39e06a738aa`)、
  学员 `+8613900000043`(id `24d0b844-051b-4e1a-9116-d44b4dc10b69`)、一枚个人永久邀请码(`XKKQM2LP8G`)、
  一条 accepted 绑定 + 一条 accepted bind_request。均无业务数据(无 set_logs/plans),可留作测试夹具或按需清理
  (清理顺序:bonds/bind_requests → invite_codes → users,或直接 `DELETE FROM users WHERE phone IN ('+8613900000042','+8613900000043');` 靠 FK 级联)。
- **2026-07-13** — 应用 0029-init-events + 0030-init-analytics-feedback(埋点 spec 008,#38 合 staging):
  events 宽表(`event_id` UNIQUE + `user_id` FK ON DELETE SET NULL + 4 索引)+ analytics_feedback
  自由文本隔离表(2 索引)。DMS 两段各带 `SET search_path TO public;` 执行成功(8 语句 5ms / 6 语句 6ms)。
  ⚠️ 号段回填:0029/0030 是补进 0028 与 0031 之间的历史空号(本仓无 runner,纯手工无碍),schema head 仍 0038。
  ✅ **端点已上线**(2026-07-13):SAE 滚 `sha-2cacea6` 后 curl 验证 `/events/config` 200 `{enabled:true,sample_rate:1}`、`POST /events`(anon app_open)204、partial-accept(含无效事件名)仍 204、`/health` 200。
- **2026-07-12** — 应用 0038-whole-plan-shift(spec 054 顺延 V2,#57):`plan_day_shifts` 加
  `batch_id`/`created_at`,唯一约束改 (plan_day_id, batch_id) 支撑撤销。DMS 执行成功(4 语句 9ms);
  事后 schema 校验:两新列 + 两新索引(`plan_day_batch_uidx` / `batch_created_idx`)在,
  旧约束 `plan_day_shifts_plan_day_id_key` 已删。⚠️ 下一批 0039(多设备会话,PR #59)合并后同款流程。
- **2026-07-10** — 补齐 0031→0037(共 7 个)根治部署漂移。应用前先做 RDS 全量快照
  (恢复点 18:07:34);逐个 DMS 执行、每个 `SET search_path TO public;`;事后 schema 校验
  (set_logs 4 新列 / 7 新表 / 6 枚举全在)+ curl 验证 `POST /sets/log` 500→201。

## SAE 镜像部署记录（同为手动步骤,滚镜像后追加一行）

- **2026-11-15（新建草稿保存训练日）** 国内 SAE 已部署 `sha-9a6cec911837aeeac7d85537c042f392a5ab327b`（[修复 #410](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/410)）。[CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43691021961)、[镜像构建](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43691021814)和[部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43691273234)通过。沿用已应用的 0087。部署后登录路由、健康检查通过，07:45 UTC 独立核对网页 HTML、JS、CSS 与发布包一致。

- **2026-11-15（教练网页训练星期）** 国内 SAE 已部署 `sha-c8c80f86d5b4a8c931cce0f579784f712210ecfa`（[#408](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/408)），前端来自 [web #171](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/171)。本次仅替换网页资源，沿用已应用的 0087。[CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43689134153)、[镜像](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43689134161)及[部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43689339984)成功。07:19 UTC 公网健康检查通过，HTML、JS、CSS 与发布包字节一致。Chrome 使用线上资源及合成 API 验证 12 周草稿，应用后刷新保留 48 个训练日和 36 个休息日。

- **2026-11-13（spec066 / web028 休息日）** — `sha-0fede2a099cd76002a1576da10e38b0431cf59fd`（#405），包含 web #168 七日网格及后端休息日持久化/学员过滤。0087 已先行应用并核验，RDS 手动备份成功。合并后 [CI43370469348](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43370469348)、[镜像43370469353](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43370469353)、[部署43370894290](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43370894290) 全绿。独立核验 health200、线上 HTML/JS/CSS 与候选哈希一致；线上真实资源配隔离API夹具验证28格、切换恢复和两种布局，无真实用户写入。`PLAN_REST_DAYS_ENABLED` 尚待控制台启用及运行时核验，不能据此宣布功能已开放。仅CN；[本卡JOURNAL](../docs/journal/2026-11-13-066-A.md)。

- **2026-11-13（web 027 视频与计划联动）** — `sha-fe93336d0029c41f7cac8838faa9f5b095f7d133`（#404），纯 web/ 换装已合并的 plan-web #166 / main `4f07f7a`：播放日贴齐、高亮与横向浏览。无后端代码/env/迁移变化，沿用 0085/0086 已应用状态。[部署 run 43365552034](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43365552034) 绿，health/login/同源入口门禁通过；独立核对线上 HTML/JS/CSS 哈希与 Build ID `1794543197927` 全匹配。线上真实资源配隔离 API fixture 浏览器复验通过，无真实数据写入。仅国内 SAE，海外未动。详见 [本卡 JOURNAL](../docs/journal/2026-11-13-web027-video-plan-deployment.md)。

- **2026-11-13（web 038 教练重量偏差）** — `sha-4d54e038773571a0ff50751e6ec85e3e7bde9976`（#402），纯 `web/` 换装。后端代码/env/迁移未变，沿用 0085/0086 已应用状态。[部署 run 43363239954](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43363239954) 绿；health/login/同源入口门禁通过。独立核对线上 HTML/JS/CSS 与产物逐字节一致，build ID `1794541359771`；线上资源配隔离 API fixture 的 Chrome 复验通过，未写真实数据或发送消息。仅国内 SAE。完整证据见 [本卡 JOURNAL](../docs/journal/2026-11-13-web038-weight-warning-deployment.md)。

- **2026-11-12（web 026 教练统一沟通）** — `sha-0a8f1dcfd56be6e1567a78f086a5df5c4b824eb1`（#400），纯 `web/` 换装，后端代码/env/迁移未变，既有 0085/0086 状态沿用。[部署 run 43161055914](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43161055914) 绿；health/login/同源入口门禁通过；独立核对线上 `index-BoECzI9j.js` 与 `index-CCESVbej.css` SHA256 和 build ID `1794460338852` 全匹配。实际线上资源配隔离 API fixture 的浏览器交互复验通过，无真实消息发送。仅国内 SAE，海外线未动。完整证据见 [本卡 JOURNAL](../docs/journal/2026-11-12-web026-deployment.md)。

- **2026-11-11（spec 065 全天一览）** — `sha-18afe5fac0d6b8ae3b623a4a3614335b326a7f2c`（=staging HEAD，#397 合并），依赖 0085 + 0086（已先行应用）。[部署 run 42951098925](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42951098925)（`migrations_applied=true`）绿；curl：/health 200。env 未动。`weight-suggestions` 接口已上线但两端暂不调用（David 11/11 选 A，历史预填暂缓）；老客户端不带 `X-MeetPR-Caps` 时空重量仍回 `"0"`。
- **2026-11-10（spec 046 每日体重记录）** — `sha-dfca1ef310d029d0535fc5e548e9f1a62bad10b9`（=staging HEAD，#289 合并），依赖 0071（已先行应用）。[部署 run 42768236235](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/42768236235)（`migrations_applied=true`）绿；curl：/health 200，`/students/me/body-weights` 无 token 401。env 未动。两端体重页（rn#169 / meetpr#447）登录态联调待做。
- 2026-09-02 — `sha-d604c8c`(=staging HEAD,#273 已发布计划 batch 更新入 outbox 推 plan_updated + 注册 plan_published builder + 纯树改动 bump updated_at,#274 纯 web/ 换装 plan-web #99:横幅在场直接更新 + 逐组字段透传,入口 index-DVyPjsWT.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署 `meetpr-backend-staging`(deploy run 33622747305 绿);env 未动。curl 验证:/health 200、GET / 回新入口。配套 iOS #339 已落 release/1.0 进 1.0(22)。
- 2026-08-22 — `sha-7b8e931`(=staging HEAD,#262 反馈视频摘要带 `rpe`:feedback-fetch 多 select
  `sl.rpe`,学员/教练共用投影 toFixed(1)/null,无新迁移)经 deploy-staging.yml(migrations_applied=true)
  部署 `meetpr-backend-staging`,deploy run 32576924685 绿(镜像 build run 32576708760)。curl 实证:
  /health 200。插曲:合并后立刻触发的 deploy run 32576710124 因镜像尚未进 ACR 被 Verify 门禁拦下
  (既有 gotcha「合并后要等镜像进 ACR 再部署」再次应验),等 build-push 完成后重跑即绿。
  iOS 侧消费方 = release/1.0 #335(学员「教练反馈→关联视频」角标的 RPE 胶囊自此点亮)。
- 2026-08-22 — `sha-2c10b73`(=staging HEAD,#263 教练自建动作 `PATCH/DELETE /exercises/:id` + POST 收
  `name_en`,无新迁移;同 sha 含 web-swap plan-web main@8f334e3 #93 自建动作编辑/删除+英文名+搜索召回)
  经 deploy-staging.yml(migrations_applied=true)部署 `meetpr-backend-staging`,deploy run 32599729752 绿
  (镜像 build run 32599469870)。curl 实证:/health 200、入口 `assets/index-BZ85_TOU.js`、PATCH/DELETE 未鉴权
  返 401(路由在)。数据回填:`scripts/backfill-custom-exercise-name-en.sql` 经 psql 直连 RDS 事务提交,
  自建 18 行中 15 行 name_en 填充(David 08-22 审定),余 3 行为教练新建未译。
- 2026-08-21 — `sha-e358a9f`(=staging HEAD,纯 web/ 换装:plan-web main@aab9746 = #92 W0 通用三态五件套
  (SkeletonRows/SkeletonCard/ErrorState/EmptyState/InlineFail + 150ms/300ms 延迟 hook,admin 改用共享件)
  - W4 花名册单元格级三态(失败哨兵拆出 null 混义,e1RM 徽章失败不再伪装「尚无实测」,overview 失败不再毒化缓存))
    经 deploy-staging.yml(`-f image_sha` 显式,migrations_applied=true,无新迁移)部署;**同 sha 同时经 deploy-global.yml 部署海外线**。
    curl 验证:CN 与 api.meetpr.app 双线入口均回新 index-CtMItCqo.js、双 /health 200。
    插曲:前一枚 sha-cf812cf 同内容换装因账本 md 未过 prettier 被 Verify-before-image-push 门禁拦下(临时 worktree 无 node_modules,husky 静默未跑),e358a9f 补格式后重出镜像。
- 2026-08-21 — `sha-0fb4c90`(=staging HEAD,纯 web/ 换装:plan-web main@582c247 = #90 三条 P0 三态修复
  (切学员闪空态可点新建/视频列表失败静默空数组/错误死胡同唯一出口清草稿镜像)+ #91 教练游标可见
  (进行至 WxDy+滞后徽章,completed_at 消费)+ PlanEditor UTC today 改本地)经 deploy-staging.yml
  (`-f image_sha` 显式指定,migrations_applied=true,无新迁移)部署;**同 sha 同时经 deploy-global.yml 部署海外线**。
  curl 验证:CN 与 api.meetpr.app 双线入口均回新 index-Bj6iZFjx.js、双 /health 200。构建带 VITE_API_BASE=''。
- 2026-08-11 — `sha-7797535`(=staging HEAD,#222 纯 web/ 换装:plan-web main@3b9fd47 = #81 播放过半即调
  POST /videos/:id/viewed,待审/已反馈徽章按 viewed_at 实时翻转;#221 首枚 bundle 带 dev '/api' base 被
  build-push 门禁拦下未出镜像,本枚 VITE_API_BASE='' 重建)经 deploy-staging.yml(`-f image_sha` 显式指定,
  migrations_applied=true,无新迁移)部署;curl 验证:GET / 回新入口 index-D1139j5y.js、/health 200。
- 2026-08-11 — `sha-4de1481`(=staging HEAD,#220 spec 038:attachments.coach_viewed_at + 幂等
  POST /videos/:videoId/viewed + GET /students/:id/videos 返回 viewed_at)经 deploy-staging.yml
  (migrations_applied=true,**0062 已先行应用**:Claude psql 外网,UPDATE 5 回填)部署;curl 验证:
  /health 200、新端点无 token 401(路由活)、GET / 入口未变(web 换装在后续 sha-7797535)。

- 2026-08-10 — `sha-81d4ad6`(=staging HEAD,#207 **P0 修复**:迁移 0059 推进制换制回填——0057 只建空表未回填历史完成,1.0(18) 外测学员游标回卷 W1,真实学员今日卡显示 7 月计划;镜像对 0058 版零行为差异,纯保持镜像=HEAD)经 deploy-staging.yml(`-f image_sha` 显式指定避开 docs 提交竞态,`migrations_applied=true`,**0059 已先行应用**:David psql 外网,`INSERT 0 393`)部署;curl 验证:`/health` 200、`/auth/login` 空体 400 信封正常。污染盘点(scratch 只读脚本):08-09 后错落到旧训练日的 set_logs **0 条**;manual 结算 1 条(+8613800000011 W1D2,该日本会被回填,无害保留)。修复对客户端即时生效,无需发包。

- 2026-08-01 — `sha-4ec9572`(=staging HEAD,纯 web/ 换装:plan-web 标注改活视频透明图层+发送时定格 #72,
  入口见 curl)经 deploy-staging.yml(migrations_applied=true,无迁移)部署 `meetpr-backend-staging`;
  env 未动。curl 验证:GET / 回新入口(与本地 dist 逐字节一致)。

- 2026-08-01 — `sha-18cf7bd`(=staging HEAD,纯 web/ 换装:plan-web 标注模式锁播控修复 #71,
  入口 index-DyTKlLmV.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口。

- 2026-08-01 — `sha-3ebd9c7`(=staging HEAD,两级部署:①#181 打点携带标注帧,**迁移 0055 已先行应用**
  (psql 本地→xo 外网,Claude;schema head 0054→0055,IF NOT EXISTS 幂等,information_schema 验证列在);
  ②纯 web/ 换装 plan-web #70 标注帧挂打点+查看层,入口 index-UFQOFwix.js)经 deploy-staging.yml
  (migrations_applied=true)先后部署 `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口。

- 2026-08-01 — `sha-7f223b2`(=staging HEAD,纯 web/ 换装:plan-web 标注自动落打点 #69,
  入口见 curl)经 deploy-staging.yml(migrations_applied=true,无迁移)部署 `meetpr-backend-staging`;
  env 未动。curl 验证:GET / 回新入口(与本地 dist 逐字节一致)。

- 2026-08-01 — `sha-e4a99a5`(=staging HEAD,纯 web/ 换装:plan-web 标注图烙时间胶囊 #68,
  入口见 curl)经 deploy-staging.yml(migrations_applied=true,无迁移)部署 `meetpr-backend-staging`;
  env 未动。curl 验证:GET / 回新入口(与本地 dist 逐字节一致)。

- 2026-08-01 — `sha-d99fd62`(=staging HEAD,纯 web/ 换装:plan-web 标注发图 403 修复 #67——OSS 分片 PUT
  去 Content-Type(签名不含此头,fetch 自动补头致 SignatureDoesNotMatch;含 #66 逐帧可发现性),
  入口 index-9lTi2aPO.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口;无头分片管线已在 staging 全程证通。

- 2026-08-01 — `sha-f8d5071`(=staging HEAD,纯 web/ 换装:plan-web 组卡片窄列收缩修复 #65,
  入口 index-CrZLIEdX.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口(与本地 dist 逐字节一致)。

- 2026-08-01 — `sha-f2d1306`(=staging HEAD,纯 web/ 换装:plan-web 进度条逐帧微调+滚轮逐帧 #64,
  入口 index-CTnPytH0.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口(与本地 dist 逐字节一致)。

- 2026-08-01 — `sha-abc0d79`(=staging HEAD,纯 web/ 换装:plan-web 打磨批次 #63——视频双击全屏/
  组卡片浅色重做/tab 改名「反馈工作区」,入口 index-DqeQM4-y.js)经 deploy-staging.yml
  (migrations_applied=true,无迁移)部署 `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口。
- 2026-08-01 — 前一班(同日):纯 web/ 换装 plan-web #62 打点删除幂等修复,入口 index-CBer99oj.js,
  同流程部署并 curl 验证(台账补记)。

- 2026-08-01 — `sha-7628cbb`(=staging HEAD,纯 web/ 换装:plan-web 标注/打点右侧大按钮竖排 #61,
  入口 index-CC1d2EWu.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口(与本地 dist 逐字节一致)。

- 2026-08-01 — `sha-696af92`(=staging HEAD,纯 web/ 换装:plan-web 播放器专业化 #60——0.25×/逐帧步进/
  冻结帧标注发聊天+web 聊天发图管线,bundle 4f11908/入口 index-D2sZi7cW.js)经 deploy-staging.yml
  (migrations_applied=true,无迁移)部署 `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口
  index-D2sZi7cW.js(与本地 dist 逐字节一致)。

- 2026-08-01 — `sha-bdbb1b0`(=staging HEAD,纯 web/ 换装:plan-web 播放器全屏+进度条拖拽 #59,
  bundle e1bdffb/入口 index-DFNJlZ7J.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口 index-DFNJlZ7J.js(与本地 dist 逐字节一致)。

- 2026-08-01 — `sha-3ec80fe`(=staging HEAD,#159 纯 web/ 换装:plan-web 播放器底部三卡换行修复 #58,
  bundle 522fc88/入口 index-6mVfpqw9.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口 index-6mVfpqw9.js(与本地 dist 逐字节一致)。

- 2026-07-31 — `sha-d5d1260`(=staging HEAD,#157 纯 web/ 换装:plan-web 学员工作台 #57——消息+训练视频
  合并单一「学员」tab(⚖️07-31 拍板 B),含走查反馈的列表常驻右栏+播放器按需;bundle ec8fe83/
  入口 index-D0QTgMyj.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口 index-D0QTgMyj.js(与本地 dist 逐字节一致)。
  同日第四次部署。

- 2026-07-31 — `sha-e9f1d25`(=staging HEAD,#155 纯 web/ 换装:plan-web 打点砍单一档 #56,
  bundle 9e82020/入口 index-kRsJpqIH.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口 index-kRsJpqIH.js(与本地 dist 逐字节核对一致)。
  同日第三次部署(aff0c18 打点后端 → ce0b798 e1RM rail 换装 → 本次)。

- 2026-07-31 — `sha-ce0b798`(=staging HEAD,#152 overview 逐 family 滚动 e1RM(零查询无迁移) + #153 纯
  web/ 换装:plan-web 数字带换三大项 e1RM #55,bundle 6db8a32/入口 index-DAt6sO8B.js→index-CsAtFSgW.js)
  经 deploy-staging.yml(migrations_applied=true,无迁移)部署;curl 验证:GET / 回新入口、bundle 含
  「深蹲 e1RM」与「自报」、/plans/nope 仍 401 JSON。overview e1rm 字段 shape 由 769 测试锁定。
- 2026-07-31 — `sha-aff0c18`(=staging HEAD,#150 视频打点存储+教练 CRUD,迁移 0054;#116 重启复活,
  0051→0054 改号)经 deploy-staging.yml(migrations_applied=true)部署 `meetpr-backend-staging`;
  env 未动。**先应用 0054 再滚镜像**(psql 本地→xo 外网,Claude;schema head 0052→0054);
  首次 dispatch 与镜像构建赛跑已取消,等 build-push 完成后重触发。curl 验证:/health 200、
  `GET /videos/:id/markers` 404→401(AUTH_INVALID_TOKEN,路由已在)、/auth/login 正常。
  plan-web 打点 UI(重做波卡5,已在 web/)随本次部署自动点亮。

- 2026-07-31 — `sha-11e0088`(=staging HEAD,#148 纯 web/ 换装:plan-web 撰写上下文栏 #54 + 多行选择
  与批量复制 #52,bundle c6cb170/入口 index-C_RhbZi2.js→index-DAt6sO8B.js)经 deploy-staging.yml
  (migrations_applied=true,无迁移)部署;curl 验证:GET / 回新入口、bundle 内含「改为跟着选中日」
  与 selectedRowIds、旧 exercise-info-tokens 归零、/plans/nope 仍 401 JSON(SPA 未吞 API)。
- 2026-07-29(三) — `sha-e8adf25`(=staging HEAD,#143 纯 web/ 换装:plan-web 聊天视频弹窗样式回归修复
  #50,plan-web main 2ad19f2/入口 index-C_RhbZi2.js + index-iGzXtTky.css)经 deploy-staging.yml
  (`migrations_applied=true`,**无迁移**——与上次部署的 7a79a17 相比只差 `web/`)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 已回新入口(部署绿灯后首次探测即命中)、
  线上 CSS 里 `.video-modal{position:fixed;...z-index:180` 一条在、`/assets/index-C_RhbZi2.js` 200、
  /health 200。反回退比字符串:与线上正在跑的 `index-VbNWE0LL.js`+`index-DIm2g17H.js` 对比,
  995 条中文串**丢 0 增 0**(纯 CSS + 一个 `playsInline` 属性,JS 只差 15 字节),无静默回退。当日第五次部署。
  ⚠️ 同类回归第二起:卡5「训练视频页改内嵌播放器」(`55025cd`)删掉 `index.css` 整块 `.video-modal`
  规则,但聊天页 set-ref 播放仍在渲染 `VideoModal` 组件——类名成孤儿,教练点开视频得到一个
  按原始像素躺在聊天流里的裸 `<video>`。**CSS 孤儿类名是编译期与测试期的双盲区**:tsc 过、466 个
  jsdom 测试全绿(断言的是 DOM 结构不是样式),只有真人点开才看得见。
- 2026-07-29(三) — `sha-7a79a17`(=staging HEAD,#142 纯 web/ 换装:plan-web 撰写上下文面板回归修复
  #51,plan-web main 76ad8d7/入口 index-VbNWE0LL.js + index-CspPujRY.css)经 deploy-staging.yml
  (`migrations_applied=true`,**无迁移**——与上次部署的 c58b7d9 相比只差 `web/` 与本账本)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 已回新入口,线上产物里
  「学员画像 · ONBOARDING」「登记 1RM」「后端滚动值」「次数 PR」「显示撰写上下文」等串都在。当日第四次部署。
  ⚠️ **这次修的是一次静默回归**:plan-web `cb1a40f`(card 3 编辑器重做)删掉了 `<WritingContextPanel>`
  的挂载但留下文件——编译过、测试绿(该文件的单测只覆盖纯函数)、Rollup 直接把整个面板连同只有它在用的
  `RmStrip`/`SessionDetail` tree-shake 掉。教练从 `sha-09a5f52`(07-28 10:23 换装)起就没有学员画像/
  次数 PR/e1RM 条/最近训练记录,全程零报错。**换装反回退比对必须比字符串,不能只看 diff 体积**:
  本次比对显示线上包 1032 条中文串丢失 0、恰好找回 card 3 丢掉的 21 条。
- 2026-07-29(三) — `sha-c58b7d9`(#139 纯 web/ 换装:plan-web 训练日选中态修复 #49,
  plan-web main d3c1f28/入口 index-DSxyWe4K.js + index-CspPujRY.css)经 deploy-staging.yml
  (`migrations_applied=true`,**无迁移**——与上次部署的 de9c15a 相比只差 `web/`)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 已回新入口、线上 CSS 里
  `.day.sel{outline:2px solid var(--ink)` 与 `.day input:disabled` 两条规则都在。当日第三次部署。
  换装前对着线上正在跑的 `index-Bi1X1MtJ.js` 逐条比对,912 条中文特征串一条不少,无静默回退。
- 2026-07-29(三) — `sha-de9c15a`(#137 纯 web/ 换装:plan-web spec 029 组卡重设计 #48,
  入口 index-Bi1X1MtJ.js)经 deploy-staging.yml 部署,工作流 12:20 成功。
  ⚠️ **补记**:当时漏了这一行,由下一次换装(`sha-c58b7d9`)回填;账本因此一度落后于线上实际镜像。
- 2026-07-29(三) — `sha-267d61a`(=staging HEAD,#135 spec 029 §11 修订 R3a:`set_ref` v1 就地扩
  四字段(`source`/`set_total`/`reps_max`/`plan_set_id`)+ 计划组四表归属校验 + 机械首行 v2)经
  deploy-staging.yml(`migrations_applied=true`,**本波无迁移**——`messages.set_ref` 是 JSONB,形状
  变化不碰 DDL,0051 两条 CHECK 原样有效)部署 `meetpr-backend-staging`;env 未动。
  curl 验证:/health 200、未带 token 的 POST /conversations/:id/messages 回 401(路由在);
  工作流自带部署后 smoke(health + login route + web bundle)全过。
  ⚠️ 口径备忘:`plan_sets.set_number` 本来就是 **1-based**(0003 `CHECK >= 1`),与 `set_logs.set_index`
  的 0-based **相反**——backend 侧 planned 路径**不 +1**、logged 才 +1;iOS 侧因投影层已转 0-based,
  **两条都 +1**。照搬会把第 2 组发成第 1 组。
  ⚠️ `set_ref` 就地扩 v1 不升版本的前提是「该形状从未发过版」——**随 iOS 1.0(15) 切包即失效**,
  之后再改必须升版本 + 降级路径。
  配套:iOS #287+#288 已合 `release/1.0`(1.0(15) 候选)、plan-web #48 已合 main(**web 换装待做**)。

- 2026-07-28(一) — `sha-60ba916`(=staging HEAD,#125 spec 030 教练 RPE 校准+取消 e1RM 低 RPE 拒收:
  set_logs 加 coach_rpe 列 + PATCH /coach/set-logs/:id/coach-rpe + 统计/PR 检测 coalesce(coach_rpe,rpe) +
  set_logs/videos 响应 additive 补 rpe/coach_rpe)经 deploy-staging.yml(`migrations_applied=true`)部署;
  env 未动。**迁移 0052 已先行应用**(psql 本地→xo 外网,Claude;schema head 0051→0052;
  information_schema 验证 coach_rpe 列 + set_logs_coach_rpe_check 约束在)。镜像先进 ACR 再触发,时序正确。
  curl 验证:/health 200、PATCH coach-rpe 无 token 401(非 404,证新路由在线)、GET / 入口哈希
  index-Da2hn7KC.js 未回退。

- 2026-07-28 — `sha-217088d`(=staging HEAD,#124 纯 web/ 换装:plan-web 墨蓝亮色 UI 重做波合集 #43,
  bundle 203f944/入口 index-Da2hn7KC.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口 index-Da2hn7KC.js、/auth/login 空body 400 正常。
- 2026-07-28(一) — `sha-46777db`(=staging HEAD,#120 纯 web/ 换装:plan-web spec 029 C3 组卡渲染 +就地播视频+续签即隐私删除;bundle 7d035ea/入口 index-CXpYh1FE.js + index-D3L8bszw.css)经
  deploy-staging.yml(`migrations_applied=true`,无迁移)部署;env 未动。curl 验证:GET / 回新入口哈希、
  线上 bundle 含「训练分享」×2、/health 200。**本次先等镜像进 ACR 再触发,时序正确**。
- 2026-07-28(一) — `sha-e2f32b2`(=staging HEAD,#117 spec 029 C1 组卡片 backend 原子卡:
  messages 加 set_ref/video_id 两列 + 两条追加 CHECK + partial index + 写路径全套校验 +
  前教练九处隐私闭环)经 deploy-staging.yml(`migrations_applied=true`)部署 `meetpr-backend-staging`;
  env 未动。**迁移 0051 已由 David 经 DMS 应用**(schema head 0049→0051;先迁移后部署,顺序正确;
  DMS 验证:两列 information_schema 可见、messages_set_ref_text_only/messages_video_needs_set_ref/
  messages_video_id_fkey 三约束在)。curl 验证:/health 200、无 token /conversations 401、
  **学员真 token GET messages 200 且 wire 含 set_ref/video_url/video_expires_in 三字段**
  (对既有 image 消息正确全 null)。镜像先于部署已在 ACR(合并时构建),未重踩时序坑。
- 2026-07-27(日) — `sha-4fb71c9`(=staging HEAD,#111 纯 web/ 换装:plan-web 聊天滚动补审 loop 产出
  [plan-web#33];bundle 60216de/入口 index-3BNAfztL.js,CSS 未变仍 index-DLBqI-TP.css)经
  deploy-staging.yml(`migrations_applied=true`,**无迁移**)部署 `meetpr-backend-staging`;env 未动。
  **修掉的是 sha-5bf9792 带上线的一个真缺陷**:自动沉底会触发 `document` 捕获阶段的 scroll 监听,
  而那正是打已读的交互判定所依赖的——闲置教练停在会话底部时,每来一条消息就把自己的交互时间戳
  刷新一次,下一拍轮询即打已读,违反 spec 006 §8.2.25「已读不越权」。现改为程序化滚动 arm 一个
  绑定落点的一次性标记(不用时间窗:长任务会让事件迟到、窗口内真实滚动又被吞)。
  同批修:loadHistory 的高度改在响应返回后采样、轮询 nearBottom 改在合并那一刻现算。
  curl 验证:GET / 回新入口哈希、入口 js 200 且 `"/api"` 0 次 / client.ts marker 1 处 /
  含聊天与 #31 顺延渲染 / 可辨认一次性标记逻辑、/health 200。
  ⚠️ 本次**先等 `Build & push staging image` 完成再触发部署**(上一条 sha-5bf9792 就是没等而首触失败)。
- 2026-07-27(日) — `sha-5bf9792`(=staging HEAD,#108 纯 web/ 换装:plan-web 教练网页端 1:1 聊天
  spec 006 W1——会话列表/线程/输入区、5s 线程轮询 + 30s 收件箱轮询、已读游标、图片只读渲染,
  外加走查抓到的两处滚动修复(重入会话贴底 + 加载更早的锚点保持,原用裸 rAF 会读到过期 scrollHeight);
  bundle 40dc253/入口 index-BpjdY1hI.js + index-DLBqI-TP.css)经 deploy-staging.yml
  (`migrations_applied=true`,**无迁移**)部署 `meetpr-backend-staging`;env 未动。
  curl 验证:GET / 回新入口哈希(非看 workflow 绿灯)、入口 js 200 且含「发起对话」「已送达」
  与 `/conversations`、产物中 `"/api"` 出现 0 次、CSS 含沉底规则、/health 200。
  ⚠️ 首次触发部署失败:合并后立刻触发,`Build & push staging image` 尚未把 sha 推进 ACR,
  「Verify image exists in ACR」直接拒绝(**先校验后动手,线上未被动过**)。
  **合并后必须等镜像构建完成再触发 deploy-staging.yml。**
- 2026-07-24(五) — `sha-cf7029f`(=staging HEAD,#102 纯 web/ 换装:plan-web 学员整体顺延渲染 #31——
  网格按 `shifted_to_date` 显示日期+顺延 badge、TopBar 顺延提示、拖拽搬带顺延天先确认并清快照;
  bundle c4b3316/入口 index-C2dhtVsP.js)经 deploy-staging.yml(`migrations_applied=true`,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口、入口 js 200 且含顺延文案、/health 200、
  /auth/login 空 body 400(校验正常)。
- 2026-07-22(三) — `sha-7b65af4`(=staging HEAD,#92 教练↔学员 1:1 聊天 backend spec 024 W1:
  `/conversations` 五条 REST 路由 + 会话内单调 `seq` 排序/分页/已读游标 + canonical active 绑定
  校验 + `chat_image` 附件种类;零 `web/` 改动)经 deploy-staging.yml(`migrations_applied=true`)
  部署 `meetpr-backend-staging`;env 未动。**先应用 0045 迁移再滚镜像**(DMS,David,11 条语句成功)。
  触发前已确认 ACR 镜像 `sha-7b65af4` build-push 完成,避开 2026-07-18 那次「镜像未出竞态」。
  验证:deploy smoke 全绿 + curl 四条聊天路由 401 / 对照路由 404 / `/auth/login` 400 / `/health` 200。(=staging HEAD,纯 web/ 换装:教练端网页**改密码**上线——顶栏
  「退出」旁加「改密码」;会话收尾按 review-loop 定案:未保存守卫**前置**到发 PUT 之前(还能存时
  让教练退出/保存)、204 后**立即**拆会话(清 token+draft mirror、卸编辑器,不等确认)、成功提示由
  登录页一次性 sessionStorage notice 承载(peek/clear 拆分扛 StrictMode 双跑)、中途 401 走同一
  会话失效出口。弹窗 portal 到 body 以逃出顶栏 stacking context。新入口 index-BzlfDfdK.js,
  源自 plan-web main db43488(PR #28,同车带上 f5978c9 技术风格枚举中文化),零后端代码/零迁移)
  经 deploy-staging.yml(migrations_applied=true, image_sha=全 40 位)部署 `meetpr-backend-staging`;
  env 未动。⚠️gotcha:`-f image_sha` **必须全 40 位 sha**,传短 sha 直接红("image_sha must be a
  full 40-char commit sha")。验证:CI bundle base 闸绿 + deploy smoke 绿 + curl 四验(GET / 回新
  入口、线上 bundle `const e=""` 且零 `/api` 残留、登录红线教练/学员双端 200、错误密码 401、
  PUT /me/password 回 401 鉴权)+ 浏览器在**线上站点**跑完整改密链路(改密→踢回登录页→提示条
  显示→token 清空;服务端复核新密码 200/旧密码 401)。
- 2026-07-20(二) — `sha-468ec61`(=staging HEAD,纯 web/ 换装:plan-web「组」数量格 delete 修复——
  最后一位数字现可退格删空(编辑中显空、失焦提交为 0 组),不再弹回旧值;需全选覆盖才能改的坑消除。
  新入口 index-DdUYwqtJ.js,源自 plan-web main f36c7a5,零后端代码/零迁移)经 deploy-staging.yml
  (migrations_applied=true)部署 `meetpr-backend-staging`;env 未动。deploy smoke 闸全绿 + curl 验证:
  GET / 已 serve 新入口 index-DdUYwqtJ.js、bundle 内同源 base marker 在。
- 2026-07-20(二) — `sha-fd674dc`(=staging HEAD,纯 workflow/docs:build 期 web bundle base 闸
  与 deploy 后 smoke 闸,零运行时代码/零迁移)部署 `meetpr-backend-staging`;env 未动。本次部署
  兼作 smoke 闸首航:health OK / login 回 AUTH_INVALID_CREDENTIALS / 线上 bundle 同源 marker 全过
  ——此后每次 deploy 自动跑这三验,挂了 workflow 直接红。
- 2026-07-20 — `sha-c7deaf8`(=staging HEAD,P0:plan-web web/ 重打——297e775/4686586 两版 bundle
  构建时漏 `VITE_API_BASE=''`,base 烤成 dev 专用 `/api`,线上同源站点全部 API 404,登录表现为
  not_found;新入口 index-fkz63PIQ 源自 plan-web main 842fcda,零后端代码/零迁移)经一键部署
  workflow 部署 `meetpr-backend-staging`;env 未动。curl 验证:GET / 已 serve 新入口、bundle 内
  `const e=""`、`POST /auth/login` 回 AUTH_INVALID_CREDENTIALS(路由通,不再 404)。
- 2026-07-19 — `sha-4686586`(=staging HEAD,spec 023 动作使用频次 #90 + plan-web #26 picker
  键盘化/频次排序/admin 动作库 tab 的 web/ 换装,bundle 入口 index-CLVL278Y,零迁移)经一键部署
  workflow 部署 `meetpr-backend-staging`;env 未动。curl 验证:新端点 /exercises/usage-stats 与
  /admin/exercise-usage 均 401(路由在线、鉴权拦截,404 即未上);站点已 serve 新 bundle。
  含同车合入的 #91(events 平台枚举加 android,纯校验放宽)。
- 2026-07-19(凌晨) — `sha-297e775`(=staging HEAD,plan-web #25 admin 工作台 web/ 换装,bundle
  index-DPKOSAff/入口 index-g1Q3cMef,零迁移零后端代码)经一键部署 workflow 部署
  `meetpr-backend-staging`;env 未动。curl 验证:/health 200、新 bundle 200。admin 全流程已在部署前
  以 dev 预览对同一 staging 后端逐屏走查(admin 登录/四 tab/用户与计划详情/无 DANGER 区/真动作名)。
  admin 账号已由 David 手跑 create-admin 创建(`ADMIN_CREATED`,2026-07-18)。
- 2026-07-18(夜) — `sha-c6d2805`(=staging HEAD,#89 admin 只读波 spec 022)经一键部署 workflow 部署
  `meetpr-backend-staging`;env 未动;**0044 已先应用**(DMS,David,执行成功)。curl 验证:/health 200、
  `/admin/{overview,users,bindings,plans}` 匿名 401 `AUTH_INVALID_TOKEN`(403/200 分支由 602 项测试
  覆盖,admin 造号后浏览器走查复验)。配套 plan-web PR #25 待走查后合并。
- 2026-07-17(夜) — `sha-cea74fa`(=staging HEAD,#78 plan-web 训练日分节 web/ 换装,零迁移零后端代码)
  经一键部署 workflow 部署 `meetpr-backend-staging`(`gh workflow run deploy-staging.yml -f migrations_applied=true`,
  Claude 触发)。curl 验证:`GET /`→SPA 入口已换 `index-BNfGRD33.js` 且 bundle 含「主项及变式」文案、
  assets 200、`POST /auth/login` 空体 400(服务健康)。前两次 dispatch 失败=迁移确认闸未带参 + 镜像未出好,
  非服务事故;教训已记 workflow 用法(先等 build-push 出 sha 镜像、必带 `-f migrations_applied=true`)。
- 2026-07-17(晚) — `sha-01eb47a`(=staging HEAD,#59 多设备会话 + 账本 docs)经一键部署 workflow
  部署 `meetpr-backend-staging`(`gh workflow run deploy-staging.yml`,Claude 触发);
  **先应用 0039/0041/0042 再滚镜像**;env 未动(FORCE_HTTPS 不开 / AUTH_ALLOW_LEGACY_TOKENS 不关)。
  curl 验证五绿:/health 200、register 201、refresh(snake_case)200、**二次 login 后原设备 refresh 仍 200**
  (多设备不互踢实锤,旧模型此处必 401)、同 token 宽限窗重放 200(丢包重试幂等)。
  探针号 `+8613900008876` 已即时 DELETE(FK 级联清 sessions,孤儿会话 0)。

- 2026-07-13 — `sha-caf7796`(=staging HEAD,#70 gym-day 宽限窗 spec 017:coached 缺省 `logged_date`
  改 04:00 Asia/Shanghai 截断)部署 `meetpr-backend-staging`(David 手动控制台,#71 一键部署 workflow
  尚未启用);**零迁移、env 未动**。curl 验证:`/health` 200、`POST /sets/log` 无鉴权 401 信封正确、
  `/events/config` 200 不受影响。⚠️ 截断行为差异仅在凌晨 0-4 点窗口可外部观测,当晚 22:4x 冒烟
  只能证「服务健康+新镜像在跑」;正确性证据=CI 内 7 条边界测试(纯函数 5 + 冻结时钟路由级 2)。
- 2026-07-13 — `sha-2cacea6`(=staging HEAD,#38 埋点 spec 008:`/events` + `/events/feedback` +
  `/events/config` + events/analytics_feedback 表 + createOptionalAuth)部署 `meetpr-backend-staging`;
  env **未动**(analytics 4 个全走默认:`ANALYTICS_ENABLED=true` / `SAMPLE_RATE=1` / limiter 60s·600;
  `FORCE_HTTPS` 不开 / `AUTH_ALLOW_LEGACY_TOKENS` 不关);**先应用 0029/0030 迁移再滚镜像**。
  curl 验证:`/events/config` 200、`POST /events`(anon app_open)204、partial-accept 204、`/health` 200。
  ⚠️ probe 写入 1 条测试事件(anon_id `aacc0000-…-000000000001`),David 可 `DELETE FROM events WHERE anon_id='aacc0000-0000-4000-8000-000000000001';` 清掉免污染首批真实数据。
- 2026-07-18 — `sha-0c0421e`(#87 纯 web/ 换装:总重显示统一 kg 不用吨,bundle b568b40/入口
  index-BN1pHRvm.js)经 deploy-staging.yml 部署;curl 验证入口已换。当日第七次部署。
- 2026-07-18 — `sha-6ed383e`(#86 纯 web/ 换装:朴素容量汇总,bundle 3d5e805/入口 index-BCjeNeGw.js——
  周头汇总挪至标题后(主项/辅项/总重)+日分节组数吨位+JTS 参考层删除+David 直驱分节加动作 fe47c5f)
  经 deploy-staging.yml 部署;curl 验证入口已换。当日第六次部署(xty 汇总反馈闭环)。
- 2026-07-18 — `sha-a3fea63`(=staging HEAD,#85 纯 web/ 换装:批量保存客户端,bundle 3b08bc7/入口
  index-D5RVOwPq.js——整份计划保存几百请求→1-2 个批量事务)经 deploy-staging.yml 部署;curl 验证:
  GET / 回新入口、/auth/login 200。当日第五次部署(autosave 整体翻新收官)。
- 2026-07-18 — `sha-27e1092`(#84 纯 web/ 换装:本地草稿镜像安全网+日列头拖拽握把,bundle b244b32/
  入口 index-B9Oesurs.js)经 deploy-staging.yml 部署;curl 验证入口已换。当日第四次部署。
- 2026-07-18 — `sha-85d10ff`(=staging HEAD,#82 批量端点 POST /plans/:id/days/batch + #83 web 换装:
  编辑器 MEV-MRV 软提示/学员看板 JTS 容量卡/published 拖拽放开,bundle edfe20f/入口 index-C5keIKqU.js)
  经 deploy-staging.yml 部署(无迁移;首次触发因镜像未出竞态失败,等 build-push 完成后重触发成功);
  curl 验证:GET / 回新入口、/auth/login 200。当日第三次部署。
- 2026-07-18 — `sha-157a316`(=staging HEAD,#81 纯 web/ 换装:plan-web 整列拖拽搬日 #15+周容量汇总 #16,
  bundle 20c28b2/入口 index-CKYW81yE.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 回新入口、/auth/login 200。同日第二次 web 换装(首次 sha-a5bbdb9)。
- 2026-07-18 — `sha-a5bbdb9`(=staging HEAD,#80 纯 web/ 换装:plan-web autosave 切视图丢内容修复,
  bundle cbf7203/入口 index-DUUesC1M.js)经 deploy-staging.yml(migrations_applied=true,无迁移)部署
  `meetpr-backend-staging`;env 未动。curl 验证:GET / 已回新入口 index-DUUesC1M.js、/auth/login 200。
- 2026-07-12 — `sha-e87ffac`(=staging HEAD,#57 顺延 V2 + #58 plan-web input-guard)部署
  `meetpr-backend-staging`;env 未动(FORCE_HTTPS 不开 / AUTH_ALLOW_LEGACY_TOKENS 不关);
  **先应用 0038 迁移再滚镜像**。curl 验证:/health 200、`POST/DELETE /plans/:id/shift` 404→401/403
  (带号探测返 NOT_PLAN_STUDENT,证事务写新列成功)、旧 V1 天级端点 404(已替代)、既有端点
  (/students/:id/plans、/exercises、/me/password、/auth/refresh)全绿。配套 iOS 1.0(9) 同日发布。
- 2026-07-11 — `sha-4100a00`(=staging HEAD,spec016)部署 `meetpr-backend-staging`;env 未动;
  curl 验证:/health ok、顺延/回顾端点 404→401、/sets/log 正常(此前镜像冻结于 ~2026-06-24)
- 2026-08-12 — **0063 已应用**(David 本机 psql,外网 xo 域名;应用前 backup-db.ts 全库备份成功——首跑用内网域名超时,教训:本地必须用 `pgm-...rqxo` 外网地址,secrets-pointer 已改)。随后 `sha-e14e09f`(=staging HEAD,#233 spec v2.2 + #234 pct_anchor 实装)部署 `meetpr-backend-staging`,env 未动;deploy run 31625056204 绿。curl 验证:/health 200、/auth/login 400(格式校验活)。读路径 selectAll 缺列免疫、写路径 INSERT 点名 `pct_anchor`——首次真教练保存计划作为最终写入实证,排在 plan-web 锚点选择器 web-swap 走查一并做。
- 2026-08-12 — `sha-b9f19c4`(=staging HEAD,#236 web 换装 plan-web main@33e8bc1 % 锚点选择器 + #237 CI 修复)部署 `meetpr-backend-staging`,env 未动,无新迁移(0063 已在账)。curl 实证:/health 200、入口已换 `assets/index-DN9GjFet.js`(200)。插曲:runner buildx 滚动后默认附 provenance 清单,个人版 ACR 拒收(`unknown manifest class ...oci.empty.v1+json`),连败两次构建;#237 加 `provenance:false + sbom:false` 根治。
- 2026-08-13 — `sha-eef6f12`(=staging HEAD,#239 纯 web/ 换装:plan-web main@c686f6a 强度模式「%1RM」改名「%」)经 deploy-staging.yml(migrations_applied=true,无新迁移)部署 `meetpr-backend-staging`,env 未动;deploy run 31681623727 绿。curl 实证:入口已换 `assets/index-B6BpsUPu.js`(200),线上 bundle 内 `mode:"pct",label:"%"`、`%1RM` 零命中。改名理由:% 的参照已是二级锚点(1RM/e1RM/当日顶组),模式名再写死 1RM 会误导。
- 2026-08-14 — **0064 已应用**(David 经 DMS SQLConsole 于 meetpr-rds-v01-staging 整段执行;
  information_schema 双查验证:users.phone/email/email_verified_at 全 nullable、
  user_identities+auth_challenges 两表在)。随后 `sha-634cf9d`(=staging HEAD,#241 海外三通道
  登录 W1 + #242 spec039 + 收货返修 197b213)部署 `meetpr-backend-staging`,env 未动
  (SELF_SIGNUP_ROLES/APPLE_CLIENT_ID/GOOGLE_CLIENT_ID 均未配,新通道 fail-shut);
  deploy run 31796512106 绿(首触发 31796175794 因镜像未进 ACR 失败——老教训:合并后等
  build-push 完再 deploy)。curl 实证:/health 200、/auth/challenge 200 出 nonce(新镜像活)、
  /auth/apple 503 AUTH_PROVIDER_NOT_CONFIGURED、/auth/email/register 403
  AUTH_REGISTRATION_DISABLED(双闸 fail-shut)、/auth/login 400(CN 路径活)。
- 2026-08-15 — `sha-e7def91`(=staging HEAD,#245 spec041 OSS 传输加速签名)经 deploy-staging.yml
  (migrations_applied=true,无新迁移,0064 仍是 head)部署 `meetpr-backend-staging`,env 未动
  (`OSS_ACCELERATE_ENDPOINT` 未配,加速签名整体关闭=行为与合并前逐字节一致);
  deploy run 31899747066 绿。curl 实证:/health 200、/uploads/initiate 401(服务活、鉴权面正常)。
  桶侧传输加速开关经无凭证探测确认已开(07-17 遗留,加速域返回与默认域一致的桶 ACL 错)。
  待办:David 在 SAE 控制台补 `OSS_ACCELERATE_ENDPOINT=https://oss-accelerate.aliyuncs.com`
  (实例重启生效)后,造一个无手机号测试学员 initiate 上传,实证 part URL host=oss-accelerate。
- 2026-08-15 — **0066+0067 已应用**(David 经 DMS SQLConsole 于 meetpr-rds-v01-staging 整段执行;
  information_schema 双查验证:users.timezone 默认 'Asia/Shanghai'::text、digest_watermarks
  pkey+双 fkey 在,截图实证)。随后 `sha-308049d5`(=staging HEAD,#248 spec042 全用户时区化)
  经 deploy-staging.yml(migrations_applied=true)部署 `meetpr-backend-staging`,deploy run
  31911732799 绿。curl 实证:/health 200;INVALID_TIMEZONE 400(register 带非法时区,新校验面
  在线上活);新号 +8613923193145(self_train,tz=Europe/London)注册成功、PATCH /me/timezone
  非法 400/合法 204 双向往返过。次日待办:核对上海桶结算/digest 各恰好一次(扫桶重构后首夜);
  残办:该测试号未标 is_test 且密码未存,下次 delete-test-accounts 或 DMS 顺手删。
- 2026-08-15 — **0065 已应用**(David 经 DMS SQLConsole 于 meetpr-rds-v01-staging 整段执行;
  information_schema 双查验证:password_reset_codes pkey+user_id fkey 在、user_identities.
  apple_refresh_token 列在,截图实证)。注意 0065 晚于 0066/0067 应用(取号序≠应用序,
  两波互不依赖)。随后 `sha-b6ab4bb`(=staging HEAD,#244 W2 发信通道,含与 042 的冲突解决
  merge)经 deploy-staging.yml(migrations_applied=true)部署 `meetpr-backend-staging`,
  deploy run 31913115751 绿。curl 实证:/health 200;/auth/email/forgot 不存在邮箱 204 且
  0.6s 快速返回(fire-and-forget 防时序 oracle 在线上活);/auth/email/reset 错码 401
  AUTH_INVALID_RESET_CODE;国内 /auth/login 401 回归无恙;/auth/apple 通道活。
  Resend/SIWA env 五件 08-14 已预配,本次部署起生效。
- 2026-08-23 — **0068 已应用**(David 经 DMS SQLConsole 于 meetpr-rds-v01-staging `public@meetpr` 整段执行,4/4 绿;首跑误选 `information_schema` schema 报 permission denied,事务整体回滚无残留,切库重跑即可——gotcha:DMS 顶栏库选择器要选 `public@…:meetpr` 那行)。随后 `sha-bd0bd48`(=staging HEAD,#264 spec044 pending-revision + #265 web 换装 plan-web main@0db687b)经 deploy-staging.yml(migrations_applied=true)部署 `meetpr-backend-staging`,env 未动;deploy run 32646408871 绿。curl 实证:/health 200;入口已换 `assets/index-CxdiHy6N.js`;coach token `GET /plans/:id/pending-revision` 返 404 `PENDING_REVISION_NOT_FOUND`(路由+表在线),`GET /plans/:id` coach 分支带 `pending_revision_saved_at`。起因=08-22 倪嘉骏「计划没了」事故(已发布计划编辑未推送)。
- 2026-08-23 — `sha-2be7cf7`(=staging HEAD,#266 纯 web/ 换装 plan-web main@13019e0:#95 更新计划失败自动重试一次+弹窗报错,无新迁移)经 deploy-staging.yml(migrations_applied=true)部署 `meetpr-backend-staging`,env 未动;deploy run 32649908904 绿。curl 实证:入口已换 `assets/index-BzRQpk1G.js`,/health 200。插曲:前一 sha `5b5e0c8` 因台账 md 未过 prettier(昨夜直推 staging 的 docs commit 所在树没装依赖,husky 钩子静默跳过)导致 Lint 红、镜像未构建、部署失败两条线未变;`2be7cf7` 格式化后重跑全绿。gotcha:直推 docs 前在装了依赖的树里 `pnpm format:check`。
- 2026-08-23 — `sha-7ce7245`(=staging HEAD,#268 纯 web/ 换装 plan-web main@3366b46:#96 动作搜索支持拼音,无新迁移)经 deploy-staging.yml(migrations_applied=true)部署 `meetpr-backend-staging`,env 未动;deploy run 32652427579 绿。curl 实证:入口已换 `assets/index-rn-QhpHI.js`,/health 200。
- 2026-08-27 — `sha-6332b0d`(=staging HEAD,#269 纯 web/ 换装 plan-web main@d335dfa:#97
  更新计划交付失败显式告警 + 安全自动刷新旧客户端,无新迁移)经 deploy-staging.yml
  (`image_sha=6332b0d11098799a25b359340fdb719fd7d16a25`,migrations_applied=true)部署
  `meetpr-backend-staging`,env 未动;deploy run 33068029005 绿(镜像 build run 33067562286)。
  独立 curl 实证:/health 200、登录路由回 `AUTH_INVALID_CREDENTIALS`;连续 6 次 GET / 均回
  build id `1787829633716` 与入口 `assets/index-CIqZRySE.js`,资源 200、同源 API 标记及
  「更新计划没有完整成功」告警文案均在线。
- **2026-11-16（plan-web 110 计划接续适配）** — David 授权合并部署；[#423](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/423) 换装 plan-web #181 `1088cce`。镜像 `sha-a1e269f37605be5071d081deb0e419e1441e8989` 经 [build 43897740304](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43897740304) 与 [deploy 43898292443](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/43898292443) 上线国内 staging；无迁移、env 未动；线上入口 `assets/index-DAYvx1ov.js` 哈希与构建一致，`/health` 200。详见 `docs/journal/2026-11-16-web110-deployment.md`。
- **2026-11-17（spec 068 学员热身组）** — David 放行合并 [#427](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/427)。**0088 已应用**（David 经 DMS SQLConsole 于 meetpr-rds-v01-staging 整段执行 5/5 绿；顶栏停在 `information_schema` 但文件首句 `SET search_path TO public` 使 `ALTER TABLE set_logs` 落在 public）。随后镜像 `sha-05009bd22967e79b51958c5f8fab066211af2fa2`（build run 44072495524）经 deploy-staging.yml（migrations_applied=true）部署，deploy run 44073221991 绿；首次 deploy run 44072782079 因镜像尚未构建被 ACR 校验拦下，线上未变。env 未动。curl：`/health` 200，`POST /sets/log` 未登录 401。带学员账号的热身组写读核对随 spec 112 模拟器验收补。

- **2026-11-17（spec 069 / App 113 学员独立聊天视频）** — David 手动在国内 meetpr-rds-v01-staging / meetpr 执行 **0089-chat-video.sql**，DMS 7/7 成功；只读复查确认 public.attachments_kind_check 新增 chat_video、messages_video_text_only 已取代 messages_video_needs_set_ref，0086 的 exercise_ref/video_id 互斥保留，三项 validated=t。原始执行/约束名/表达式截图见 `docs/evidence/069-chat-video/dms-0089-*.png`。**备份状态：David承担手动备份；尚未提供成功记录，未独立核实，不能记为已验证备份。** David在收到补证请求后补充完整约束截图并明确“部署后端”。按该指令将已审镜像 `sha-5ac8da8386958ec4a997cb86df1dc65483cd2973`（#429，[build 44086090295](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/44086090295)）部署国内SAE；[deploy 44091508530](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/44091508530)于13:20:03 UTC成功，migrations_applied=true，env未动。独立验证health 200、无效登录401/AUTH_INVALID_CREDENTIALS、未登录上传401/AUTH_INVALID_TOKEN；线上HTML/JS/CSS与镜像源web产物逐字节一致，入口仍index-DAYvx1ov.js。机器证据：`docs/evidence/069-chat-video/deployment-verification.json`。Global未改；真实师生上传/跨端播放/持久化重拉仍待测试登录，不以部署冒烟替代。后端回退必须保留chat_video访问隔离和引用删除保护，见本卡ROLLOUT。

- **2026-11-20（spec 070 按已排好的课发布）** — David 放行合并 [#433](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/433)（后端）与 plan-web [#183](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/183)，经 [#434](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/434) 换装 web `1ed36ec`。**0090 已应用**（David 经 DMS SQLConsole 于 meetpr-rds-v01-staging 执行 `ALTER TABLE public.plan_days ADD COLUMN is_placeholder …`；顶栏停在 `information_schema`，语句写明 `public.` 故落在正确表；`information_schema.columns` 复查返回 1 行 boolean / default false，截图在会话中）。纯增列，存量行均为 false，无回填。镜像 `sha-375a3e938153368facf0415c55869ca88e58b008`（[build 44726338657](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/44726338657)）经 [deploy 44727016791](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/44727016791)（migrations_applied=true）于 11:23 UTC 上线国内 staging，env 未动。独立核对：连续 3 次 `GET /` 入口均为 `assets/index-Cek3YvXH.js`，线上 SHA-256 `6b5c9897…1baa` 与构建一致；`/health` 200；未登录发布 401 `AUTH_INVALID_TOKEN`；错误密码登录 401 `AUTH_INVALID_CREDENTIALS`。同日 David 用真实教练账号在线上走查确认发布可用（本地真 PG + Chrome 端到端另见（见 `docs/journal/2026-11-20-070-partial-plan-publication-A.md`）。回退：重部署上一镜像 `sha-5ac8da8…` 即可，0090 列保留不影响旧代码。Global 未改。

- **2026-11-26（071 / App 115 跨训练日续接）** 国内 staging 已应用 [#437](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/437) 的 0091。用仓库备份脚本生成全库压缩备份，3,083,502 字节，SHA-256 `eda1b8a9426e7d22c5e9bafdc296f66dd3db5562c0e4a15360b6ddbf9a8cb199`。已核对 gzip 完整性、训练完成表的建表及 COPY 段、dump 结束标记。通过本机既有 RDS 连接执行已审 SQL，08:36 UTC 从 `information_schema.columns` 回读 `public.plan_day_completions.actual_completion_date` 为 DATE、可空、无默认值。原说明要求 DMS；执行后已向 David 说明直连差异，David 明确接受此次记录并放行国内部署。
- 同日 09:12 UTC，国内 SAE 已运行镜像 `sha-c2d7e8c98871cdc3c1176dfee74bff2c281d3767`。[构建](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/45784516479)首次上传超时，重试同一 SHA 成功。[部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/45789692419)含 SAE 变更单、健康检查、登录路由及 web 入口冒烟。09:13 UTC 独立复测 health 200、完成接口无凭证 401，网页入口 `/assets/index-Cek3YvXH.js` 与仓内文件逐字节一致。日期保存、幂等及读回已在隔离测试验证；线上同一获准学员账号的双端读回待实测。Global 未发布。应用回退可重部署上一镜像并保留 0091 列和已保存日期。

- **2026-11-29（067 周期末日休息交接 P0）** 国内 staging 部署 [#440](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/440)，镜像 `sha-e9e72127a75f9e15a753288ab8b03b3cd85c6567`。[镜像构建](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/46275423729)与 [SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/46275720669)成功，健康检查、登录路由、网页入口冒烟通过。沿用 0091。发布场景浏览器验收使用本地隔离数据，见[本卡 JOURNAL](../docs/journal/2026-11-29-067-rest-day-handoff.md)。
- **2026-11-29（067 连续尾休接续 P0 返修）** 国内 staging 已部署 [#442](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/442) 的 `641b545041415d3248601831bbdfcf68c9b11cbf`。[构建](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/46278827285)与 [SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/46279191233)成功，健康、登录和网页入口检查通过。沿用 0091。按目标排期在隔离网页发布得 200；部署后针对线上原草稿只读检查，绑定有效、无评估阻断、无越周、已排动作均有组，28 个空位，1 份已发布计划，日期冲突 0。实际发送由教练执行。

- **2026-11-30（050 额外组与视频一起删除）** 国内 staging 已应用 [#444](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/444) 的 `0092-set-video-object-deletions.sql`。先用仓库备份脚本生成全库压缩备份（3,264,197 字节，SHA-256 `3bff4aed1243a41437f511462aef8f2cc00983f4140bb543b133b25dc18fcf5a`），核对 gzip 完整性、set_logs 和 attachments 的建表与 COPY 段及 dump 结束标记。经本机既有连接在国内 RDS 的 meetpr 库执行已审 SQL，回读确认 public.set_video_object_deletions 初始 0 行、两列、主键及到期时间索引均在。无存量回填。09:13 UTC [SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/46388267709)成功，镜像 `sha-db98b808c576ba10a4a296f4ff968dae4d87aa30`。HTTPS /health 200，登录路由、网页入口与旧 HTTP 健康检查通过。[本卡验收记录](../docs/journal/2026-11-30-050-extra-set-video-delete.md)

- **2026-12-04（073 官网联系表单 / 074 教练权益）** David 放行合并 [#453](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/453)、[#454](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/454) 并放行部署。先用仓库备份脚本生成全库压缩备份 `backups/meetpr-production-2026-12-04T052633.803Z.sql.gz`（3,447,833 字节，SHA-256 `a149b88aa2a08560432b8083fdab0c6ff36c48cc06d20311d6c733804493ac2d`），核对 gzip 完整性、users 建表与 COPY 段、dump 结束标记。经本机既有连接在国内 RDS 的 meetpr 库执行已审 SQL：**0094 已应用**（单事务，`public.contact_requests` 新表）、**0095 已应用**（`coach_entitlements`、`coach_entitlement_events` 两表与索引，给现有 77 位教练各插一行全空权益）。回读：三表在、77/77 行全空、事件 0 行；应用前后 users 表（id、phone、role）摘要一致。镜像 `sha-88392e5c5fa57107a720b0e1681507ff1e25b1f0`（[build 47273249194](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/47273249194)）经 [deploy 47273968715](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/47273968715)（migrations_applied=true）上线国内 SAE，env 未动（`COACH_BILLING_ENFORCED`、`CONTACT_NOTIFY_EMAIL` 均未配：拦截关、联系留言只存库）。独立核对：/health 200；`GET /coach/entitlement` 未登录 401；联系表单预检只给 `https://meetpr.cn` 跨域头、其它来源无；空表单 422；网页入口仍 `assets/index-sf_HaFXj.js`。上线自测提交一条 `site_contact`（称呼「部署自测」）并已标记 handled。回退：重部署上一镜像，两表保留不影响旧代码。Global 未改。

- **2026-12-04（阿里云真实短信上线，仅改 env）** David 在 SAE 控制台给国内 `meetpr-backend-staging` 新增 5 个环境变量：`SMS_PROVIDER=aliyun`、`ALIYUN_SMS_ACCESS_KEY_ID` / `ALIYUN_SMS_ACCESS_KEY_SECRET`（RAM 子账号 `meetpr-sms-sender`，仅挂自定义策略 `MeetPRSmsSendOnly` = `dysms:SendSms`；密钥只在 Bitwarden）、`ALIYUN_SMS_SIGN_NAME=竹越科技杭州`、`ALIYUN_SMS_TEMPLATE_CODE=SMS_512885154`（模板变量只有 `code`，正文写 5 分钟有效）。镜像不变（仍为 0094/0095 那次的 `sha-88392e5…`），无迁移，SAE 变更单成功，HTTPS 与旧 HTTP `/health` 均 200。`COACH_REVIEWS_ENABLED` 仍关，线上暂无接口调用 `sendOtp`。实发验证在实例 Webshell 直接调用 `dist/services/sms` 的 `sendOtp`：联通号码实际收到验证码；两个移动号码阿里云受理但回执失败 `ID:0310`（签名在移动的实名制报备未生效，三家运营商报备均为「已报备待验证」），待 David 提工单推进。注意：`sendOtp` 本身不限频，教练注册、短信登录和找回密码接入时，调用方要自带同号冷却、每日上限和 IP 限频。回退：把 `SMS_PROVIDER` 改回 `stub`（或删掉这 5 项）后重新部署。Global 未改，David 定海外版不配短信。

- **2026-12-05（075 自助注册 / 076 收费 / web 032 工作台第二版）** David 放行合并 [#458](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/458)、[#459](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/459)，并选择后端与工作台新界面一起部署。先用仓库备份脚本生成全库压缩备份 `backups/meetpr-production-2026-12-04T071058.012Z.sql.gz`（3,454,389 字节，SHA-256 `7103793d47588cf680addf6ada2014ba0b3dff05cf52463ffeab65ebecfc431e`），核对 gzip 完整性、users 与 coach_entitlements 的 COPY 段和 dump 结束标记。网页换装 [#462](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/462) 被镜像门禁拦下（漏带国内安装链接两个变量），按门禁给的命令重建后经 [#463](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/463) 换装 plan-web main@80d4fad。镜像 `sha-06de255e61ba4acd9c62f3a2945f21349e2d43ee`（build 47288400842）构建成功后，经本机既有连接在国内 RDS 的 meetpr 库执行：**0096 已应用**（自检通过；`users_phone_key` 换成 `users_phone_role_key`；10 份教练资料回填 `tour_completed_at`；`coach_trial_ledger`、`coach_signup_otps` 新表），**0097 已应用**（`vip_orders`、`vip_coupons`、`vip_coupon_redemptions` 与事件类型扩展）。应用前后 users（id、phone、role）摘要一致。随即 [deploy 47289206575](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/47289206575)（migrations_applied=true）上线国内 SAE，env 未动（`COACH_SELF_SIGNUP_ENABLED`、`COACH_BILLING_ENFORCED` 关，`PAYMENT_PROVIDER` 默认 stub）。独立核对：/health 200；登录带与不带 role 均为 401 `AUTH_INVALID_CREDENTIALS`；`/auth/coach/sms` 404（开关关）；`/coach/vip/quote` 未登录 401；旧申请接口仍在；网页入口 `assets/index-JPKiBonF.js` 与构建产物 SHA-256 一致、含国内安装链接。回退：重部署上一镜像 `sha-88392e5…`；0096 的新唯一索引比旧约束宽松，旧代码可继续运行。Global 未改。

- **2026-12-05（075/076 网页契约补丁、web 033 注册登录、web 034 收费界面）** 按 David 授权自行合并部署，无新迁移。[#465](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/465)（网页登录带 role coach 也匹配管理员、报价折扣率、档位价目表、权益返回原日期；试用与免费月不设宽限期）经 deploy 47292820010 上线；[#466](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/466)（`GET /coach/entitlement` 加 `billingEnforced`）与网页换装 [#467](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/467)（plan-web main@f920ee9，带国内安装链接）经 [deploy 47298540246](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/47298540246) 上线，镜像 `sha-579ed967ad10edca70da73f198848ed81cf9c370`。env 未动：`COACH_SELF_SIGNUP_ENABLED`、`COACH_BILLING_ENFORCED` 关，`PAYMENT_PROVIDER` stub。独立核对：/health 200；入口 `assets/index-C0T9XwRt.js` 与构建 SHA-256 一致；`/coach` 仍是内测申请页、`/coach/login` 仍是旧登录页；注册接口 404；权益接口未登录 401。网页在 `billingEnforced` 为假时不渲染任何收费界面。

- **2026-12-07（spec 121 / 078 训练日完成三种来源）** David 放行合并 [#482](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/482) 并放行部署与回填。先用仓库备份脚本生成全库压缩备份 `backups/meetpr-production-2026-12-07T082244.503Z-pre-0099.sql.gz`（3,600,672 字节，SHA-256 `28dfb4188bad00401cbe3110bf2d9019e8151486ed0189472d0326f3c155abb6`；脚本按 .env 的 NODE_ENV 命名为 development，已改名），核对 gzip 完整性及 users 249 / set_logs 12822 / plan_day_completions 888 行的 COPY 段。经本机既有连接在国内 RDS 的 meetpr 库执行 **0099 已应用**（单事务：`set_logs.filled_by` 可空 TEXT、取值 hold/silent；`plan_day_completions.source` 加 `silent`），回读确认列、两个检查约束在，filled_by 非空 0 行，users 仍 249。镜像 `sha-aaa859a0711881ff0560cd508349ea97ef0e6654`（build 47779756516）经 [deploy 47780602640](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/47780602640)（migrations_applied=true）上线国内 SAE，/health 200、完成接口未登录 401；随后网页换装 [#483](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/483)（plan-web main@fbb63e9，两条国内安装链接在）镜像 `sha-aba4abee449b3e04271653430adf7308d96b9949` 经 deploy 47782078579 上线，线上入口 `assets/index-DhUVc3mZ.js` 与构建 SHA-256 一致。只读 `db/oneoff/0099-day-completion-backfill/impact.sql`：18 名学员 90 天（66 天属 QA测试教练名下 7 个测试学员），David 过目后放行；`backfill.sql` 执行插入 90 行 `source='backfill'`（只补完成记录、不补组，completed_at=当天最后一组时间），备份表 `public.plan_day_completions_backup_121` 存回填前 888 行；复跑 impact 为 0。回退：重部署上一镜像 `sha-dc06f08…`；撤回回填 = 删除 source='backfill' 且不在备份表中的行。`DAY_COMPLETION_V2_ENABLED` 由 David 在 SAE 控制台打开（截至本条尚未打开）。Global 未改。
- **2026-12-07（spec 121 开关打开与生产验证）** David 在 SAE 控制台给国内 `meetpr-backend-staging` 新增 `DAY_COMPLETION_V2_ENABLED=true` 并重新部署（08:37 UTC 成功，镜像不变 `sha-aba4abe…`），HTTPS 与旧 HTTP `/health` 均 200。生产验证：审核学员号在 121 版 iOS 客户端勾满 12/07 训练日，库里写入 `source='auto'` 完成记录（8 组，09:11 UTC），奖励页自动关闭停在当天。测试数据随后清理：先导出 1 条完成记录与 8 组到本地 `scratch/2026-12-07-day-completion-design/acceptance/prod-appreview-cleanup-backup.json`，再按 David 指示在单事务内删除（限该训练日、该学员、09:00 UTC 之后写入），复查两表该日均为 0 行，前一训练日完成记录未动。
- **2026-12-07（web 040 转发视频到微信，纯 web/ 换装）** David 当日放行并在本机体验后说「上线」。[#486](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/486) 换装 plan-web main `e76bfe4`（meetpr-plan-web [#215](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/215) + [#218](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/218)：教练在网页视频播放器点「转发」，浏览器本地把角标合进视频后交给系统分享面板，不能分享时自动下载；首次转发提醒一次；macOS 上面板弹出时提示去开启「发送到微信」）。构建带 `VITE_API_BASE=''` 与两条国内安装链接（grep=2）。镜像 `sha-bf0d84acdb4666ef864feb5726bbd5449d1a6313`，[build run 47798694804](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/47798694804)、[部署 run 47799409144](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/47799409144)（`migrations_applied=true`）成功。无后端代码、无迁移、env 未动。curl 实证（带 `Accept: text/html`）：`https://app.meetpr.cn/coach`、`/coach/login` 与老入口各连续 3 次均回入口 `assets/index-BuVPVR18.js`；入口 SHA-256 `f6a2e2cc1267403a…` 与构建逐字节一致；本次起 `web/assets/` 多两个按需加载分块 `compose-CsFadegX.js`（`cc0de0d2a65f9170…`）、`index-kPdlWI-n.js`（mediabunny，`275efe05a1feddf0…`），线上均 200 且哈希一致；`/health` 200，未登录 `/plans` 401。功能由 Opus 在本机后端 + 真实 Chrome 验收、David 在本机亲手体验并在真机微信确认收片；**线上登录态的实点验证尚未做**。注意：老入口 `http://121.40.160.241:3000` 不是安全上下文，浏览器不提供本地合成能力，「转发」按钮在那里不出现，只有 `https://app.meetpr.cn` 有。Global 未随本次部署。
- **2026-12-08（web 040 Windows 转发改走下载，纯 web/ 换装）** David 当日说「可以那就做吧」。[#488](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/488) 换装 plan-web main `b24ad57`（meetpr-plan-web [#220](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/220) + [#221](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/221)：Windows 上点「转发」不再弹系统分享，成片直接下载，底部提示「已下载 · 从右上角的下载栏拖进微信」不自动消失；macOS 与其它平台不变。起因是 Windows Chrome / Edge 经系统分享交给微信电脑版必然「共享失败」且页面随后没有下文）。构建带 `VITE_API_BASE=''` 与两条国内安装链接（grep=2）。#488 自己的镜像构建被紧随其后的纯文档提交 #489 顶掉，实际部署镜像 `sha-fe7cc71328e8fadd8426ed002b6ce09e73aab79f`（= #488 + #489 文档，[build run 48014997707](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48014997707)），[部署 run 48015564981](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48015564981)（`migrations_applied=true`）成功。相对上次部署的 `bf0d84a`，`web/` 之外只有文档改动；无后端代码、无迁移、env 未动。curl 实证（带 `Accept: text/html`）：`https://app.meetpr.cn/coach` 连续 3 次、`/coach/login` 与老入口均回入口 `assets/index-DwzRCh1Z.js`；入口 SHA-256 `06528bfe00d1c5e2…` 与构建逐字节一致并含新提示文案；`compose-rLdQ5YXG.js`、`index-kPdlWI-n.js`、`index-v6KXOg01.css` 线上均 200 且哈希一致；`/health` 200，未登录 `/plans` 401。功能由 Opus 在本机后端 + 真实 Chrome 里把平台模拟成 Windows 验收（不调分享、下载、提示常驻、点一下收起）并复核模拟 macOS 仍走系统分享；**真实 Windows 上「从下载栏拖进微信、收到可直接播放的视频」尚未验，等 David 在 Windows 电脑上做**。Global 未随本次部署。
- **2026-12-08（web 040 「转发」旁的帮助入口，纯 web/ 换装）** David 当日看示意稿后说「定稿」。[#492](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/492) 换装 plan-web main `51915c0`（meetpr-plan-web [#225](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/225) + [#226](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/226)：视频播放器「转发」胶囊左边常驻一个直径 28 的圆形「?」，点它在新标签页打开帮助页，讲 Mac 与 Windows 上怎么把视频发到微信）。本次起 `web/` 多一个静态文件 `web/help/forward-wechat.html`（单文件、截图内嵌、1,141,209 字节、带 `noindex`），由 `express.static` 同源直出，免登录可访问。构建带 `VITE_API_BASE=''` 与两条国内安装链接（grep=2）。镜像 `sha-0c825986dbf4d08878ee33117be0365400b41f34`，[build run 48026883932](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48026883932)、[部署 run 48027735050](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48027735050)（`migrations_applied=true`）成功。相对上次部署的 `fe7cc71`，`web/` 之外只有本台账一行；无后端代码、无迁移、env 未动。curl 实证：`https://app.meetpr.cn/coach` 连续 3 次与 `/coach/login` 均回入口 `assets/index-ROnC70zV.js`，入口 SHA-256 `d9ceb8666fc6e3c5…` 与构建一致；`https://app.meetpr.cn/help/forward-wechat.html` 200 `text/html`，SHA-256 `f31deb8b3a16baed…` 与仓内文件一致，带 `Accept: text/html` 时同样返回帮助页而不是工作台；新分块 `compose-3tYHTsY5.js`、`index-DWjPuolu.css` 均 200；`/health` 200，未登录 `/plans` 401。「?」的尺寸位置由 Opus 在本机后端 + 真实 Chrome 量过（28×28、间距 8、与胶囊垂直对齐、问号居中、画线时一起隐藏、点开不影响播放器）；线上帮助页在浏览器里打开无报错、9 张图全部加载。**线上登录态下点「?」尚未实点。** 同日 David 已在真实 Windows 上确认「下载后从下载栏拖进微信」可用。Global 未随本次部署。
- **2026-12-08（spec 079 学员比赛成绩 / web 123 教练侧栏比赛成绩）** David 当日放行 [#491](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/491) 与 meetpr-plan-web [#224](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/224)。先用仓库备份脚本生成全库压缩备份 `backups/meetpr-production-2026-12-08T095854.802Z-pre-0100.sql.gz`（3,748,319 字节，SHA-256 `b16d7b8b6f71abbc7bd57693323c3f30cb6a7218e166f8b69c701e915a448385`；脚本按 .env 的 NODE_ENV 命名为 development，已改名），核对 gzip 完整性、75 段 COPY、dump 结束标记与 users 252 行。经本机既有连接在国内 RDS 的 meetpr 库执行 **0100 已应用**（单事务，纯新增：`meet_results`、`meet_result_attempts` 两张表与索引 `meet_results_student_date`），回读两表与索引都在、meet_results 0 行、users 仍 252。网页换装 [#494](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/494)（plan-web main@10bc8d9，`VITE_API_BASE=''` 与两条国内安装链接 grep=2）。镜像 `sha-4ed1de6ca4512a5ff8845abc2f82c6335755f5b4`（= #491 + #494，build run 48035186155），[部署 run 48036325920](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48036325920)（`migrations_applied=true`）成功。env 未动。curl 实证：`/health` 200；`/students/me/meet-results` 未登录 401；`https://app.meetpr.cn/coach`（带 `Accept: text/html`）连续 3 次回入口 `assets/index-BvjkKIMN.js`，SHA-256 `ca0410edbef9988d…` 与构建一致且含两条安装链接。**线上登录态未实点**（两端 App 尚未发版，学员录入入口随下一班 iOS / 安卓包上线）。回退：重部署上一镜像 `sha-0c82598…`；0100 为纯新增表，旧代码可继续运行。连接时服务器报 collation 版本不一致警告（2.17 vs 2.32），与本次无关。Global 未改。
- **2026-12-08（iPhone 邀请页不再先复制邀请码，纯 web/ 换装）** David 当日说「跑完并上线」。起因：所有 iPhone 学员装 TestFlight 后弹「无法兑换 TestFlight 邀请码 / 无效邀请码」——邀请页「复制邀请码并去安装」先把 MeetPR 绑定码写进剪贴板，TestFlight 打开时把它当成自己的兑换码。[#496](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/496) 换装 plan-web main `fb62172`（meetpr-plan-web [#229](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/229)：iPhone 第 2 步只打开 TestFlight 公开链接并注明不需要兑换码，新增第 3 步「复制邀请码」；安卓不变）。构建带 `VITE_API_BASE=''` 与两条国内安装链接（grep=2，`'/api'`=0）。镜像 `sha-40c9ac36d6d18a0b9bc1404d9caaef669935b184`，[部署 run 48048968045](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48048968045)：首跑调 SAE 接口时连接被重置（请求未送达），重跑失败作业后成功（`migrations_applied=true`）。无后端代码、无迁移、env 未动。curl 实证：`https://app.meetpr.cn/i/<码>`（带 `Accept: text/html`）连续 3 次与老入口均回入口 `assets/index-B7zwEm1-.js`，SHA-256 `08865e0443e521f6…` 与构建一致且含两条安装链接；`/health` 200，未登录 `/plans` 401。iPhone 17e 模拟器 Safari 打开线上邀请页，三步显示正确，点「复制邀请码」出现「邀请码已复制」。**真机上从 TestFlight 公开链接走完整安装未验。** 回退：重部署上一镜像 `sha-4ed1de6…`。Global 未改。
- **2026-12-08（教练网页单日编辑卡重做 spec 041，纯 web/ 换装）** David 当日放行「推进到部署」。[#498](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/498) 换装 plan-web main `15a7ac5`（meetpr-plan-web [#231](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/231)：单日编辑改为就地小卡，按周排卡宽 888、按天排跟随剩余宽度 766–888；每个动作用组表排强度与重量，两排各自可切「逐组」；锁定行统一值显示为合并格、「组 × 次」为一行文字；卡内统一聚焦环；动作选择浮层改为打字才弹）。存储字段不变。构建带 `VITE_API_BASE=''` 与两条国内安装链接（grep=2，`'/api'`=0）。镜像 `sha-c0ec28e4d4f96f22bfb30699ad6c75be9b008d05`，[部署 run 48077187393](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48077187393)（`migrations_applied=true`；自上次部署 40c9ac3 起只改 web/ 与本台账）。无后端代码、无迁移、env 未动。curl 实证：`https://app.meetpr.cn/coach` 连续 3 次与老入口均回入口 `assets/index-y_Hc1EQT.js`，SHA-256 `aacf622ec799a06d…` 与构建一致；`/health` 200，未登录 `/plans` 401。验收在本地克隆库按 SPEC 20 条逐条亲验（第 19 条英文/繁體按 David 口径不验）；**线上真实教练账号未登录走查。** 回退：重部署上一镜像 `sha-40c9ac3…`。Global 未改。
- **2026-12-09（视频反馈日期改按视频上传日 + 网页按视频所属组归日）** 起因：学员端教练反馈卡显示 12/5，实际 12/7 练；根因见 `docs/journal/2026-12-09-feedback-video-day.md`。David 当日选定「按视频上传日」并说「你部署吧」。[#500](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/500)：`POST /coach/feedback` 带视频时 `day_date` 由后端按视频上传时刻在学员时区的训练日计算；同 PR 换装 plan-web main `94ee22c`（meetpr-plan-web [#235](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/235)：编辑器的视频反馈按视频所属的组归到训练日）。构建带 `VITE_API_BASE=''` 与两条国内安装链接（各 1 处，`'/api'`=0）。镜像 `sha-e4ca944bfe4d8a9bafe967ab913a2f37eda68253`，[部署 run 48226685932](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48226685932)（`migrations_applied=true`；无迁移、env 未动）。curl 实证：`https://app.meetpr.cn/coach` 与 `/login` 回入口 `assets/index-BgpTUh5R.js`，SHA-256 前 16 位 `4fa42cdfc2545355` 与构建一致；`/health` 200，未登录 `/plans` 与 `POST /coach/feedback` 均 401。**存量回填（线上直改，非迁移）**：David 当日在 DMS 执行 `scripts/oneoff/2026-12-09-backfill-video-feedback-day-dms.sql`，预览 358 条视频反馈中 27 条会改，回填后复核 0；备份表 `feedback_day_date_fix_20261209_before`。回填早于本次部署，部署前这段时间新发的视频反馈可能仍是旧口径，需再跑一次脚本第 1 句预览、非 0 则重跑第 3、4 句（幂等，第 2 句建表不要重跑）。**未验：** 线上未用真实教练账号发一条视频反馈看新口径，未在学员端亲眼看那张卡。回退：重部署上一镜像 `sha-c0ec28e…`。Global 未改。
- **2026-12-12（阿里云短信开启「验证码兜底」，仅改阿里云控制台）** 签名「竹越科技杭州」联通、电信报备已成功，中国移动仍「已报备待验证」，移动号回执失败（`0310`、`GB:0010`）。按阿里云售后工单建议，David 在短信控制台「国内消息设置 → 验证码兜底解决方案配置」打开开关并同意「功能限制」「合规性要求」两项（页面写明当前为免费体验阶段）。代码、镜像、SAE 环境变量、签名、模板均未改动，无迁移。验证：同日用 `SendSms`（签名「竹越科技杭州」、模板 `SMS_512885154`）发往一个中国移动号码，接口 `Code=OK`，手机实收，显示为兜底签名【速通互联】，正文带「竹越科技杭州」与验证码。注意：兜底发出的短信在发送记录与账单中挂在兜底签名名下，按自有签名查不到；短信正文不带有效期，后端 5 分钟有效期照旧。回退：在同一页关闭开关。**待办**：三家运营商都显示报备成功后，由 David 手动关闭该开关（关闭前先用移动号确认自有签名能送达）。
- **2026-12-12（web 048 回复框可拖动 + 右侧栏可调宽）** David 定稿后要求「推进至上线」。纯网页改动、无后端代码、无迁移。meetpr-plan-web [#265](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/265) → main `54a2ff4`，换装 [#544](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/544) → `3eac8f4`（`VITE_API_BASE=''`、两条国内安装链接各 1 处，`'/api'`=0）。镜像 `sha-3eac8f4cf9382263ff1f531fcafd9d793e643605`（build run 48924697277），[部署 run 48925341167](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48925341167) 一次成功（`migrations_applied=true`，env 未动）。curl：`/health` 200；`/coach` 新老入口各连续 3 次回 `assets/index-CPI2rdhU.js`，SHA-256 前 16 位 `a5ae2ae189635d43` 与构建一致。验收在本机克隆库按 spec 048 §7 用真鼠标走（1920×1080 / 1440×900，见 plan-web `docs/journal/2026-12-12-048-A.md`）。**线上真实教练号未登录走查。** 回退：重部署上一镜像 `sha-52060b0…`。Global 未改。
- **2026-12-12（国内发信正式切到阿里云邮件推送）** 接 2026-12-11 #528 代码上线。发信域名改用 `notify.meetpr.cn`（`mail.meetpr.cn` 已有 CNAME→qiye.aliyun.com 作企业邮箱网页登录，CNAME 不能与 TXT/MX 并存；#528 journal 与上一条台账里写的 `mail.` 作废）。David 在邮件推送（华东1 杭州）建发信域名并在云解析加 DKIM `aliyun-cn-hangzhou._domainkey.notify`、SPF `notify`、DMARC `_dmarc.notify`、MX `notify`→`mx01.dm.aliyun.com`（10），四项验证通过；发信地址 `no-reply@notify.meetpr.cn`（触发邮件），SMTP 密码存 Bitwarden。先本机 SMTP 发测试信到 support@meetpr.cn，收件箱收到、附件完好；再由 David 在 SAE 设 `MAIL_PROVIDER=aliyun`、`EMAIL_FROM=no-reply@notify.meetpr.cn`、`ALIYUN_MAIL_SMTP_PASSWORD` 并部署（镜像不变 `sha-20b0d53…`）。部署后 `/health` 连续 200、未登录 `/plans` 401、`/coach` 200；David 在 App 用本人邮箱点「忘记密码」收到验证码邮件。国内后端邮件自此不再经 Resend 出境；`RESEND_API_KEY` 保留在 SAE 作回退。回退：SAE 改回 `MAIL_PROVIDER=resend` 与原 `EMAIL_FROM` 并部署。Global 未改。
- **2026-12-12（084 学员解绑校验确认的绑定关系）** David 放行 [#550](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/550)。国内 SAE 部署 `sha-893319c9e601ddb1cbf72415468d738a6e6882df`（[ACR 构建](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48955173334)、[部署 48955593010](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48955593010)，`migrations_applied=true`），变更单 `16f31458-a7dc-44ad-babf-b46e378b7b7a` 成功。无迁移、无环境变量调整。健康检查 200，未登录访问 `/plans` 返回 401，登录、旧 HTTP 入口及同源网页检查通过。部署前后线上 `index-CPI2rdhU.js` 与仓内 SHA-256 一致（前缀 `a5ae2ae18963`）。新版学员端提交确认时的绑定 ID，冲突返回 409，保留旧版空请求。未操作真实账号解绑。上一镜像 `2e320e0` 不校验绑定 ID，客户端发出后不得单独降级到该版本。Global 未部署。
- **2026-12-12（iOS 推送去掉用户文本，隐私政策 v2.2）** David 放行，聊天标题选固定「新消息」。[#548](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/548)：13 种 APNs 推送的标题和正文在三种语言下只用系统固定文案，不再含聊天原文、昵称、动作名，仅保留天数、PR 增量、日期、摘要计数；`custom`、`collapseId`、`threadId` 不变，已排队的 outbox 旧行照常投递。无迁移、无 env 改动。镜像 `sha-2e320e090b998f02b33601af308c3325f1214e12`（[构建 run 48938605018](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48938605018)），[部署 run 48939316574](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48939316574)（`migrations_applied=true`）。`/health` 200、未登录 `/plans` 401。真机推送文案尚未亲眼核。回退：重部署上一镜像 `sha-3eac8f4cf9382263ff1f531fcafd9d793e643605`。Global 未部署。
- **2026-12-11（国内发信通道代码上线，未切换）** David 拍板国内后端邮件改走阿里云邮件推送、Global 留 Resend（起因：意见反馈正文、截图、邮箱昵称用户 ID 经 Resend 出境）。[#528](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/528)：新增 `MAIL_PROVIDER=resend|aliyun`（默认 resend）与 `ALIYUN_MAIL_SMTP_PASSWORD`，阿里云走杭州 DirectMail SMTP `smtpdm.aliyun.com:465`，新依赖 nodemailer 10.6.6。镜像 `sha-20b0d53e2c539f1a50cf18123564122c5cce14eb`，[部署 run 48736393158](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48736393158)。无迁移，env 未动，线上仍发 Resend。curl：`/health` 200。**待办**：David 开通邮件推送、发信域 `mail.meetpr.cn` 验证、发信地址 `no-reply@mail.meetpr.cn` 设 SMTP 密码；之后 SAE 设 `MAIL_PROVIDER=aliyun`、`EMAIL_FROM=no-reply@mail.meetpr.cn`、`ALIYUN_MAIL_SMTP_PASSWORD`，切前用测试账号真发验证码与带图反馈各一封。步骤见 `docs/journal/2026-12-11-cn-aliyun-directmail.md`。回退：SAE 改回 `MAIL_PROVIDER=resend`。
- **2026-12-11 晚（后移入口移到周格右上角与右键菜单，纯 web/ 换装）** David 当日说「展开后的后移按钮删除，转移至缩小态的右上角以及右键打开的框内」。前端 [web #249](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/249)（main `dd04e45`），换装 [#524](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/524)。镜像 `sha-85d4f995a9a23c68214c807b15f6913e42987033`，[部署 run 48728310943](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48728310943)（`migrations_applied=true`，无后端代码与迁移变化）。两入口 `/coach` 入口 `index-DGLhYYJ0.js` 与产物一致，`/health` 200。线上真实教练号未走查。回退：重部署 `sha-9cc16f45532145f699194fef618a5da4571c894d`。
- **2026-12-11 晚（单日卡实际合成一排 + 去掉「显示实际」开关，纯 web/ 换装）** David 当日说「定稿上线」。前端 [web #248](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/248)（main `ad2c83c`），换装 [#522](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/522)。镜像 `sha-9cc16f45532145f699194fef618a5da4571c894d`（首次构建因阿里云镜像仓登录 token 未返回失败，重跑通过），[部署 run 48722692148](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48722692148)（`migrations_applied=true`，无后端代码与迁移变化）。两入口 `/coach` 入口 `index-DH1fgh1n.js` 与产物一致，`/health` 200。线上真实教练号未走查。回退：重部署 `sha-2d30e728324c8509b54398b330759ae2861aad23`。
- **2026-12-11 晚（072 热修：文字消息 503）** #450 上线后聊天文字、反馈文字、视频备注全部 503：内容过滤读 `coach_review_words`，该表只在未应用的 0084 里。David 批准后先在国内生产库手工执行 0101 同句 `CREATE TABLE IF NOT EXISTS coach_review_words`（空表，回读通过）；随后 David 放行 [#520](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/520)（0101 迁移、0084 同句改 IF NOT EXISTS、从未读到词表时放行并记 `content_filter_words_unavailable`）。镜像 `sha-2d30e728324c8509b54398b330759ae2861aad23`，[部署 run 48717846374](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48717846374)（`migrations_applied=true`）。`/health` 200、未登录 `/plans` 401；env 未动。线上真实发消息未亲验。回退：重部署 `sha-0b9ef02…`（词表已在，旧镜像也能正常发消息）。
- **2026-12-11 晚（spec 083 计划模板 / web 047 计划模板）** David 走查后说「放行上线」。迁移前只读确认 `plan_templates` 不存在，users 280、plans 167。用仓库备份脚本生成全库压缩备份 `backups/meetpr-production-2026-12-11T153241.985Z-pre-0103.sql.gz`（4,221,034 字节，SHA-256 `d72d61022c6efb87d96466c558e931090b34043d8056e8cf84e73f8835bc22fb`），核对 gzip 完整性、83 段 COPY、dump 结束标记，users 280 / plans 167 行。经本机既有连接在国内 RDS 的 meetpr 库执行 **0103 已应用**（单事务，纯新增：`plan_templates` 表、外键 coach_id ON DELETE CASCADE、名称与周数检查约束、索引 `plan_templates_coach_updated_at`），回读表 0 行、7 列与约束索引都在，users 仍 280、plans 仍 167。无存量回填。合并 [#539](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/539) → `a7f040e`（`GET/POST /coach/plan-templates`、`GET/PUT/DELETE /coach/plan-templates/:id`，每位教练上限 200）；网页 meetpr-plan-web [#262](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/262) → main `95dfda3`，换装 [#542](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/542) → `52060b0`（`VITE_API_BASE=''`、两条国内安装链接都在，`'/api'`=0）。镜像 `sha-52060b0ba6daf0a4b8d7d05c5533fa1d55617851`（build run 48815631885），[部署 run 48816475448](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48816475448)（`migrations_applied=true`，env 未动）。curl：`/health` 200；未登录 `GET /coach/plan-templates` 401；`/coach`（Accept text/html）连续 3 次与老入口均回 `assets/index-B4fHFFDl.js`，SHA-256 前 16 位 `a53976e2f92cc95f` 与构建一致。验收在本机克隆库（见 plan-web `docs/journal/2026-12-11-047-A.md`）。**线上真实教练号未登录走查。** 回退：重部署上一镜像 `sha-31ca147…`；0103 为纯新增，旧代码可继续运行。Global 未改。
- **2026-12-11 晚（spec 082 周期组 + 总览比赛成绩 / web 046 总览第二版与周期组）** David 定稿并放行「备份、迁移、部署」。迁移前只读确认 `plan_groups` 不存在、`plans.group_id` 不存在，users 280、plans 167。用仓库备份脚本生成全库压缩备份 `backups/meetpr-production-2026-12-11T105117.265Z-pre-0102.sql.gz`（4,199,171 字节，SHA-256 `3c2d704e8140f24c0166f3b8979c3dd9b6c33254c9b2f506209b6875adea562c`），核对 gzip 完整性、82 段 COPY、dump 结束标记，users 280 / plans 167 行。经本机既有连接在国内 RDS 的 meetpr 库执行 **0102 已应用**（单事务，纯新增：`plan_groups` 表、`plans.group_id` 可空 uuid 外键 ON DELETE SET NULL、部分索引 `plans_group_id`），回读表 0 行、列与索引与外键都在，group_id 非空 0 行，plans 仍 167、users 仍 280。无存量回填（老计划返回 `group: null`）。合并 [#535](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/535) → `4a61a54`（`POST /plan-groups`、教练侧与 admin 计划详情加 `group`、`overview-alerts` 加 `meet_prompts`；其镜像构建在 Login to ACR 失败，被下一次合并覆盖）；网页 meetpr-plan-web [#256](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/256)、[#257](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/257) → main `19a2f84`，换装 [#536](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/536) → `7bcecd8`（`VITE_API_BASE=''`、两条国内安装链接各 1 处，`'/api'`=0）。镜像 `sha-7bcecd8c2bf41b0e9cb3bc98b068528786f53614`（build run 48768578096），[部署 run 48772041475](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48772041475) 第一次 Login to ACR 失败，约 2 分钟后重跑成功（`migrations_applied=true`，env 未动）。curl：`/health` 200；未登录 `POST /plan-groups`、`GET /coach/overview-alerts` 均 401；`/coach` 连续 3 次与老入口均回 `assets/index-vcjSps73.js`，SHA-256 前 16 位 `8e154ca847dce33d` 与构建一致。验收在本机克隆库：建 3 个周期的组、菜单与顶栏「储备期 1/3」、每份草稿 16 个训练日、总览比赛成绩「更新 1RM」后行消失。**线上真实教练号未登录走查。** 回退：重部署上一镜像 `sha-aa9e20f…`；0102 为纯新增，旧代码可继续运行。Global 未改。
- **2026-12-11（044 比赛人数圆标）** 换装 [#532](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/532)（plan-web main `1507d4f` = #253：同日多人比赛标记改红底白字人数圆标），无后端代码、无迁移；安装链接 grep=2、`'/api'`=0。镜像 `sha-aa9e20f3e9e130c9f701be41cc17e7b124bc6d1c`，[部署 run 48742990869](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48742990869) 一次成功。`/health` 200；`/coach` 连续 3 次回 `assets/index-CpuhtAmQ.js`，SHA-256 前 16 位 `e57fb1edb3ca73e5` 与构建一致。回退：重部署 `sha-0acbc2f…`。
- **2026-12-11（plan-web spec 044 总览卡片墙 / 后端 spec 081 学员月度统计）** David 放行 [#527](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/527)（`GET /coach/roster-stats`，只读、无迁移）与 meetpr-plan-web [#252](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/252)；换装 [#530](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/530)（plan-web main `edce422`，`VITE_API_BASE=''`、两条国内安装链接 grep=2、`'/api'`=0）。镜像 `sha-0acbc2fb597f96140f74fec83aeeba3ea380aa71`（build run 48738238402），[部署 run 48739326910](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48739326910) 前两次在「Login to ACR」失败（超时、授权服务未返回 token；构建时同一凭证登录成功），等约 2 分钟第 3 次成功（`migrations_applied=true`，env 未动）。curl：`/health` 200；`/coach/roster-stats` 未登录 401；`/coach` 连续 3 次回入口 `assets/index-CZjNh6AL.js`，SHA-256 前 16 位 `d289c777bfef3589` 与构建一致。验收在本机克隆库按 spec 044 §11 走（1780×1000）。**线上真实教练号未登录走查。** 回退：重部署上一镜像（#528 那次）。Global 未改。
- **2026-12-11（043 名单 v7.1 + 043-E first_unread_at）** David 选 A。[#517](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/517) 会话加 `first_unread_at`（与 unread_count 同一聚合，无迁移）；[#518](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/518) 换装 plan-web main `5988177`（#245：有红点的学员置顶、最早未读在上）。镜像 `sha-0b9ef0271e31dab3b9e9595a9c1e17763e06710d`（含已应用的 0093/0098 代码），[部署 run 48714736143](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48714736143)。新老入口均回 `assets/index-DW8vw5wy.js`，SHA-256 前 16 位 `de696ac4d7c97180` 与构建一致；`/health` 200。本地克隆库浏览器验收。回退：重部署上一镜像。
- **2026-12-11（spec 072 举报/解绑/账号停用 + spec 077 App 意见反馈 + web 031 后台举报）** David 放行并同意在国内生产库执行 0093、0098。先用仓库备份脚本生成全库压缩备份 `backups/meetpr-production-2026-12-11T040403.456Z-pre-0093-0098.sql.gz`（4,150,226 字节，SHA-256 `336df8c439c797e68716f61c413208968f89e665974c679f65b837472f304625`），核对 gzip 完整性、79 段 COPY、dump 结束标记与 users 279 行。迁移前只读确认 `users.suspended_at`、`content_reports`、`contact_requests.user_id` 均不存在，`contact_requests.kind` 只有 `site_contact`。经本机既有连接在国内 RDS 的 meetpr 库执行 **0093 已应用**（文件自带单事务：`users.suspended_at/suspended_by`、`messages`/`feedback` 的 `removed_at/removed_by`、新表 `content_reports`、`content_report_items`，索引 `users_suspended_idx`、`content_reports_quota_idx`、`content_reports_open_idx`）与 **0098 已应用**（文件无 BEGIN/COMMIT，用 `psql --single-transaction` 包成单事务：`contact_requests` 加 `user_id`（外键 users ON DELETE CASCADE）、`category`、`app_version`、`build`、`platform`、`screenshot_count`，`contact_requests_kind_check` 重建为含 `app_feedback`）。回读新列、两表、五个索引（含两表主键）、新约束与外键都在；users 仍 279，content_reports / content_report_items 0 行，contact_requests 仍 1 行。合并：[#450](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/450) → `4063ff2`；[#477](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/477)（与 #450 冲突，Codex 解冲突后 CI 绿）→ `8b15605`；网页 meetpr-plan-web [#190](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/190) → main `8ecbacf`，换装 [#515](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/515) → `3da3396`（`VITE_API_BASE=''` 与两条国内安装链接 grep=2，`'/api'`=0）。#450、#477 各自的镜像构建被后续合并取消，实际部署镜像 `sha-3da339630397989585351fae955ecc03f4cc4f4a`（= #450 + #477 + #515，[build run 48711994913](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48711994913)），[部署 run 48712693286](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48712693286)（`migrations_applied=true`，`image_sha` 显式指定）成功。env 未动。curl 实证：`/health` 200；未登录 `POST /conversations/:id/reports`、`POST /student/unbind`、`GET /admin/reports`、`POST /student/feedback` 均 401；`POST /auth/login` 不存在的号码 + 错误密码（带与不带 `role: coach`）均 401 `AUTH_INVALID_CREDENTIALS`，登录查询读 `suspended_at` 未出错；`https://app.meetpr.cn/coach`（带 `Accept: text/html`）连续 3 次与 `/coach/login` 均回入口 `assets/index-Dc-geKMk.js`，SHA-256 `c30f1853cabca07f…` 与构建一致且含两条安装链接，`compose-DSrIAJhP.js`、`index-Dsr9VTpW.css`、`index-kPdlWI-n.js` 均 200。**线上登录态未实点**（举报、解绑、停用、意见反馈、后台举报列表均未用真实账号走过）。回退：重部署上一镜像 `sha-f7967e5808d40f4f528157d22131d4ac401e068b`；0093、0098 为纯新增，旧代码可继续运行。Global 未改。
- **2026-12-11（076 渠道失败日志带原因）** David 说「绿了就合并部署」。[#513](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/513)：`vip_channel_request_failed` 增加脱敏 `reason`/`code`，对外仍 503 `PAYMENT_CHANNEL_UNAVAILABLE`。无迁移。镜像 `sha-f7967e5808d40f4f528157d22131d4ac401e068b`（[构建 run 48709127325](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48709127325)），[部署 run 48709745835](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48709745835)（`migrations_applied=true`）。`/health` 200、未登录 `/plans` 401；部署只换镜像，`PAYMENT_PROVIDER=live` 等环境变量不变。回退：重部署 `sha-1e46ee1e2581bcc52e66e009e3212af7d0296d34`。
- **2026-12-11（043-D 计划结束日修复）** David 放行。[#510](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/510)：改周数/开始日未带 end_date 时服务端按 start+weeks×7−1 重算；总览「计划已结束」取声明结束日与最后有效训练日较晚者。无迁移。镜像 `sha-1e46ee1e2581bcc52e66e009e3212af7d0296d34`，[部署 run 48699292189](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48699292189)（`migrations_applied=true`）。`/health` 200、未登录 `/plans` 401；线上教练号 overview-alerts 由 4 条降为 1 条（仅程烽，真到期）。存量：DMS 只读核查 3 份已发布计划 end_date 过期，12/11 David 在 DMS 按 start+weeks×7−1 回填 5 行（备份表 `plans_end_date_fix_20261211`，含 id/旧 end_date/updated_at）：许可 12-04→2027-01-15、韩雨薇 11-28→01-23、琦琦 11-29→01-24，另两行为测试/演示计划（016验证·终 07-12→07-13、演示学员 …0024 的「11.2」11-29→01-24）；复查 0 行，接口读回一致。**直改非迁移，勿重跑。**回退：重部署 `sha-f4e6f3c…`。
- **2026-12-10 晚（web 043 学员名单 v7）** David 定稿并要求直推上线。[#508](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/508) 换装 plan-web main `dea6907`（meetpr-plan-web [#243](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/243)：名单不分组、按最后消息/视频时间从早到晚、留言与视频合并一个红点、头像右下状态点）。仅前端。构建带 `VITE_API_BASE=''` 与两条国内安装链接（=2，`'/api'`=0）。镜像 `sha-f4e6f3cff798dcd34d1e02f20e4d669d57cd05cf`，[部署 run 48586815881](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48586815881)（`migrations_applied=true`）。curl 实证：新老入口均回 `assets/index-QA8vIlUJ.js`，SHA-256 前 16 位 `0086c944df8bdffa` 与构建一致；`/health` 200。本地克隆库浏览器亲测。**未验：** 线上真实教练账号。回退：重部署 `sha-28f39c7…`。
- **2026-12-10（web 043 学员名单未读标记 + 总览红点 + 训练提醒浮窗）** David 当日定稿并要求一口气推进到上线。[#506](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/506) 换装 plan-web main `128f220`（meetpr-plan-web [#240](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/240) 名单微信式行与头像角标、总览红点只算新增；[#241](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/241) 右上角训练提醒浮窗、查看定位到组、去排下周）。仅前端，无 API/迁移/env 改动。构建带 `VITE_API_BASE=''` 与两条国内安装链接（=2，`'/api'`=0）。镜像 `sha-28f39c718ba84d6c53535010516dfcb91ad169ea`，[部署 run 48533309357](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48533309357)（`migrations_applied=true`）。curl 实证：`https://app.meetpr.cn/coach` 与老入口各 2 次均回入口 `assets/index-Dls4Iht5.js`，SHA-256 前 16 位 `fef6620c09b894fa` 与构建一致；`/health` 200，未登录 `/plans` 401。验收在本地克隆库（7 学员、未读/视频/RPE 超/计划将结束样本）浏览器亲测。**未验：** 线上真实教练账号未登录走查。回退：重部署上一镜像 `sha-7b7e0b8…`。Global 未改。
- **2026-12-09（spec 080 历史按动作块 + web 042 学员资料卡/历史自动出现；同镜像带上 web #237 编辑器卡顿修复）** David 当日放行「推进到部署」（两件各自放行）。[#504](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/504) 换装 plan-web main `52e2292`（meetpr-plan-web [#237](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/237)：编辑器打字、换格不再随计划变长而变慢）合入后，其镜像构建被随后合入的 #503 取消，未单独部署。[#503](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/503)：`GET /coach/students/:id/exercise-stats` 详情新增 `recent_bricks`，`recent_bricks`/`filtered_sessions` 加 `planned_sets`，二者的 `sets` 加 `filled_by`；`recent_sessions` 等旧字段不变；同 PR 换装 plan-web main `f57d052`（meetpr-plan-web [#238](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/238)，含 #237）：顶栏学员名弹出资料卡，日卡里选中动作右栏自动切「历史」，按动作块并排显示计划/实际。构建带 `VITE_API_BASE=''` 与两条国内安装链接（=2，`'/api'`=0）。镜像 `sha-7b7e0b8236da1f53991008955f88b9a20a47e8c6`，[部署 run 48237830600](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/48237830600)（`migrations_applied=true`；无迁移、env 未动）。curl 实证：`https://app.meetpr.cn/coach`（Accept: text/html）连续 3 次与老入口均回入口 `assets/index-DErVXZCi.js`，SHA-256 前 16 位 `dde73ed292b7fc8e` 与构建一致；`/health` 200，未登录 `/plans` 与 `exercise-stats` 均 401。验收在本地克隆库按 spec 042 §6 共 21 条逐条通过（1680×1000、1440×860）。**未验：** 线上真实教练账号未登录走查；#237 的线上手感由其会话核对。回退：重部署上一镜像 `sha-e4ca944…`。Global 未改。
- **2026-12-15（spec 126 学员伤病信息单独同意，后端）** David 当日在主会话放行 [#554](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/554)。先用仓库备份脚本生成全库压缩备份 `backups/meetpr-production-2026-12-15T051409.129Z-pre-0105.sql.gz`（4,588,349 字节，SHA-256 `d1ebd51e2190ac0c27d31e56d89ee31574712114cad30fffd8acd11f6dc835d2`），核对 gzip 完整性、84 段 COPY、dump 结束标记，users 286 行。迁移前只读确认 `student_onboarding_profiles` 无 `injury_consent_*` 列、`injury_consent_events` 不存在，users 286、学员资料 90 份、其中 37 份填过伤病信息。经本机既有连接在国内 RDS 的 meetpr 库执行 **0105 已应用**（单事务，纯新增：`student_onboarding_profiles` 加 `injury_consent_at`、`injury_consent_version`、`injury_consent_platform` 三个可空列及平台检查约束；新表 `injury_consent_events`，外键 user_id ON DELETE CASCADE，action 与平台检查约束）。回读三列均可空、事件表 6 列与约束都在，users 仍 286、资料仍 90、有伤病仍 37，已同意 0、事件 0。无存量回填：存量伤病信息不视为已授权。合并 #554 → `b7d1705`。镜像 `sha-b7d1705435c5e18e8beffcf41c18eddd8267328a`（build run 49469741533），[部署 run 49470880590](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49470880590) 成功，部署后冒烟（health、登录路由、网页包）通过，`https://app.meetpr.cn/health` 200。`INJURY_CONSENT_ENFORCED` 未设置，保持默认关闭，线上教练仍可见学员伤病信息，行为不变；David 2026-12-15 定在新包上架前、与隐私政策 v2.4 同一天打开。0105 勿重跑（`ADD COLUMN` 与 `CREATE TABLE` 非幂等，重跑会报错回滚）。迁移 0104（埋点，#553）尚未应用，0105 先于 0104 进生产。

- **2026-12-15（085，国内 0104 已应用，晚于 0105）** David 逐项批准国内备份、原事务、回读及核验后手动部署 [#553](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/553)。先核实国内 meetpr 主库、public、PG 18.6、0105 在且 0104 不在。新鲜全库备份 `backups/pre-0104/meetpr-production-2026-12-15T060202.285Z.sql.gz`（0600，4,593,022 字节，SHA-256 `e350149a4e132ab6248d7c3df7eb8a062c3bae6a7498e9869e6831d809b1c706`）。gzip、结束标记、85 段 COPY 与关键表计数核验通过。锁等待 5 秒，语句 60 秒。06:02:19 UTC 仅执行一次原始 `0104-analytics.sql`（SHA-256 `cf485e4286366ef2fa7dcd39fb387bd18ffc3d3525857a0e217585234961527f`），返回 BEGIN、ALTER、CREATE、COMMIT。重连回读五表行数不变，users 286、学员资料 90、attachments 2149、伤病授权事件 0、events 27194。0105 三列和事件表保留。ready_at 可空 timestamptz，历史非空 0；site_daily_counts 四列、联合主键和三项 CHECK 生效，0 行。**勿重跑**，不回填。部署与回读分开记，回退应用保留新增结构与数据。海外未操作。

- **2026-12-15（085，国内后端 #553）** 已在 0104 回读及旧版兼容测试后将 [#553](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/553) 合入 staging。[CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49476795092) 与 [ACR](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49476795000) 均通过。指定完整镜像 `sha-ca7ae681a7a70fa6dcd7410e4bbcda82c24b3d9c` [手动部署到国内 SAE](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49477833126)，06:17:24 UTC 变更单成功。登录、同源入口、HTTPS 和旧入口健康检查均通过。部署前后工作台入口文件字节相同，未携带 plan-web #266。未部署海外、未改伤病开关。必要时退回 `sha-b7d1705435c5e18e8beffcf41c18eddd8267328a`，保留 0104、0105 的结构及数据，不恢复或回填。后续台账提交不是生产镜像。
- **2026-12-15（spec 126 伤病单独同意开关打开，仅改 SAE 环境变量）** 隐私政策 v2.4 于北京时间 14:53 上线（meetpr-site#25，`meetpr.cn` 与 `meetpr.app` 均显示 v2.4、生效日 2026-12-15，`/privacy/#injury-consent` 可达）后，David 约 14:55 在 SAE 控制台给国内后端新增 `INJURY_CONSENT_ENFORCED=true` 并发布，变更记录显示执行成功；镜像未换。`https://app.meetpr.cn/health` 200。生效后教练读学员资料时，未单独同意的学员伤病部位与说明返回为空；生产库当时学员资料 90 份、37 份填过伤病、已同意 0。iOS 1.0(51)（`beta/1.0-51`）与安卓 CN26 到学员手里之前，这 37 位学员的伤病信息对教练不可见，这是 David 选「新包上架前打开」时接受的代价。**未验：** 教练端真实账号下的返回未由 Claude 核对（不在生产登录），等 David 用真教练号确认。回退：删除该环境变量或设为 `false` 后重新发布。
- **2026-12-15（国内工作台 049 换装）** [工作台 #266](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/266) 经 [#558](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/558) 进入 staging。[CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49484732265)、[ACR](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49484732280) 通过后，国内 [SAE 变更单](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49485360649) 于 07:09:56 UTC 成功切至 `sha-3f08970816627dce73f4920ff7cc8539017bced8`。域名和旧入口均命中新主包，健康检查通过，国内域名 24/24 文件哈希匹配。登录同意版本 2.4、同源 API 与两条安装链接已核对。仅更新工作台资源，未执行迁移或改动开关。回退保留 `sha-ca7ae681a7a70fa6dcd7410e4bbcda82c24b3d9c`。见[上线验收](../docs/journal/2026-12-15-web049-deployment.md#上线验收)。
- **2026-12-16（试用开放全部 VIP 权益，074 修订，无迁移）** David 当天定：教练首月免费试用开放全部 VIP 权益，视频可看可反馈、表格导入与 VIP 同为每位学员每天 5 次，学员人数仍不限。规格 [#560](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/560)、[#562](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/562)，后端与工作台换装 [#561](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/561)、[#563](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/563)（工作台 [#268](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/268)、[#270](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/270)，plan-web 70dc123）。合并提交 c8a0fcfa9c62e52e97edb9f87362d6ea46a6ddb4 的 CI 与 ACR 通过后[手动部署国内](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49741961426)，前一镜像 3f08970 为回退候选；相对它的非文档差异只有权益服务、导入限额、三份测试与工作台三个静态文件。07:20 UTC 前后独立回读：国内域名与旧 HTTP 入口 /health 均 200，国内域名 24/24 个工作台文件与仓库逐字节一致，入口 index-DzHIPyRN.js（SHA-256 3e73207a5599e89f80d5d56cce7f77c1b5e5cdae3c52c68849a702a05e111195）不含「试用期不含视频」「表格导入已用完」，两条安装链接在。`COACH_BILLING_ENFORCED` 仍关，线上行为未变；试用教练在开关打开后的真实表现未在线上验证，只有自动化测试（权益与导入 210/210）。迁移仍停在 0105。
- **2026-12-16（测试账号登录会话上限放宽，无迁移）** 商店审核账号（`users.is_test = true`）要同时给多家商店的审核员登录，原上限每账号 5 个活跃会话。[#565](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/565) 把测试账号上限放宽到 50，普通账号仍为 5、吊销顺序不变。合入 staging `acd366f` 后 [CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49752076162) 与 [ACR](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49752075998) 通过，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/49752864132) 成功，`https://app.meetpr.cn/health` 连续三次 200。未验：没有用真实审核账号在生产连续登录 6 次以上；依据是 `tests/auth/auth.test.ts` 的第 6 次、第 51 次登录用例。
- **2026-12-16（国内生产补配通知邮件变量，仅改 SAE 环境变量；真账号联调 072/077）** 联调时发现三类通知邮件从未发出：当天 10:27 一条真实用户的 App 反馈与 12/04 一条官网联系表单都已入库，但 support@ 收件箱没有对应邮件；16:37、16:40 两次举报的实时日志均为 `report_email_not_configured`。原因是国内 SAE 从未配置 `FEEDBACK_NOTIFY_EMAIL`、`REPORT_NOTIFY_EMAIL`、`CONTACT_NOTIFY_EMAIL` 与 `PUBLIC_BASE_URL`。David 当天在 SAE 控制台分两次补上（三个收件地址均为 support@meetpr.cn，约 16:35 变更成功；`PUBLIC_BASE_URL` 首次填写后新实例启动失败，终止变更、回退到 08:35:39 UTC 的版本后重填成功，首次失败的启动日志未留存，推断为填写字符有误）。镜像未换（`acd366f`），`https://app.meetpr.cn/health` 全程 200。补配后验证：16:52:53 的举报在一分钟内送达 support@（发件人 no-reply@notify.meetpr.cn，编号与库内一致）；App 反馈与官网联系表单两类邮件未各自实测。同日联调结果（只读查库核对）：举报三条入库，后台处理两条「保留」一条「删除」，被举报的那条教练反馈同一秒标记移除、全库仅此一条；后台停用一个教练账号后约一分钟恢复，停用标记与操作人写入并清空，其学员绑定未变；学员端解绑使该绑定 17:07:16 变为 ended、学员的训练记录保留，随后改绑另一位教练成功。未验：停用期间教练登录被拦的界面、解绑后空壳界面与「该内容已被移除」的界面未由数据证实；管理后台的「解绑关系」按钮是未实现的占位。另见：实时日志显示本服务以 `env=development` 运行（SAE 环境变量覆盖了镜像里的 `NODE_ENV=production`），影响审计在 `scratch/2026-12-16-nodeenv-audit/report.md`，是否及何时切换待 David 决定。
- **2026-12-17（学员注销外键修复，国内 0106 已应用）** 六家安卓商店细则自查时发现：有训练计划的学员 `DELETE /me` 返回 500（`23001 plans_trainee_id_fkey`），即跟训学员在 App 内删不掉账号；原测试只覆盖无计划的自训学员。[#568](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/568) 新增迁移 `0106-student-account-delete-fk.sql`，只替换 8 条指向 users 的外键约束（7 条改 CASCADE，`plan_shift_batches.actor_id` 改可空 + SET NULL），不更新、不删除任何存量行。David 当日放行并在 DMS 手动执行：先做 RDS 手动备份；执行前只读核对 8 条约束名与规则（2 条 `r`、6 条 `a`）；整段事务执行成功；执行后只读回读 7 条 `c`、1 条 `n`，`actor_id` 可空。合入 staging 为 `c35a2807`，[构建](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50009460070)成功后经 [deploy-staging](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50010317845) 部署，SAE 变更单成功，镜像 `sha-c35a2807be2956f13f083d635d46b35282d60a47`，`/health` 200。首次触发部署时镜像尚未构建完，流程在「镜像不存在」处自行中止，未换装。未验：未在生产用真实账号走一次注销（不动真实学员数据）。遗留另议：注销不清理 OSS 上的视频与图片文件；教练侧通知可能留有已注销学员的姓名与聊天预览。0106 勿重跑。
- **2026-12-18（安全评估配套：操作日志、违禁词命中记录、处置历史，国内 0107 已应用）** 公安「具有舆论属性或社会动员能力的互联网信息服务安全评估」自评估报告所写的留存与处置能力，由 [#570](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/570) 落地：账号认证与已登录写操作逐条记操作日志（账号、时间、操作类型、源地址、源端口、目标、客户端特征），昵称纳入违禁词比对并记录每次命中，停用、恢复、举报处置留历史，另加依法调取用的只读导出脚本与两份流程文档。迁移 `0107-security-assessment-hardening.sql` 只新建 `user_operation_logs`、`content_filter_events`、`account_action_history` 三张表与六个索引，不动存量数据；David 当天在 DMS 先查后跑再核对（执行前 0 行，执行后三表列数 16/7/9、索引各 3 个），**勿重跑**。合并提交 `b2da626f`，[部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50222797521) 成功，镜像 `sha-b2da626ffb995a3e005384bb329c0220a3a4014d`，`/health` 200。未验：线上日志是否已写入、源端口来源是 `header` 还是 `proxy`（阿里云负载均衡是否透传客户端源端口，配置项 `CLIENT_PORT_HEADERS`）；日志服务保存期 180 天待 David 在控制台设置。三张表不设自动清理，留存不少于 180 天。
- **2026-12-19（上传名额只数最近 24 小时，无迁移）** 一位学员（iOS 1.0(49)）有 3 条组视频停在 `uploading`，排障见 iOS 仓 `docs/journal/2026-12-16-diag-upload-stuck.md`。客户端放弃上传又没通知中止时，那一行会永久占一个「同时上传中」名额，攒满 10 条后该学员所有新视频被 429 `UPLOAD_QUOTA_EXCEEDED` 静默挡住。David 当天拍板方案 A，本条为第 1 条：[#572](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/572) 让 `POST /uploads/initiate` 只统计 `created_at` 在最近 24 小时内的 `uploading/completing/aborting` 行，上限 10、签名有效期、sign/complete/abort 对旧会话的处理均不变，不改存量数据、不加定时任务。合入 staging `ff98e74f`，[CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50461570011) 与 [ACR](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50461569968) 通过，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50462082500) 成功（变更单 `325ebe0f`），镜像 `sha-ff98e74ff954e923e9e10d60fab2d66b35076e71`，`https://app.meetpr.cn/health` 连续三次 200。未验：没有在生产用真实账号造出 10 条陈旧记录复现；依据是 `tests/uploads-initiate.test.ts` 的时间窗用例。两端 App 的分片 400 修复另随 iOS 1.0(52) 与下一个安卓 CN 包。Global 未部署。
- **2026-12-19（spec 086 主项标记跟动作库 + 网页 spec 050 行内方向键，无迁移）** 当日国内生产有 218 行计划行的 `is_main_lift` 和动作库对不上，已由 David 在 DMS 全量回填（备份表 `plan_flag_fix_20261219_before`），同日还直改了动作库 185 条、合并自建「节奏卧推 310」、删除「背蹲地面起始设置」（备份表 `catalog_fix_20261219b_before`、`merge_tempo310_20261219_pe/_sl`、`ground_setup_20261219_pe/_sl`，均勿重跑）。排障确认写入口原样存客户端传值、动作库改分类不联动，David 拍板 A：标记一律按动作库有效分类算。[#575](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/575) 让单行新增、整日批量、单行修改三处按动作库算并忽略请求值（字段改为可选），教练改自建动作分类、收录、取消收录时同事务联动计划行；[#576](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/576) 换装 plan-web main `2759c8d`（[web#271](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/271)：左右键只在动作行内走、Tab 换行不出当天、选完动作光标留在名字末尾），构建带 `VITE_API_BASE=''` 与两条国内安装链接。合入 staging `70918624`，[ACR](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50469863447) 通过，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50470313776) 成功（变更单 `93c5b2c0`），镜像 `sha-70918624064f5e5d9b0a9138e65f30c7f695b282`；`/health` 连续三次 200，线上入口 `assets/index-BG0oqt6H.js` 与本地构建 sha256 一致，旧入口 404。上线后按 `specs/086-main-flag-from-catalog/check.sql` 核对计划行。未验：真实 PostgreSQL 并发加锁；网页方向键在线上真实教练号未走查。Global 未部署。
- **2026-12-19（spec 087 训练提醒已弹/已关按账号存 + 网页 spec 051 提醒铃铛、spec 052 框选剪切粘贴，国内 0108 已应用）** 迁移 `0108-coach-alert-states.sql` 只新建 `coach_alert_states` 表（`coach_id`、`alert_key`、`shown_at`、`dismissed_at`，主键 `(coach_id, alert_key)`，外键 ON DELETE CASCADE），不动存量数据；David 当天在 DMS 先查后跑再核对（执行后 4 列），**勿重跑**。[#579](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/579) 加 `GET /coach/alert-states` 与 `POST /coach/alert-states`（`shown`/`dismissed`，每次 1–200 个 key，回 204），合入 staging `a4ce121a`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50490492377) 成功，`/health` 连续三次 200，未登录 `GET /coach/alert-states` 回 401。随后本 PR 换装 plan-web main `f87d4a6`：[web#274](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/274)（提醒横幅 5 秒自动收起、多条叠成一摞、顶栏铃铛收全部提醒；每条提醒只弹一次，状态存到上面的表，老的本地「已关」记录首次登录时上传）与 [web#275](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/275)（工作台任意起点框选跨天的动作行、⌘X 剪切、⌘V 按相对位置粘贴、整天覆盖先确认、⌘Z 一步撤回）。构建带 `VITE_API_BASE=''` 与两条国内安装链接（链接计数 2，`'/api'` 计数 0），入口 `assets/index-BBRWnkFu.js`。未验：线上真实教练号登录走查；后端不可用或 404 时网页不弹横幅只靠单测覆盖。回退：重部署上一镜像 `sha-a4ce121a…`；0108 为纯新增，旧网页不读这张表。Global 未改。
- **2026-12-20（换装 plan-web，无迁移）** 上一条的换装 [#580](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/580) 合入 staging `c48f36f6`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50584816014) 成功；`/health` 连续三次 200，线上入口 `assets/index-BBRWnkFu.js` 的 sha256 与本地构建一致，旧入口 404，老地址 121.40.160.241 同样换装。同日 David 看效果图后定稿网页 spec 053（工作台提示统一成三种）并「直接放行上线」：本 PR 换装 plan-web main `7690e09`，即 [web#276](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/276)。内容如下：
  - 训练提醒改为淡红、淡黄卡片，竖排不叠摞；铃铛只管显示和收起；× 改为 28px，只关一条。
  - 一次性回执统一为底部深色胶囊，包括「已复制」、动作库原来的绿勾卡、编辑器顶栏回执；顶栏只留保存状态。
  - 53 处浏览器原生 confirm、alert 换成自建确认框。

  不碰后端接口与 `/coach/alert-states`。构建带 `VITE_API_BASE=''` 与两条国内安装链接（计数 2，`'/api'` 计数 0），入口 `assets/index-DwkyBq77.js`。回退：重部署镜像 `sha-c48f36f6…`。Global 未改。

- **2026-12-20（spec 053 换装已上线，无迁移）** [#581](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/581) 合入 staging `5d2ed4e1`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50592613168) 成功，镜像 `sha-5d2ed4e1537457357b5629c1500be12f5a7940b4`；`/health` 连续三次 200，线上入口 `assets/index-DwkyBq77.js` sha256 与本地构建一致，旧入口 404，老地址同样换装。未验：线上真实教练号登录走查。
- **2026-12-20（换装 plan-web，无迁移）** David 同日看更新海报后改口（推翻 12/19 的 3A）：单元格左右键只在格子里移动光标，Tab / Shift+Tab 按组数、次数、强度、重量逐格走，走完换下一个动作。本 PR 换装 plan-web main `51a1b1a`，即 [web#278](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/278)，不碰后端。构建带 `VITE_API_BASE=''` 与两条国内安装链接（计数 2，`'/api'` 计数 0），入口 `assets/index-BYYxivrr.js`。回退：重部署镜像 `sha-5d2ed4e1…`。Global 未改。
- **2026-12-21（换装 plan-web，无迁移）** 铃铛空卡文案「暂无训练提醒」改为「暂无提醒」（繁体、英文同步改短）。本 PR 换装 plan-web main `9344950`，即 [web#279](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/279)，不碰后端。构建带 `VITE_API_BASE=''` 与两条国内安装链接（计数 2，`'/api'` 计数 0），入口 `assets/index-BP9e2lGm.js`。回退：重部署镜像 `sha-40309be2…`。Global 未改。
- **2026-12-21（国内生产清理测试教练与学员，非迁移，DMS 手工执行）** David 逐行审过名单后放行并当场执行。保留六个账号：MonsterXTY、陈陈、尾号 7070、演示教练 `17ed2921…`（商店审核号挂在其下）、QA 测试教练 `f57d5387…`、管理员 `04e2bf66-ac82…`。执行前已在 RDS 控制台做全量手动备份（控制台未显示备份 ID，按 2026-12-21 当日的手动备份在实例「备份恢复」列表查找）。脚本先在本地 PG17 演练全过（ALL*PASS，库结构按生产：0084 未应用，外键图 110 条）。执行顺序：3（只读名单）→ 4（备份到 `public.cleanup_20261221*\*`，63 项核对全为真）→ 5（单事务，80 条语句提交）→ 6（四段删后核对全过）。结果：删除账号 160 个（教练 75、学员 85），共删 7,075 行，其中 plan_sets 3,662、plan_exercises 1,121、sessions 418、set_logs 407、plan_days 375；`events`的 873 行只清空用户关联，不删行。删后`users`为 128，保留账号、管理员、官方动作 1,234 条及保留学员的计划和聊天均未变；4 到 5 之间真实用户写入的差值（训练记录 −9、当日完成 −1、操作日志 +22、埋点 +71）与删除无关。被删账号名下的 4 笔订单（2 笔各 ¥2.49 已退款、2 笔已关闭）和券核销、教练申请随账号删除，备份表永久保留。OSS 上 56 个对象（约 1.2GB）只列出未删除；Apple 登录令牌未撤销。恢复方式见`README-执行说明.md`中的恢复 SQL（脚本存放在 David 本机桌面`coach-cleanup-20261221/`，未入库）。

- **2026-12-21（支付宝弹窗出码已上线，无迁移）** [#586](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/586) 合入 staging `0a698d15`（含 plan-web [#280](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/280) `ac47a90`，与换装所用 `54fef56` 同树），[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50747113924) 成功，镜像 `sha-0a698d15e3d7104f58e93284178a9775bf090638`；`/health` 连续三次 200，线上入口 `assets/index-3h36KGDZ.js` sha256 与本地构建一致，旧入口 404。同日 David 已在 SAE 打开 `COACH_BILLING_ENFORCED=true`，老教练免费月回填已在 DMS 执行（备份表 `coach_entitlements_bak_20261221`，勿重跑）。未验：真实支付宝嵌入码在弹窗内的显示。

- **2026-12-21（国内教练网页交互性能修复已上线，无迁移）** [web #281](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/281/files) `062940b` 经 [#587](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/587/files) 合入 `35885d5`。随后 #588 只追加台账，使用其 [ACR 镜像](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50747950772) `sha-807740005ee4b12c0ef452f296f198f2882c35ac` [部署国内 SAE](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50748798363/attempts/2)。07:12 UTC 两入口 /health 均为 200，/coach 均命中 `index-B7gMbEcE.js`。国内域名 24/24 文件与构建一致。[验收记录](../docs/journal/2026-12-21-web281-deployment.md)。回退候选为前一国内镜像 `sha-0a698d15e3d7104f58e93284178a9775bf090638`。未改 Global。
- **2026-12-21（国内教练网页「从表格导入」入口并列已上线，无迁移）** [web #287](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/287/files) `00b9734` 经 [#593](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/593/files) 合入 `72b5842`，使用其 [ACR 镜像](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50794525178) `sha-72b58420253d4285791cb9dc4010e49e586076b9` [部署国内 SAE](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50795393667)。12:05 UTC 前后两入口 /health 各三次均为 200，/coach 均命中 `index-BHvu8NHs.js`。国内域名 24/24 文件与构建逐字节一致。[验收记录](../docs/journal/2026-12-21-web287-deployment.md)。回退候选为前一国内镜像 `sha-807740005ee4b12c0ef452f296f198f2882c35ac`。未改 Global。线上真实教练号未走查，导入走到生成草稿未在线上复验。
- **2026-12-21（spec 088 顶组 −kg 退让组，国内 0109 已应用）** 迁移 `0109-top-set-drop.sql` 给 `plan_sets` 加可空列 `top_set_drop_kg NUMERIC(5,1)` 和约束 `plan_sets_top_set_drop_kg_check`（非空时必须是 `free_weight`，且 0 < 减量 ≤ 200），不回填、不改存量行。David 当天放行，在 DMS 对国内生产库（实例 meetpr-rds-v01-staging，库 meetpr）执行并截图核对：列已存在，numeric(5,1)、可空；`plan_sets` 26,961 行，带减量 0 行。随后 David 查 `pg_constraint`：`public.plan_sets` 上有 1 行 `plan_sets_top_set_drop_kg_check`，截图可见的定义部分（`top_set_drop_kg IS NULL OR (load_mode IS NOT NULL AND load_mode = 'free_weight' AND top_set_drop_kg > 0 AND …`）与迁移文件一致，末段（上限 200）被单元格截断未见。列与约束均已应用（2026-12-21，David，DMS）。**勿重跑**。代码 [#594](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/594) 合入 staging `906452a8`，[CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50797770798) 与 [ACR](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50797770775) 通过，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50798759772) 成功，镜像 `sha-906452a8c253ea344c298ef68c2dcf6f432ef081`；12:19 UTC 国内域名与旧 HTTP 入口 `/health` 各三次 200（域名第一次超时，后两次 200）。上线后所有带 sets 的响应多一个 `top_set_drop_kg`（存量全为 null），线上 iOS 51 / 安卓 CN27 与网页不受影响；网页与两端还没有写入这个字段的入口（网页 spec 058、学员端 spec 129 在做）。未验：没有用真实账号在生产读一份计划确认响应带出新字段，依据是 `tests/plans/load-types-*.test.ts`。回退：重部署上一镜像 `sha-72b58420253d4285791cb9dc4010e49e586076b9`；0109 为纯新增，旧镜像不读这一列，无需回滚迁移。Global 未部署。
- **2026-12-21（国内教练追踪页补记进图 + 每卡日期已上线，无迁移）** 后端 [#597](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/597/files) `7920932` 新增 overview `tracking_daily`；[web #291](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/291/files) `b189e0f` 经 [#599](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/599/files) 合入 `0bc5b5e`，镜像 `sha-0bc5b5ec9aadc0e056ec6200109031470b47e893` [部署国内 SAE](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50801696646)。两入口 /health 200、/coach 命中 `index-QOeIrsq4.js`，24/24 文件逐字节一致。[验收记录](../docs/journal/2026-12-21-web291-tracking-deployment.md)。回退候选 `sha-906452a8c253ea344c298ef68c2dcf6f432ef081`。未改 Global。线上真实教练号未走查。
- **2026-12-21（spec 128 强度与重量独立设置，国内 0110 已应用；同批带上 spec 089/055 导入星期询问）** 迁移 `0110-independent-targets.sql` 只重建约束 `plan_sets_pct_anchor_check`：`pct_anchor` 非空时，`load_mode = 'pct'`，或 `load_mode` 为 `bodyweight` / `weight_range` 且带 `target_pct`；不回填、不改存量行。David 12/21 在 DMS 执行，约束存在 1 行，可见部分与迁移文件一致、末段被截断，**勿重跑**。后端 [#595](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/595/files)（128：逐组独立的强度与重量、`X-MeetPR-Targets: 2` 协商、老客户端写入保护）合入 staging `591a376`，前面还有 [#600](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/600/files)（089：导入接口可选 `partial_weekdays`，无迁移）和 [#602](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/602/files)（换装 plan-web `838dcf0`，055）。随后 [#603](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/603/files) 换装 plan-web main `7d1f56d`（[web#289](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/289)，含 838dcf0），构建带 `VITE_API_BASE=''` 与两条国内安装链接（链接计数 2，`'/api'` 计数 0），入口 `assets/index-Bzdboun8.js`。合入 staging `cf6e60d`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50808555068) 成功，镜像 `sha-cf6e60d…`；两入口 `/health` 各连续三次 200，两入口入口文件哈希与构建产物一致。088 的减量列、提示行与提示回收在合并后代码中保留。089/055 的线上核对由导入会话补在 `docs/journal/2026-12-21-089-055-import-weekday-deployment.md`。未验：线上真实教练号走查。回退：重部署 `sha-906452a8…`（0110 放宽约束，回退前须确认没有新写入的带锚点非 pct 行，见迁移文件 ROLLBACK 段）。Global 未改。
- **2026-12-21（网页 spec 058 退让组上线，无迁移）** [#606](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/606/files) 换装 plan-web main `62e39c3`（[web#292](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/292)：单日编辑卡每个动作下「＋ 退让组」，重量下拉「顶组 −kg」可统一或逐组，日格简写 `3×5 顶组-10`；后端 spec 088 与 0109 早前已上线）。构建带 `VITE_API_BASE=''` 与两条国内安装链接（链接计数 2，`'/api'` 计数 0），入口 `assets/index-Bpe_vNDB.js`。合入 staging `c324f1d`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50812125244) 成功，镜像 `sha-c324f1d…`；两入口 `/health` 各连续三次 200，两入口入口文件哈希与构建产物一致。上线前本机端到端（本机库补 0109/0110、后端 `cf6e60d`）走通加退让组、逐组 10/10/12.5、发布与更新、刷新回读。未验：线上真实教练号走查；学员端新包（iOS 129 / 安卓 129）未发，老版本学员看到自选重量加备注「顶组 -10 kg」，David 已知情。回退：重部署 `sha-cf6e60d…`。Global 未改。
- **2026-12-22（spec 092 / 网页 059 导入「问具体问题」上线，无迁移）** 分两步，后端先上。后端 [#615](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/615/files)（`detailed_failures` 等新字段：一周读不出来先按天拆开重读，失败给出具体原因并带回已读到的字段）合入 staging `4a482a6`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50972323059) 成功。确认正常后，[#616](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/616/files) 换装 plan-web main `d3701b3`（[web#300](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/300)），构建带 `VITE_API_BASE=''` 与两条国内安装链接，入口 `assets/index-BE6Ktog6.js`，合入 `b8e6b55`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50973697686) 成功，镜像 `sha-b8e6b552774a563eb23f513f4f840165447eaea6`。两入口 `/health` 各三次 200、`/coach` 均为新入口，国内站 24/24 文件与构建逐字节一致，未登录调导入接口返回 401。上线前用真 DeepSeek 跑合成表，并在本机走通上传、答题、建草稿、刷新。未验：线上真实教练号走查。已知限制：没有日标签的表可能把几天并成一天且无提示。回退：只退网页，重部署 `sha-4a482a631907208a0cbf6791d5712040154c52f8`；连后端一起退，重部署 `sha-c324f1d…`（不能只退后端、留新网页，旧后端会对新字段返回 400）。Global 未改。
- **2026-12-22（spec 093 学员调整本周训练日期，国内 0112 已应用）** 迁移 `0112-student-week-dates.sql` 给 `plan_shift_batches` 加非空列 `kind`（默认 `shift`，限 `shift` / `student_week`），新建表 `user_intro_views`；不改存量行。David 当天放行，在 DMS 对国内生产库（实例 meetpr-rds-v01-staging，库 meetpr）执行并截图核对：列 1、表 1，存量 3 条全部是 `shift`。**勿重跑**。Global 未应用。编号 0111 留给 spec 091，应用先后不影响。代码 [#614](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/614) 合入 staging `fc1dbf2`，开关 `STUDENT_WEEK_DATES_ENABLED` 默认关。后端 05:18 UTC 部署成功，两个入口 `/health` 各三次 200，新接口未登录回 401。网页 [web#299](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/299) `aba7c06` 经 [#618](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/618) 合入 `a2f8a7a` 并[部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50981060414)，线上入口 `assets/index-BWy4yqWo.js` 与本地构建哈希一致。随后 David 在 SAE 加 `STUDENT_WEEK_DATES_ENABLED=true` 并重新部署，Webshell 核对值为 `true`，运行中的镜像已含 #612（`863b4b3`）。未用真实账号走查，学员端要等 1.0(52) / CN28。回退先把开关改回 `false`。
- **2026-12-22（spec 091 选参照组，国内 0111 已应用）** 迁移 `0111-reference-set.sql` 给 `plan_exercises` 加非空列 `row_key`（存量回填为 `id`，新行默认 `gen_random_uuid()`），给 `plan_sets` 加可空列 `ref_row_key`、`ref_set_number`、`pct_lift` 和约束 `plan_sets_reference_check`、`plan_sets_pct_lift_check`；不改其它存量内容。David 当天放行，在 DMS 对国内生产库（实例 meetpr-rds-v01-staging，库 meetpr）执行并截图核对：`row_key` 与 `id` 不一致 0、参照 0、主项 0。**勿重跑**。Global 未应用。代码 [#612](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/612) 合入 staging `863b4b3` 并已部署；网页 [web#298](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/298) `08f2f0a` 随本次换装上线。
- **2026-12-22（spec 091/060 选参照组与 web#301 已上国内生产，无新迁移）** 后端 [#612](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/612) `863b4b3` 部署成功；网页 [web#298](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/298) `08f2f0a` 经 [#619](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/619) `731d3ad` 换装；[web#301](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/301) `5cd3d0b`（离开计划途中冻结 ⌘Z）经 [#621](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/621) `d2a945d` 换装，为当前现网。三次部署后 health 正常，线上入口 `index-B3v0Glgf.js` 与仓内文件哈希一致。线上真实教练账号未走查。Global 未上。
- **2026-12-22（网页导入自动识别「60%top」，随本次换装上国内生产，无迁移）** [web#302](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/302) `e5d45de`：强度栏写「60%top」「65%top组」「60% 顶组」时，导入后成为「%参照组」并指向当天上一行的最后一组；当天第一行或连着两行都写时进待核对。只改网页。真实识别服务返回与线上真实教练账号未走查。Global 未上。
- **2026-12-22（教练网页播放学员聊天视频，随本次换装上国内生产，无迁移）** [web#303](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/303) `221a98b`：学员在 App 聊天里直接发的视频（spec 069 / `chat_video`）之前在教练网页只显示「[视频]」，现在显示封面，用反馈模式同一个播放器播放，可转发、画线；浏览器解不了时写明原因并给原片下载。只改网页，历史消息一起变为可播放。Windows 实机与线上真实教练账号未走查。Global 未上。
- **2026-12-23（反馈模式切换视频可跨训练日，随本次换装上国内生产，无迁移）** [web#305](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/305) `692a968`：←/→ 和播放器 ‹ › 到当天最后一条后，接着到下一个有视频那天的第一条，往回同理；右栏视频改按当地训练日分组（凌晨 4 点前算前一天），此前按 UTC 日期，北京时间 8 点前练的会并进前一天。只改网页显示，历史视频按新口径重新分组，不改数据。入口 `assets/index-BO0KPzw4.js`。回退：重新部署镜像 `sha-2685c7667d50be31d3dc658076c48c34d54ccea7`。线上真实教练账号未走查。Global 未上。
- **2026-12-23（VIP 到期即停 + 最后三天红色提醒，无迁移）** 后端 [#631](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/631) `e2ecd08`：付费 VIP 取消 3 天宽限，到期日当天照常可用，次日起按已到期处理（免费月、试用仍有效时落回它们）；`vip_grace` 不再返回，`graceUntil` 恒为 null。网页 [web#307](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/307) `14abf85`：VIP、试用、免费月剩 3 天起到当天，右上角每天弹一次红色提醒，顶栏小标变红。不改任何人的到期日；上线前 David 在 DMS 查过，近 4 天内到期的 VIP 为 0 行。经 [#632](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/632) 换装，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51328781507) 成功，镜像 `sha-c36ee13938c62a168eec0a625243ad8909b9c9af`；两入口 `/health` 各三次 200，线上入口 `assets/index-DV-WlYcB.js` 等文件哈希与构建一致。官网常见问题 [site#41](https://github.com/tianpingdeng112233-cell/meetpr-site/pull/41) 同批更新。回退：重新部署镜像 `sha-8513760fb2b2a441a874c752c9cdc48d23d9db99`。线上真实教练账号未走查。Global 未上。
- **2026-12-24（续写计划的推送文案 + 回顾入口埋点，无迁移）** 后端 [#635](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/635) `318634d`（spec 095，对应学员端 spec 134）：教练在已发布计划的最后一个可见训练日之后又写了新训练日时，`plan_updated` 推送改用「教练写好了后面的训练」，其余改动文案不变；`student_action` 收 `review`（shown / open × reward / dock）。判断只用保存时已读出的数据，不加查询、不加锁，事件类型与点开去向不变，老客户端不受影响。[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51566846492) 成功，镜像 `sha-318634d451e0648a298245fcf11d595834c2058a`；`app.meetpr.cn/health` 三次 200，旧入口 200。回退：重新部署镜像 `sha-c36ee13938c62a168eec0a625243ad8909b9c9af`。真实教练账号续写后的推送文案与真机送达未走查；`APNS_ENV` 是否为 production 未核实。Global 未上。
- **2026-12-24（网页 spec 064 进门先看总览、刷新留在原页，无迁移）** David 当天用演示教练号时提出两处并都选 A、随后说「直接推进到上线」。[web#309](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/309) `088c6bf`（规格 [web#308](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/308)）：名下有在带学员或有待处理绑定申请的教练，登录后先停在「总览」，不再每次停在计划工作台；同一标签页刷新留在刷新前那一页，计划工作台还回到刷新前选中的学员（只记在当前标签页，退出登录即清）；账号菜单删掉「入驻指南与邀请学员」（它指向的 `/coach/welcome` 自 web#200 起就直接跳回工作台，点了只是重载页面），旧地址仍跳回 `/coach`。没有学员的教练、首次引导、旧链接、管理后台不变；只换 `web/`，不碰后端代码与数据。经 [#637](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/637) 换装，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51600746262) 成功，镜像 `sha-e31c0e297667f5d98a5409f4c90dcc18e492f659`；两入口 `/health` 各三次 200，线上入口 `assets/index-CHAgsC6I.js` 的 sha256 与本地构建一致（`c389511c…`），旧入口 404，`/coach/welcome` 回到 `/coach`。构建带 `VITE_API_BASE=''` 与两条国内安装链接（计数 2，`'/api'` 标记 0）。回退：重新部署镜像 `sha-318634d451e0648a298245fcf11d595834c2058a`。上线前验收在本机做（后端同现网版本、四种教练号逐条看过）；线上登录后的落页与刷新未由主持方亲验。Global 未上。
- **2026-12-25（静默完成可留空 + 总览点开某天看到全部实际组，无迁移）** David 当天放行。后端 [#640](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/640)（spec 096、ADR 0002）：新开关 `SILENT_COMPLETION_LEAVES_OPEN`，**线上未设置，即关闭**，行为与上一版一致；打开后学员开始练下一节时，上一节照常完成但不再补齐没勾的组。要等 iOS 与安卓带 135 的包发出、David 再次放行后才打开：旧包过凌晨 4 点整天只读，先开会让学员看到空组却补不了。网页 [web#311](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/311) `6332635`：总览点开某一天此前一直看不到实际组数（组记录接口的 `to` 不含当天，页面按「当天到当天」取），改为从计划开始前一天取到今天，提前练、后来补的组都算。经 [#642](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/642) 换装，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51746447892) 成功，镜像 `sha-6a438b12d48fb35fc37cef13065ed354dd83ea78`；两入口 `/health` 各三次 200，线上入口 `assets/index-cRNJKOcH.js` 的 sha256 与本地构建一致（`74a69e6a…`），旧入口 404，浏览器打开 `/coach` 登录页正常。构建带 `VITE_API_BASE=''` 与两条国内安装链接（计数 2，`'/api'` 标记 0）。上线前在本机全新 Postgres 17 上用真接口走过静默完成、隔天补组、以后补、撤销，并在浏览器看过总览与编排。回退：重新部署镜像 `sha-e31c0e297667f5d98a5409f4c90dcc18e492f659`。线上真实教练账号未走查。Global 未上。
- **2026-12-25（网页 spec 137 自重实际重量写法，无迁移）** David 当天放行。[web#313](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/313) `2d7b06e`：学员不填重量就打勾的自重组，教练网页此前显示「—」，现在显示「自重」；加了负重写「自重+10」，各组不同写「自重+5/10」；计划工作台的摘要、展开的逐组格、历史栏、参照组按钮同一写法。只改显示，处方、配色、保存不变，后端代码与上一版相同。经 [#644](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/644) 换装，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51749425103) 成功，镜像 `sha-1d25bd056ac147a902434fa7e85afa22f396a434`；两入口 `/health` 各三次 200，24/24 文件与本地构建一致，线上入口 `assets/index-BbeMJcLZ.js`，旧入口 404，浏览器打开 `/coach` 登录页正常。构建带 `VITE_API_BASE=''` 与两条国内安装链接。回退：重新部署镜像 `sha-6a438b12d48fb35fc37cef13065ed354dd83ea78`。线上真实教练账号未走查。Global 未上。
- **2026-12-25（spec 097 动作节奏，国内 0113 已应用）** 迁移 `0113-plan-exercise-tempo.sql` 给 `plan_exercises` 加可空列 `tempo`（JSONB）和约束 `plan_exercises_tempo_check`；不回填、不改存量行。David 当天在 DMS 对国内生产库（实例 meetpr-rds-v01-staging，库 meetpr）执行并截图核对：执行前列 0，执行后列 1、约束 1、已有节奏 0。**勿重跑**。Global 未应用。代码 [#645](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/645) 合入 staging `4239d80`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51751080268) 成功，镜像 `sha-4239d80f41a19522f1702d0a86e15ff5b4bdf43b`；两入口 `/health` 各三次 200，新接口 `GET /coach/tempo-phases` 未登录回 401。教练网页 spec 138 尚未上线，线上还没有入口能填节奏；未用真实账号走查。回退重部署上一镜像 `sha-1d25bd056ac147a902434fa7e85afa22f396a434`，新列可留着。
- **2026-12-25（网页 spec 138 动作节奏上线，无新迁移）** David 当天放行。[web#315](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/315) `40eca8d`：名字带「节奏」「离心」「暂停」的动作旁多一个节奏框，教练填数字和每个数字对应的动作阶段，深蹲、卧推预先填好，硬拉留空由教练填；周格、复制、草稿、计划模板、表格导入都带上节奏。用到的后端 097 与迁移 0113 已在前一条上线。经 [#648](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/648) 换装，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51757556725) 成功，镜像 `sha-d6f94cf83c6c2737cc531e4eeb3bc4e19807497d`；两入口 `/health` 各三次 200，24/24 文件与本地构建一致，线上入口 `assets/index-soywbwbW.js`，两条安装链接都在。本机真后端走过填写、发布、旧网页草稿恢复、导入（识别结果用固定数据）、模板、英文与繁体；**未用线上真实账号走查**。已知小问题：英文界面阶段名在格子里显示不全。两端 App（spec 138）未做，学员先在教练备注第一行看到节奏。回退重部署 `sha-4239d80f41a19522f1702d0a86e15ff5b4bdf43b`，已填的节奏留在库里。
- **2026-12-25（自加动作视频上传 404 修复，无迁移）** 学员反馈自加动作的视频每条都传不上去。[#650](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/650) 合入 staging `e14f456`：`POST /uploads/initiate` 查归属时改为也认 `set_logs.plan_day_id`，此前只认计划动作，自加动作一律 404 `SET_LOG_NOT_FOUND`。[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51776055120) 成功，镜像 `sha-e14f456868515b0d9f4275b481a5372065f4f58f`；两入口 `/health` 各三次 200。已发布的 iOS、安卓包无需更新，学员对失败的视频点重试即可。**未用线上真实账号走查**，等反馈学员重试确认。回退重部署 `sha-d6f94cf83c6c2737cc531e4eeb3bc4e19807497d`。Global 未上。
- **2026-12-26（spec 098 练前热身，国内 0114 已应用）** 迁移 `0114-warmup-templates.sql` 新建两张空表 `warmup_templates`、`plan_day_warmups`，不改现有表、不回填。David 当天在 DMS 对国内生产库（实例 meetpr-rds-v01-staging，库 meetpr）执行并截图核对：执行前两张表都不存在，执行后表 2、模板 0、训练日 0。**勿重跑**。Global 未应用。代码 [#653](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/653) 合入 staging `24f364b`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51901138305) 成功，镜像 `sha-24f364be23bf116278e2a35ba7ed3b8c25b72d8c`；两入口 `/health` 各三次 200，新接口 `GET /warmup-templates` 未登录回 401，教练网页产物未变（入口仍是 `assets/index-soywbwbW.js`）。教练网页与两端 App（spec 139）尚未上线，线上还没有入口能建热身模板。教练端打开学员计划由 David 当天在线上确认正常。**学员端线上响应字段不变、生产日志仍未验**，等两端 App 验收或发布后补。 回退重部署上一镜像 `sha-e14f456868515b0d9f4275b481a5372065f4f58f`，两张表留着不删；回退期间教练若改了某天的计划，那天的热身记录会随旧训练日删除。
- **2026-12-26（网页 spec 139 练前热身上线，无新迁移）** David 当天放行，不等 iOS 1.0(56) 外测审核；安卓 CN32 已先发布。[web#317](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/317) `26b7d89`：教练在「模板」里存热身模板，标了深蹲族、卧推族、硬拉族或通用的，会自动带到还没练的对应训练日；单日卡里可以摘掉、手动加、调先后。用到的后端 098 与迁移 0114 已在前一条上线。经 [#656](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/656) 换装，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/51916884091) 成功，镜像 `sha-e61735042618a8e79ba5bef068e41b18dcce12cf`；两入口 `/health` 各三次 200，24/24 文件与本地构建一致，线上入口 `assets/index-DXsbOe4R.js`，两条安装链接都在，真浏览器打开 `/coach` 与邀请页无报错。**登录后的画面、学员端线上真账号、Safari / Firefox 未验**。回退重部署上一镜像 `sha-24f364be23bf116278e2a35ba7ed3b8c25b72d8c`，两张表留着不删；已建的模板和训练日热身都保留，重新上线后照常显示。Global 未上。
- **2026-12-27（spec 099 推荐返现，国内 0116 已应用，代码未部署）** 迁移 `0116-referral-rebate.sql` 给 `vip_orders` 加两列（`referral_discount_cents` 默认 0、`referral_percent_off` 可空），金额约束 `vip_orders_check` 换成包含推荐减免的 `vip_orders_amount_check`；新建四张空表 `referral_codes`、`referrals`、`referral_payouts`、`referral_rewards`；不回填。David 在 DMS 对国内生产库（实例 meetpr-rds-v01-staging，库 meetpr）执行：执行前核对旧约束名称与公式一致，执行后四张表都在、存量订单金额不符的 0 行。**勿重跑**。Global 未应用。0115 由未合并的 [#658](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/658) 占用，两者互不依赖。代码 [#662](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/662) 仍待放行，旧镜像不读新列，照常运行。
- **2026-12-27（spec 099 推荐返现上线，开关关闭，无新迁移）** David 看过本机文案版后当天放行。后端 [#662](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/662) 合入 staging `ff2f4cb`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52041131089) 成功；网页 [web#322](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/322) `a9a8453` 经 [#666](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/666) 换装，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52041938798) 成功，镜像 `sha-9533e944c7243c40e59b58a5d73f1e50eb911c4f`。两入口 `/health` 各三次 200，40/40 文件与仓内一致，线上入口 `assets/index-AFXlt8qD.js`，两条安装链接都在，真浏览器打开 `/coach` 与 `/referral` 无报错。`REFERRAL_ENABLED`、`VIP_KEEP_FREE_DAYS` 未设置，按默认关闭：`/public/referral` 返回 enabled=false，活动页显示「活动暂未开放」。不受开关控制的变化只有付款界面的有效期说法。**登录后的画面、真实付款、真实收款码与 OSS 上传、微信与抖音内置浏览器、网页注册的学员在 App 登录未验**。四个页面的电脑版布局、官网入口（meetpr-site#43）随后单独上。回退重部署上一镜像 `sha-e61735042618a8e79ba5bef068e41b18dcce12cf`，0116 的表和列留着不删；**已有推荐订单后不要回退到不认识推荐减免的镜像**。Global 未上。
- **2026-12-27（删除管理员读计划全文的接口 + 注册页写明计划归教练，无迁移）** David 当天放行。后端 [#668](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/668) `8e9fe51`：删掉 `GET /admin/plans/:id`，因为教练的计划内容除对应学员外任何人无权查看，包括我们；`/admin/plans`、`/admin/users/:id`、`/admin/overview` 的摘要不变。[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52043342241) 成功，镜像 `sha-8e9fe5156de843d33af6a2369094392f248d0d0e`。随后官网 [meetpr-site#44](https://github.com/tianpingdeng112233-cell/meetpr-site/pull/44) 的隐私政策先上线，教练注册页那行字 [web#325](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/325) `964e7e1` 经 [#669](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/669) `b077556` 换装上线，线上宽窄两档已核对。没有用真实管理员账号在线上验 404。Global 未上。**不要把这个接口加回来。**
- **2026-12-27（spec 099 推荐返现开关打开并对外上线，无新迁移）** 电脑版经 [#669](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/669) `b077556` 部署后，David 在国内 SAE 设 `REFERRAL_ENABLED=true`、`VIP_KEEP_FREE_DAYS=true`。同日 [#671](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/671) `121bee4`（http 跳 https）与 [#672](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/672) `107d93c`（换装 web `209a753`）一起[部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52051112937)成功，镜像 `sha-107d93c4b4a7f71e9efb805e70550b8f2419a3ca`。David 再设 `HTTP_REDIRECT_PORT=3080`，并在 SAE「应用访问设置」给公网 CLB 加 HTTP 80 → 容器 3080；443 与 3000 两条监听没改，生效前后两个入口都是 200。`http://app.meetpr.cn/*` 现在 301 到 https 同路径，David 用手机手打地址已能打开。**不要用 `FORCE_HTTPS` 代替它**，那会断掉走 3000 端口的旧 App。官网入口 [meetpr-site#43](https://github.com/tianpingdeng112233-cell/meetpr-site/pull/43) `dba9d71` 当天上线。真实付款已测：首购 8 折叠加优惠码、续费 9 折、返现入账、退款后返现作废。没验：后台「标记已打款」（首笔 2027-01-13 到期）、微信转发卡片、抖音内置浏览器。Global 未上。
- **2026-12-27（spec 099 后台「之后待发」与退款弹窗，无迁移）** David 当天定稿并放行。后端 [#674](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/674) `685b5a2`：`GET /admin/referral/rewards` 多返回 `laterCents`、`laterGroups`，本批金额、导出、标记已打款不变，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52054926597) 成功。网页 [web#329](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/329) `dbb6b4c` 经 [#675](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/675) 换装，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52055729906) 成功，镜像 `sha-9631bed0865be984bdf35fc36692ac00d7d8b339`。两入口 `/health` 各三次 200，33/33 文件与仓内一致，线上入口 `assets/index-DioZmtct.js`，`/coach` 与 `/referral` 打开无报错。**没验：线上管理员登录后的两处画面、真实收款码、真实订单标记退款**（本机造的数据在真浏览器走过）。回退重部署 `sha-107d93c4b4a7f71e9efb805e70550b8f2419a3ca`。Global 未上。
- **2026-12-28（spec 101 学员自己的组记录带上第几周第几练，无迁移）** David 当天放行。后端 [#679](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/679) `b717039`：学员查自己的全部组记录（`scope=all`）时，每条多三个可空字段 `plan_week_number`、`plan_day_number`、`plan_session_id`，解绑后和换教练前的训练日也有编号；`/me/intros` 多认一个键 `student_history_picker`。教练查学员、`scope=plan`、写组接口的响应不变。[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52245897905) 成功，镜像 `sha-b7170399ade7e86101e7bb8f362fe4c0ab6f4c79`；两入口 `/health` 各三次 200，两个相关接口未登录均 401。新字段在本机真 Postgres 上用虚构学员核对过（258 条全部有编号），线上真实账号未核对。App 端 [meetpr#632](https://github.com/tianpingdeng112233-cell/meetpr/pull/632)、[meetpr-rn#370](https://github.com/tianpingdeng112233-cell/meetpr-rn/pull/370) 随下一班包发，发出后不要回退到此前镜像，否则解绑学员的历史会丢编号（不影响数据）。
- **2026-12-28（spec 100 自己练，国内 0117 已应用；代码已上国内生产）** 迁移 `0117-self-train.sql` 新建七张表 `self_train_profiles`、`self_workouts`、`self_workout_exercises`、`self_train_exercises`、`self_workout_sets`、`self_train_days`、`self_pr_entries`，给当时的每个学员写一行 `training_mode = 'coached'`，不改现有表。David 当天放行，在 DMS 对国内生产库（实例 meetpr-rds-v01-staging，库 meetpr）执行并截图核对：执行前七张表都不存在；执行后表 7、`coached` 行数与学员数相等、其它模式 0、训练 0。**勿重跑**（重跑会把之后新注册、还没选模式且没有记录的学员标成「跟教练」）。Global 未应用。后端 [#680](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/680) 合入 staging `61e5b3f`，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52261449058) 成功，镜像 `sha-61e5b3f61dcc45c57dc90b5c7c8009641cd485fc`；两入口 `/health` 各三次 200，`/self-train/state`、`/self-train/workouts`、`PUT /self-train/mode` 未登录均 401（部署前 404）。意见反馈多认 `catalog` 一类。线上真实账号未走过。App 端 [meetpr#633](https://github.com/tianpingdeng112233-cell/meetpr/pull/633)、[meetpr-rn#371](https://github.com/tianpingdeng112233-cell/meetpr-rn/pull/371) 已合入主干，未切包；老版本 App 不受影响。
- **2026-12-28（spec 094 卡 B 已练完的训练日不再挡住没练的，无迁移）** David 当天选定。后端 [#689](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/689) `3384e9e`：学员计划详情的 `date_window.from` 一律等于计划开始日，响应形状不变。起因是一位学员前一练挪到 12/27 练完后，后面的训练一天都放不下。[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52272790294) 成功，镜像 `sha-3384e9eaf19a4d64a72f81de61286ce3396edcff`，`/health` 正常。回退用 `61e5b3f`。线上真实账号未核对。Global 未部署。
- **2026-12-28（spec 105 单项赛，国内 0119 已应用；后端与教练网页已上国内生产）** 迁移 `0119-single-lift-meet.sql` 给 `meet_results` 加 `event`、给 `student_onboarding_profiles` 加 `competition_event`，都是 NOT NULL 默认 `three_lift`，不改旧数据。David 当天放行，在 DMS 对国内生产库（实例 meetpr-rds-v01-staging，库 meetpr）执行：执行后列 2，两张表里不是 `three_lift` 的行都是 0。**勿重跑**。Global 未应用。后端 [#690](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/690) `b19fe67`：学员能存单项卧推、单项硬拉的比赛成绩，旧客户端不带 `event` 时照旧按三项、编辑单项时保留原项目；教练的 1RM 采纳提示改为同一周内几场取最高。[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52282005740) 成功，镜像 `sha-b19fe6795d9a0f633165d6bbe19c9d7ffbe4a397`（同一镜像因网络抖动重复部署了一次，run 52282194219，也成功）；两入口 `/health` 各三次 200，相关接口未登录均 401。网页 [web#333](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/333) 随 main `11b557a` 经 [#693](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/693) 换装，[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52284351165) 成功，镜像 `sha-72b4959e456226b1a0bc37b95acd0a562475c6b8`；40/40 文件与仓内一致，线上入口 `assets/index-P4uwtXt7.js`，两条安装链接都在，真浏览器打开无报错。单项赛不放进更新弹窗（David 当天定）。**线上登录后的画面、线上真实账号存取比赛成绩未核对**，本机真 PostgreSQL 与虚构学员走过全流程。两端 App（spec 142，meetpr#641、meetpr-rn#378）已合入，未切包。回退：网页用 `sha-b19fe679…`，后端用 `sha-c76fdde5…`，两列保留。
- **2026-12-28（spec 106 已读接口认更新号，无迁移）** 学员 App「这次更新」弹窗（App spec 144）用，David 当天定稿。后端 [#695](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/695) `c5459bd`：`PUT /me/intros/:key` 除三个旧键外认 `student_update_1` 到 `student_update_9999`，以后每版不用改后端；`GET`、旧键、其余键的 400 不变。[国内 SAE 部署](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/52287152615) 成功，镜像 `sha-c5459bd655e0e5b4ab8610d8806ccab5ddc3e965`；两入口 `/health` 各三次 200，该接口未登录 401，教练网页文件未变。新键写入只在 CI 和本机测过，线上真实账号未核对。回退用 `sha-72b4959e` 开头的上一版镜像，App 遇到 400 时本机仍算看过。Global 未部署。
