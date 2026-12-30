# /events v2 增量契约

旧事件和信封兼容，新增 workout_log_start.source=training，onboarding_step.step_name=basics|background|lifts|supplement，progress_viewed.tab=intensity，其他沿用既有字段。真实发生时间。新增事件 name=student_action、schema_version=2，props 平铺，action 必填。按下列各行发送，各字段默认可省略，冒号后的枚举只可取其中之一。禁止 null、空串、任意 token 或正文。*_id 只用 UUID，不是 UUID 则省略。标有 ! 为必填。次数、毫秒和秒、序号为非负整数，offset_min 为本地 UTC 偏移分钟（可负），is_* 为 bool。

通用可选上下文 plan_day_id plan_exercise_id exercise_id set_id set_log_id set_index operation_id offset_min。set_id 为计划组，operation_id 为一次有效操作随机生成。训练、录像、留言和分享能传时带上上下文，勿传账号。按行 action 后为该类允许的附加字段。

    login method!:phone|email
    register method!:phone|email
    field_edit field!:weight|reps|rpe|rir|duration|sets|result|other source!:coach|calculated|student|inherited|restored|copied|unknown direction!:up|down|same|filled|cleared|changed|unknown count! is_reverted is_corrected
    completion method!:single|exercise|all|partial_all|silent|backfill|unknown affected!
    set_result method!:single|exercise|all|partial_all|silent|backfill|unknown outcome:completed|failed|cleared is_corrected
    fill direction!:up|down affected! field:weight|reps|rpe|rir|duration|sets|result|other
    timer stage!:guide|open|start|add|subtract|elapsed|stop|workout_end|setting kind:main|accessory|unknown preset_sec start_sec delta_sec setting:duration|sound|vibration is_enabled
    camera stage!:open|ready|start|flip|flip_failed|permission|interrupted|failed|exit lens:front|back duration_ms
    trim stage!:confirm|exit|failed source!:camera|album edge:none|start|end|both count is_reverted removed:none|lt5|5_15|15_30|gte30
    album stage!:saved|denied|failed
    delivery stage!:confirm|linked|retry|removed|replaced|failed send_id! attachment_id source:camera|album fps:30|60|other|unknown
    feedback stage!:shown|click|opened|failed|visible_2s|marker|displayed|display_failed|dwell kind!:text|video|marker|annotation entry!:coach|replay feedback_id marker_id attachment_id open_id! duration_ms
    review stage!:shown|open entry!:reward|dock
    message stage!:shown|open|exit|confirm|accepted|failed|retry|selected|coverage kind!:note|chat|share phase:before|during|after|unknown message_id client_id visit_id coverage:all|partial|none|no_records|load_failed attachment:none|included|pending|failed is_logged total visible

completion 每次操作一次，set_result 每个结果一条（首次 method 不被后续修正覆盖），批量 operation_id 相同。计时器、相机每次会话复用 operation_id，start 开录与主动结果记 offset_min。delivery.confirm 每片一次，linked 持久上传回执取 attachment_id、set_log_id、同 send_id，自动重试不产生 confirm。album 不带任何上下文。feedback 一次打开同一 open_id，主动看文字用 opened，打点用 marker，图显示用 displayed。message 选组复用 visit_id；成功回执带 message_id 或业务 client_id。缺证据留未知，不生成业务假值。

delivery 的 `source` 与 `fps` 只在 `confirm` 上发。

登录和注册的 props 只允许 action 和 method，两者均必填。不得携带通用上下文、手机号、邮箱地址、验证码或其他字段。多带字段会丢弃该条，同批合规事件照常入库。

工作台 web 专用 coach_action v2 及官网公开匿名端点单列，服务端不接受跨用途混报。

coach_action 为已同意的教练专用，schema_version=2，platform=web，身份只能从 JWT 取。props 必填 action 和 stage，枚举与可选字段如下。

    action ready|invite_copy|plan_start|import|modify|undo|autosave|recover|publish|abandon|progress|incomplete|video|feedback|limit
    stage click|success|failed|blocked|retry|exit|first_frame|shown
    source blank|template|copy|excel|existing|unknown
    kind text|marker|annotation
    UUID operation_id plan_id student_id attachment_id
    非负整数 active_ms unmatched incomplete changes repeated undos

公开页 /events/site 仅 {name:visit|trial,build:发布版}（无凭证、无 referrer），只写 UTC 日汇总，不重试。公开邀请打开和安装沿用原有 web 事件，无授权头，服务端强制剥离账号。新客户端必须核实本版同意后才创建行为。工作台登录、注册均手动勾选本版同意后方可进入，已登录缺证的用户也先同意。

已登录的新版移动客户端在 /events 与 /events/feedback 发送 X-MeetPR-Event-Auth: required。缺少有效身份返回 401，原渠道不变，不把签名批次降为匿名。旧版无头 v1 仍按旧协议。填充引起的 field_edit 与 fill 用同一个 operation_id。无 set_log_id 的发送确认使用 plan_exercise_id + set_index，自加动作用 plan_day_id + exercise_id + set_index。无法核对目标一律未知。
