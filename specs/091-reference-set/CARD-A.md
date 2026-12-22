# 091 卡 A · 参照组后端契约

先读仓内 `CLAUDE.md`、`CONTEXT.md`（顶组、退让组、参照组），再读同目录 `SPEC.md`。§2 是契约，§4 是验收清单，§6 是测试 seam。相关旧文：`specs/088-top-set-drop/SPEC.md`、`specs/128-independent-targets/SPEC.md`。

## 目标

教练能指定「%」「−kg」参照计划里的哪一组；变式的 %1RM / %e1RM 能指定按哪个主项算。老客户端看得懂、算不错、也冲不掉。

## 文件范围

`db/migrations/`（一个新文件）、`src/db/types.ts`、`src/routes/plans/{schemas,intensity,serialization,target-compatibility,templates,index}.ts`，以及其它调用 `toPlanSet` / `toPlanExercise` / `supportsTargets` 的读取路径（开工先全仓找出来，列进 JOURNAL）。对应测试。

## 注意

- `supportsTargets` 现在是 `=== '2'`，不改的话发 3 的客户端会被当成老客户端。
- `set_logs.set_index` 是处方按 `set_number` 排序后的位置（从 0 起），`ref_set_number` 是 `set_number`。
- §2.5 的提示行需要动作名，只在计划里确有参照、且是老客户端读取时才查。
- pending-revision 快照原样存编辑器内容，别改坏它的往返；只加保护判断。
- 不碰 `src/services/plan-import/`，那边有别的会话在改。
- 迁移只写文件，不连任何线上库。

## 交付

- 先红后绿；跑 lint、typecheck、test、build。沙箱跑不了的写明原因，由我在沙箱外补跑。机器内存紧，全量测试限制并发，不要同时跑两份。
- 不 commit、不 push、不开 PR、不部署。
- 红绿对照、命令结果、找到的读取路径写进 `docs/journal/2026-12-22-091-A.md`。
- 回合结束作业就终止，最后一条回复必须是完整报告：改了哪些文件、红绿对照、命令结果、没做到或拿不准的地方。
