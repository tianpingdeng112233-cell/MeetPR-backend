# 2026-12-21 国内教练工作台交互性能修复

## 范围

David 已确认合并和部署。[网页 #281](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/281/files) 合入 main `062940b13befc2a7f2249476516764a7227a53f0`，保留 [#280](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/pull/280) 的支付宝二维码。基于国内 staging `0a698d15` 更新静态包，减少回复框拖动、菜单和切页时的重复计算，减少动作库屏幕外排版。无后端逻辑、配置、数据库和 Global 变更。

## 部署前验收

- [工作台测试和计时](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/blob/062940b/docs/journal/2026-12-21-048-interactions.md)、[动作库测试](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/blob/062940b/docs/journal/2026-12-21-005-catalog-perf.md)、[独立审查](https://github.com/tianpingdeng112233-cell/meetpr-plan-web/blob/062940b/docs/reviews/2026-12-21-coach-interactions.md)。合并后网页 150 个文件、2183 项测试通过，lint、繁体词典校验和生产构建通过，保留已有大分块告警。
- 从合并提交按 build-push-staging.yml 的同源基址和国内两条安装链接生成 24 份文件。入口 `index-B7gMbEcE.js`，SHA-256 `d3acb84b0f4b65906754d69a4ea736c1a9d78df9e225df9e508e012ce621fdf0`。核对同源标记和两条安装链接。
- Edge 159，1920 宽，模拟 16 位学员、4 周计划、500 条反馈和 500 条视频。国内构建复测回复框拖动、缩放、停靠、视频、草稿、引用、焦点，以及动作库键盘、滚动到底、排序、检索均通过。未使用真实学员数据。
- 发版核验覆盖国内域名和旧入口的 /health、/coach 及主包哈希，另逐字节比对国内域名全包，复测线上文件。回退候选为前一已验证的国内镜像，部署后补入台账。
- 后端 Node 22 的 typecheck、lint、format:check、build 通过。换包前的本机全量测试中，Supertest 有不同接口偶发 404，失败用例复测通过。换包后全量首轮 2745 通过、13 跳过，1 项优惠券接口断言收到 404。同一文件单跑 31/31 通过。保留原有断言，以仓内 CI 和镜像构建的全量结果复核。
