# 2026-12-21 国内教练工作台交互性能修复

## 范围

David 已确认合并和部署。[网页 #281](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/281/files) 合入 main `062940b13befc2a7f2249476516764a7227a53f0`，保留 [#280](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/280) 的支付宝二维码。基于国内 staging `0a698d15` 更新静态包，减少回复框拖动、菜单和切页时的重复计算，减少动作库屏幕外排版。无后端逻辑、配置、数据库和 Global 变更。

## 部署前验收

- [工作台测试和计时](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/blob/062940b/docs/journal/2026-12-21-048-interactions.md)、[动作库测试](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/blob/062940b/docs/journal/2026-12-21-005-catalog-perf.md)、[独立审查](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/blob/062940b/docs/reviews/2026-12-21-coach-interactions.md)。合并后网页 150 个文件、2183 项测试通过，lint、繁体词典校验和生产构建通过，保留已有大分块告警。
- 从合并提交按 build-push-staging.yml 的同源基址和国内两条安装链接生成 24 份文件。入口 `index-B7gMbEcE.js`，SHA-256 `d3acb84b0f4b65906754d69a4ea736c1a9d78df9e225df9e508e012ce621fdf0`。核对同源标记和两条安装链接。
- Edge 159，1920 宽，模拟 16 位学员、4 周计划、500 条反馈和 500 条视频。国内构建复测回复框拖动、缩放、停靠、视频、草稿、引用、焦点，以及动作库键盘、滚动到底、排序、检索均通过。未使用真实学员数据。
- 发版核验覆盖国内域名和旧入口的 /health、/coach 及主包哈希，另逐字节比对国内域名全包，复测线上文件。回退候选为前一已验证的国内镜像，部署后补入台账。
- 后端 Node 22 的 typecheck、lint、format:check、build 通过。换包前的本机全量测试中，Supertest 有不同接口偶发 404，失败用例复测通过。换包后全量首轮 2745 通过、13 跳过，1 项优惠券接口断言收到 404。同一文件单跑 31/31 通过。保留原有断言，以仓内 CI 和镜像构建的全量结果复核。

## 上线验收

- [#587](https://github.com/tianpingdeng112233-cell/MeetPR-backend/pull/587/files) 在 [标准 CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50747117682) 通过后合入 staging `35885d5`。本机 Node 22 复跑全量，7 个 worker，允许失败项重试一次，2746 通过、13 原有跳过。仓内 CI 和镜像验证均使用原始测试命令。
- #588 仅新增上次部署的两行台账，触发工作流自动取消前次构建，两个提交的 web 树均为 `67fc0249e6b92fe3737a75b789aaf4a701cd03a5`。指定最终镜像 `sha-807740005ee4b12c0ef452f296f198f2882c35ac`，对应 [CI](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50747952615)、[镜像检查和 ACR 推送](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50747950772) 均通过。相对前一已部署镜像 `0a698d15` 只有网页和文档变化，无新迁移。
- SAE 首次请求连接重置，未收到变更单号。复核两入口各三次均为前一版后，用同一 SHA [重试成功](https://github.com/tianpingdeng112233-cell/MeetPR-backend/actions/runs/50748798363/attempts/2)。07:12 UTC 国内域名和旧 HTTP 入口各查三次，/coach 的 HTML 和入口脚本均匹配本次构建，/health 均返回 200。国内站下载 24/24 份文件逐字节相同。
- 使用两次从线上回读并比对的静态包，在 Edge 159 以相同的模拟数据交替各跑三轮。1920 宽，16 位学员、4 周计划、500 条反馈、500 条视频和 1282 个动作。未测真实账号、网络响应或扩展。起拖按指针按下到把手首次移动计，按钮和导航按按下到第二次动画帧回调计。下表为各轮中位数，单位毫秒，前后分别为 `0a698d15` 和 `8077400`。原速使用比对一致的本地候选包，降速使用线上回读包。

| 操作       | 原速       | CPU 降速 4 倍 |
| ---------- | ---------- | ------------- |
| 回复框起拖 | 11.9 → 8.1 | 44.7 → 14.5   |
| 星期菜单   | 38 → 33    | 86 → 33       |
| 总览       | 37 → 33    | 175 → 84      |
| 动作库     | 54 → 31    | 190 → 77      |
| 追踪       | 33 → 32    | 48 → 36       |
| 返回工作台 | 40 → 34    | 64 → 64       |

降速时拖动期间长任务中位数从 28 次降到 0，三次均到达目标。原速两版均无拖动长任务。线上回读包完成回复框移动、停靠、缩放、草稿和引用、焦点、视频及动作库键盘、滚动到底、排序和搜索复测。前版及本次部署镜像见[台账](../../db/MIGRATIONS-APPLIED.md)。
