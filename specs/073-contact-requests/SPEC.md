# 官网上线与联系表单（site 001 / backend 073）

- 状态：Approved。David 2026-12-04 在官网定稿稿上说「定稿」，同日答完开工四问（4A：表单存库并发邮件到客服邮箱）。T2 / P1。两仓共用本文，各仓只做自己那一节。
- 先读各仓 CONTEXT、AGENTS、CLAUDE。本文用到的正典术语：VIP、试用。
- 为什么做：线上 meetpr.cn 还是 11/27 那张公司主体单页，写着「不涉及在线交易」，没有任何商品和价格。微信支付申请 Native（电脑扫码）、支付宝把电脑网站支付改成「已上线」，审核都要看到官网上「卖什么、多少钱」。官网是收费链路的前置。
- 视觉正典：`~/Projects/scratch/2026-12-02-official-site/页面稿-20261204/` 六页（`index.html`、`contact.html`、`privacy.html`、`privacy-en.html`、`terms.html`、`404.html`，双击能点通），手机宽度的样子以同目录 README 末三节和 `~/Projects/scratch/2026-12-03-coach-remaining/upm/ios2-*.png`（iPhone 17e 模拟器 Safari 实拍）为准。源码是同目录 `build.py` + `src/` + `tools/`，生成办法见该目录 `README.md`「重建顺序」。设计目录只读，不改不删，要用就复制进仓库。

## 已批准行为

**页面。** 六页的结构、文案、动画、配色、间距与定稿一比一：首页（首屏动画与口号「力量举带训，一站搞定」、三个卖点、学员 App 一节、定价三档、四步上手、常见问题、收尾）、联系我们、隐私政策、英文隐私政策、用户服务协议、404。宽 ≥1024 且高 ≥640 时一屏一节吸附；平板和手机照常滚动；手机宽度下三处工作台画面是缩略静态图，学员 App 一节照常播放。

**链接。** 「免费试用」「免费试用一个月」（顶栏、定价三张卡、收尾）全部指向 `https://app.meetpr.cn/coach`，不带档位参数（注册共识 3A）。「登录」「教练登录」指向 `https://app.meetpr.cn/coach/login`。在自助注册（另一份 spec）上线之前，`/coach` 仍是现在的内测教练申请页，这是已知的过渡状态，本 spec 不处理。站内路径：`/`、`/contact`、`/privacy`、`/privacy/en`、`/terms`，不存在的路径显示 404 页。

**协议正文只有一份。** 隐私政策、英文隐私政策、用户服务协议的正文逐字取自本仓 `privacy/index.html`、`privacy/en/index.html`、`terms/index.html`（meetpr.app 也用这三份），只换版式不改字。生成脚本直接读这三个文件，不再保留副本，以后改协议只改一处。

**联系表单。** 字段：称呼（必填，≤30）、联系方式（必填，手机号或微信号，≤60）、留言（选填，≤500，带计数）。提交成功显示定稿里的「已收到你的留言」状态；失败时按钮恢复可点，表单内容不丢，表单下方一行红字「提交没成功，请稍后再试」。页面上不写出客服邮箱。

**通知。** 每收到一条，给客服邮箱发一封邮件，正文有称呼、联系方式、留言、时间，客服照这个回复。发信失败只记日志，提交仍算成功。

## 跨仓 wire 契约（工程决定）

- **表**：`contact_requests`（id、kind、name、reach、message 可空、coach_user_id 可空、wechat 可空、requested_students 可空、created_at、handled_at 可空）。kind 本 spec 只用 `site_contact`；收费 spec 的「50 人以上」表单以 `vip_capacity` 复用这张表和下面的发信函数，本 spec 不做那条路由。迁移号开工时现场核实（0093 已被 072 占用）。只加表，不碰存量。
- **接口**：`POST /public/contact-requests`，body `{name, reach, message?}`，按上面的长度校验，前后空白去掉后为空算缺失，422 `VALIDATION_FAILED`；成功 201 `{ok:true}`。同一 IP 每小时 5 次，超过 429。不需要登录。
- **跨域**：这条路由允许 `https://meetpr.cn`、`https://www.meetpr.cn` 跨域 POST（预检放行 `content-type`），不改其它路由的跨域策略。
- **发信**：沿用 `src/services/mail.ts` 现有通道。收件地址读新环境变量 `CONTACT_NOTIFY_EMAIL`，值不入仓（上线时由 David 在 SAE 配成 support@meetpr.cn）；没配时只存库不发信，启动不报错。
- **站点构建**：设计源码（`build.py`、`src/`、需要的 `tools/`）复制进本仓 `cn/`，产物出到 `cn/dist/` 并提交，部署就是把 `cn/dist/` 整个换到服务器站点根目录。产物里图片、视频、字体、脚本、样式是单独的文件，文件名带内容哈希；HTML 不再内嵌 base64 大图（≤4KB 的小图标除外）。首页里给动画用的界面快照（`app-doc.html`、`import-snap.html`、`track-snap.html`）可以作为单独文件按需加载。每页一个目录加 `index.html`（`/contact/index.html` 等），这样不改 nginx 也能用无扩展名的路径。表单提交地址、试用和登录地址集中在 `build.py` 顶部常量。

## 各仓要点

**后端（073）。** 以上表、接口、跨域、发信。路由挂在现有 `/public` 下，不受任何功能开关影响。日志不打表单内容。

**官网仓（site 001）。**
- 按「站点构建」把定稿搬进仓库，产物和定稿逐屏对得上（见验收）。
- 修掉英文隐私政策在 390 宽下的横向溢出（内容宽 465，定稿就有）。
- 联系表单接 `POST https://app.meetpr.cn/public/contact-requests`，成功、失败、提交中三个状态按上面的行为；提交中按钮防连点。
- `_config.yml` 继续把 `cn/` 排除在 GitHub Pages 之外；`README.md`「meetpr.cn」一节改成新的目录映射和部署办法（含删掉 macOS 打包带的 `._*` 文件）。
- 不动根目录的 `index.html`、`privacy/`、`terms/`（meetpr.app 在用）。

## 验收清单

- [ ] 1440×900 与 390 宽下，六页逐屏和定稿 `页面稿-20261204/` 并排比对一致（结构、文案、配色、间距、字体）；首屏动画一圈约 21 秒、卖点一动画、卖点三 MacBook、学员 App 动画、四步上手动画、吸附滚动都在。
- [ ] iPhone 17e 模拟器 Safari 打开新站：首屏、卖点一、卖点三是缩略静态图，和 `upm/ios2-*.png` 一致；学员 App 一节在播；六页都没有横向滚动（含英文隐私政策）。
- [ ] 所有「免费试用」跳到 `https://app.meetpr.cn/coach`，「登录」「教练登录」跳到 `https://app.meetpr.cn/coach/login`；`/contact`、`/privacy`、`/privacy/en`、`/terms` 都能直接打开，乱写的路径显示 404 页。
- [ ] 三份协议页的正文与本仓根目录对应文件逐字一致（脚本比对去标签后的文字）。
- [ ] 在新站提交联系表单：库里多一行 `site_contact`，客服邮箱收到一封带称呼、联系方式、留言的邮件；缺称呼或联系方式时就地报错不提交；断网或接口报错时显示红字、内容不丢；同一 IP 一小时第 6 次被拒。
- [ ] 首页首次加载传输总量明显小于定稿单文件（约 10MB），HTML 本身不超过 300KB；没有脚本报错。
- [ ] 部署后 `https://meetpr.cn` 与 `https://www.meetpr.cn` 返回新首页，页脚备案号「浙ICP备2026105140号-1」可点；旧站已备份。
- [ ] 后端：别的来源跨域被拒；不登录能提交；`CONTACT_NOTIFY_EMAIL` 没配时提交仍成功、只存库；迁移在带存量数据的库上跑过。

验收由主持方按本清单逐项收货，浏览器和模拟器亲眼看；实装方不得自定验收范围。

## 测试 seam

- backend：supertest 打 `POST /public/contact-requests`（校验、限频、跨域预检、发信失败不影响 201、没配收件地址只存库）；发信函数注入假 `fetchImpl`。迁移用带存量行的库单独验。
- site：不引入测试框架。`cn/` 下加一个检查脚本（Python 标准库或 Playwright，二选一写进 JOURNAL），跑：协议正文与根目录文件逐字比对、产物内链接全部可达、1440 与 390 两种宽度无横向溢出无脚本报错、每页截图存到 JOURNAL 的证据目录。和定稿的逐屏比对用截图并排，主持方收货时亲眼看。

## 卡与边界

两张卡，按仓分：A 后端（073）先做；B 官网仓（site 001）可以并行，表单联调等 A 上 staging。都是 T2：PR 等 David「放行」，不自合。上线顺序：后端迁移与部署、配 `CONTACT_NOTIFY_EMAIL` → 官网部署到轻量服务器（先备份旧站）→ 线上核对。部署两边都要 David 批准。

## Out of Scope

首屏口号字号、卖点一第四条改「追踪与预警」（David 未回，按定稿不动）；动画快照里数字不是 Archivo；注册页、登录页本身（自助注册 spec）；「50 人以上」表单的路由与界面（收费 spec）；联系留言的管理后台页面；协议正文修订（含「注销后再注册不给试用」那句，归自助注册 spec）；meetpr.app 海外站；英文版官网；SEO 与统计脚本。
