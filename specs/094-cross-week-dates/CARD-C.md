# 094 卡 C：介绍卡新增已读键 `student_date_calendar`

先读仓根 `CONTEXT.md`、`CLAUDE.md`。T1，无迁移（`user_intro_views.intro_key` 是 TEXT，没有枚举约束）。

两端 spec 143 把「拖动改日期」换成「长按弹出日历」，新介绍卡要让看过旧卡的人再看到一次，所以用新键。

- `src/routes/me.ts` 的 `PUT /me/intros/:key` 多认一个键 `student_date_calendar`；原有两个键照旧（老客户端在用），未知键仍回 400。`GET /me/intros` 不变。
- 测试加在现有 intros 用例旁边：新键 204、重复 204、出现在 `seen` 里、三个键互不影响、相近的未知键 400。先红后绿。
- 只跑相关测试文件（`--maxWorkers=2`）、`pnpm typecheck`、改动文件的 eslint 与 prettier。不 commit、不 push。
- 记录写进 `docs/journal/2026-12-28-094-C.md`，15 行以内。最终回复是完整报告：改动文件、红绿输出、没做的事。
