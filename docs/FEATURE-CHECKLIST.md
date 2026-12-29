# CrewBot 功能清单

> 正本=全库唯一功能状态真相源。行翻转必须带证据锚（测试文件/commit/Release 标签）。
> 图例：✔ 已实现且测试层已验 / ◆ 实现了没验（真机·真实模型·公网·真实数据）/ 🗑 砍除（业主裁决）/ ⬜ 未做（待立项）。
> 本轮从 829aa65 施工。环境、复验命令和设备边界见[交付记录](DELIVERY.md)。

## A. 核心链路（裁决 1/2/3 落地）

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| A1 | 续跑按裁决1（默认续跑；依赖卡点等待；确认完成不重做；步进依赖） | ✔ | test/core.test.mjs + test/restart-acceptance.mjs（四情形全过，rc.1 起） |
| A2 | 工单正本账（六态枚举；受理≠执行；追问挂 followup 链；handoff/batch 关联） | ✔ | src/ledger.mjs TICKET_STATES + test/ledger-unify.test.mjs |
| A3 | 重做按裁决2（按动作 effect 分类：read 可重放/写入 verify_first/命令外发 never_auto；结果不明冻结） | ✔ | src/crew/actions.mjs + test/approval-lifecycle.test.mjs「一次性动作结果不明」用例 |
| A4 | 审批闸（一次一用；结果不明先冻结批准；撤销即时生效；TTL 分档 写1h/命令外发删5min；四态终态卡驻留） | ✔ | test/approval-lifecycle.test.mjs + test/standing-scope.test.mjs + test/approval-reason.test.mjs（rc.2/3） |
| A5 | 工具注册表 16 项，含创建例程、电脑操作及 5 个浏览器动作 | ✔ | [权限分类](TOOLS.md)、test/action-class.test.mjs、[桌面实测](DESKTOP.md) |
| A6 | Bot 管理（增改删[删岗拒绝语义+requestId 幂等]、五配置页[工具/技能/记忆/自动化/分析]、title/avatar/visibility） | ✔ | test/crew-collab.test.mjs + test/tickets-ui.test.mjs + rc.4 |
| A7 | 群聊（建群/点名四类/@所有人/在等谁答复/带草稿转交/首条消息起群名/群聊须知） | ✔ | test/crew-collab.test.mjs + test/ui-fixture.test.mjs + rc.4 |
| A8 | 定时例程（15–10080 分钟、暂停默认、触发记录、受阻事件） | ✔ | test/routine-runs.test.mjs + public/routines 页 |
| A9 | 记忆（岗位记忆 CRUD+加密封存+sendToModel 闸；群共享记忆路由；长对话压缩+纪要注入） | ✔ | test/crew-collab.test.mjs + src/crew/memory.mjs（W3 起） |
| A10 | 审计与观测（crew_events 事件链、/api/tickets 分析面、metrics 页、诊断包导出） | ✔ | test/metrics.test.mjs + public/work 页 |
| A11 | 看门狗（心跳 60s 超时回收、runtime_owner 锁、双进程只一活、伴生心跳表） | ✔ | test/watchdog-standalone.test.mjs + restart-acceptance 情形4 |
| A12 | 读回核验，必须交文件的工单缺件时不得结案，下载最大 64 MiB | ✔ | test/crew-artifact.test.mjs、test/artifact-download.test.mjs、[实物](evidence/meeting.txt)、[丢失受理响应后原单找回与覆盖后下载](evidence/overnight/result.json) |
| A13 | 备份恢复（snapshot backup/restore 全实例+确认闸；恢复不重跑） | ✔ | test/crewbot-snapshot.test.mjs + http-smoke |
| A14 | DS Bot 搬家导入（dry-run 默认+冲突留人零覆盖） | ✔ | test 内导入器用例 + docs/IMPORT-DSBOT.md；**真实数据导入 ◆** |
| A15 | 无 DSH 可独立启动。可选 RC2 Web 插件及隔离 Linux 文本岗位 | ✔ | test/dsh-optional.test.mjs、[宿主实测](DSH.md) |

## B. 手机与语音

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| B1 | Android 0.2.0-rc.6 配对、Keystore、同源下载、麦克风权限、后台服务 | ◆ | [Android 10 与 15 模拟器安装、休眠恢复、旧版 WebView 与不受信证书拒绝](DELIVERY.md#android-模拟器实测)，[签名验证及真机复验](../mobile/BUILD.md) |
| B2 | 加密中继（X25519+ChaCha20-Poly1305、配对、限值、密封推送信箱） | ✔ | test/relay.test.mjs + relay/README.md；**公网部署 ◆** |
| B3 | 审批独立提醒，例程和普通消息遵循岗位开关。Android 直连还可提醒私聊回复和例程受阻 | ◆ | test/notify-push.test.mjs、mobile/checks/notifications.mjs。系统通知栏待真机验证 |
| B4 | 独立手机导航、会话、审批卡、交办和文件领取 | ✔ | [触摸视口实测](UI.md)，真机 ◆ |
| B5 | 断线（自动重连退避 1–60s、45s 停滞看门狗、未送达退回+同编号重发、重启找回会话/草稿/发送账/上次会话） | ✔ | test/sse.test.mjs + test/outbox-ledger.test.mjs（rc.3/4） |
| B6 | 发送记账（四步账 prepared→queued→sent→delivered；no_ack/失败分态；重发同编号幂等） | ✔ | test/outbox-ledger.test.mjs |
| B7 | 语音转写、手工纠错、打断与续播、交办、过期后重新提审、回执和挂断纪要 | ◆ | [本机语音实测](VOICE.md)、test/voice.test.mjs。云端供应商及真人麦克风未验 |

## C. 界面与流程

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| C1 | 侧栏联系人式+新聊天三入口 | ✔ | index.html + test/ui-fixture.test.mjs |
| C2 | 点名/在等谁答复/带草稿去找另一位 | ✔ | test/crew-collab.test.mjs（rc.4 增强：每消息下拉） |
| C3 | 审批卡聊天流内三按钮+四态终态驻留+卡面按动作目标+查看命令 | ✔ | test/crew-work-ui.test.mjs（rc.3/4） |
| C4 | 活动标记按动作细分+typing+8 秒结算+受阻起始时刻+侧栏圆点+每 Bot 通知开关 | ✔ | test/ui-fixture.test.mjs（rc.3/4） |
| C5 | 结果同线程流式+附件下载+通知展开已读 | ✔ | test/sse.test.mjs + test/notify-push.test.mjs |
| C6 | 岗位页五分页（工具/技能/记忆/自动化/分析） | ✔ | test/static-pages.test.mjs（rc.4） |
| C7 | 桌面和移动布局、命令面板、键盘及辅助树 | ✔ | [27 个视图与 81 张截图](UI.md)。Grok 手机原版逐屏比对未验 |

## D. 传输与通道

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| D1 | SSE 主动推（since 补缺、45s 停滞看门狗、退避 1–60s、心跳 15s） | ✔ | test/sse.test.mjs（rc.3/4） |
| D2 | 草稿/发送记录/已读游标/登录态/上次会话 本机持久 | ✔ | test/static-pages.test.mjs + test/ui-fixture.test.mjs（rc.3/4） |

## E. 可选模块

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| E1 | 分析解码包（类型识别/媒体魔数探测/三档结论/取证界面只读） | ✔ | test/analyze-media.test.mjs（W6 起） |
| E2 | DeepSeek 联网搜索（对话内原生注入+独立工具 DeepSeek 后端） | ✔ | test/search-deepseek.test.mjs；**真端点 ◆（等 key）** |
| E3 | 语音消息（按住说话→ASR→文字消息） | ⬜ 未立项（通话线 B7 交付后评估） | — |

## M. 全局红线（每项验收隐含）

| # | 项 | 标准 |
|---|---|---|
| M1 | 隔离 | 不纳入专有设计资产和竞品原始材料。开源复用保留版本、来源及许可。 |
| M2 | 密钥 | 密钥只走环境变量引用（keyEnv），零落仓零进日志（tools-registry/webhooks 用例为锚） |
| M3 | 许可 | 以 LICENSE 的 MITNC-1.0 为准。根 package.json 的历史 MIT 字段未同步，插件包指向 LICENSE。 |
| M4 | 零依赖 | 根包零 npm 依赖（package.json 无 dependencies；解包即跑） |
| M5 | 候选版口径 | 真机/真实模型/公网/真实数据导入未验=候选版，不称生产可用 |

## T. 工程复用与集成

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| T1 | 按岗位隔离，加密版本、来源、纠正和恢复。设备连原主机访问同一本账 | ◆ | test/crew-collab.test.mjs、[记忆操作](UI.md)。不同主机不自动复制个人记忆 |
| T2 | 自然语言创建暂停例程，检查并批准后由用户另行启用 | ✔ | test/crew-collab.test.mjs T2、test/routine-runs.test.mjs |
| T3 | Tobs 与宿主 IM 接口接入 Slack、Discord、飞书、QQ、微信 | ◆ | [绑定和恢复](IM.md)。已实装与移除官方提供方，检查掉线、换号、回执不明，未登录平台 |
| T4 | Tobs Bot Network 信任、接单、20 MiB 随单文件、领取与断点续传、核对后交付、去重和撤权 | ◆ | integrations/tobs/network.test.mjs。[隔离容器文件](evidence/isolated-files.txt)及[真实推理与复核](evidence/isolated-model.txt)已验，物理双机、Tailnet 和 Connect 未验 |
| T5 | 总管查看全员状态、用量和任务，区分文字与文件 | ✔ | public/overview.js、[浏览器实测](UI.md) |
| T6 | 名称、称谓、可见性和自选头像。未引入像素体系 | ◆ | public/bots.js。未实现头像描述生成。已参考 Juscite 浅色规范，未分发其素材 |
| T7 | DSH RC2 Web 安装、具名注册、鉴权、交办、查单、禁用和移除 | ✔ | [宿主测试](DSH.md)、[本地模型](LOCAL-MODEL.md)。未改动 Juscite |
| T8 | 写入后遇到模型连接失败时同单恢复，已发送但丢失回执时不自动重发 | ✔ | test/model-reconnect.test.mjs |
| T9 | 登录后启动、服务异常重启、查看状态与关闭 | ◆ | [Windows 启动](WINDOWS.md)，CI 在临时目录实际运行登录启动项。用户注销、重登和系统重启未验 |
