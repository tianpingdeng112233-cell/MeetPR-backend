# 2026-12-21 导入时星期认不出改成问教练（spec 089 / 055）

## 范围

T1 / P1，按仓规 CI 绿后自合并部署。后端 [#600](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/600/files) 合入 staging `3b10c81`（`/coach/plan-imports/:id/weeks` 新增可选 `partial_weekdays`，不带时行为不变，无迁移）。网页 [#288](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/288/files) 合入 main `838dcf0`，本次换装其构建产物。

教练看到的变化：表格里某一天写的是「周末」「机动」这类不指向具体某一天的写法，或两天写了同一个星期，识别完成页不再显示「这一周没读懂」，而是出一张问题卡：一句问话、原表位置（页名、周、格子，可复制）、可滚动的只读原表、可选的星期。同一种写法答一次，套用到所有这样写的周；没答完不能创建草稿。

## 上线前验证

- 后端：`pnpm test` 2769 条通过；把现有 grounding / 1028f 回归在带开关、不带开关下各跑一次，结果一致。
- 真 `deepseek-chat` 跑「DAY4 周末」合成样表：带开关四周成功（星期 `[0,1,3,null]`，动作 8/7/7/7，标签与格子正确），不带开关四周 `BAD_OUTPUT`，与改动前一致。
- 网页：变基到 main 后 `npm test` 2243 条通过，`tsc --noEmit`、`vite build` 通过。
- 本机端到端（隔离库 + 本分支后端 + 本分支网页 + 真 DeepSeek）：上传合成样表 → 识别 4 周 → 出现「表里的 DAY4 周末 是星期几？」→ 选周六 → 创建草稿，编辑器里 DAY4 落在周六，动作完整。
- 构建命令带 `VITE_API_BASE=''` 与两条国内安装链接；`'/api'` 前缀 0 处，两条安装链接都在。

## 上线验收

部署后补记。
