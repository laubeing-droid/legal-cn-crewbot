# CrewBot 功能正本清单（验收基线 v1，2026-12-03 立）

> 正本=全库唯一功能状态真相源。行翻转必须带证据锚（测试文件/commit/Release 标签）。
> 图例：✔ 已实现且测试层已验 / ◆ 实现了没验（真机·真实模型·公网·真实数据）/ 🗑 砍除（业主裁决）/ ⬜ 未做（待立项）。
> 基线：v0.2.0-rc.4（main=tag=3eab56b）。验收总口径见 docs/ACCEPTANCE.md；真机/真实模型/公网/DS Bot 真实导入四项=候选版未验项。

## A. 核心链路（裁决 1/2/3 落地）

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| A1 | 续跑按裁决1（默认续跑；依赖卡点等待；确认完成不重做；步进依赖） | ✔ | test/core.test.mjs + test/restart-acceptance.mjs（四情形全过，rc.1 起） |
| A2 | 工单正本账（六态枚举；受理≠执行；追问挂 followup 链；handoff/batch 关联） | ✔ | src/ledger.mjs TICKET_STATES + test/ledger-unify.test.mjs |
| A3 | 重做按裁决2（按动作 effect 分类：read 可重放/写入 verify_first/命令外发 never_auto；结果不明冻结） | ✔ | src/crew/actions.mjs + test/approval-lifecycle.test.mjs「一次性动作结果不明」用例 |
| A4 | 审批闸（一次一用；结果不明先冻结批准；撤销即时生效；TTL 分档 写1h/命令外发删5min；四态终态卡驻留） | ✔ | test/approval-lifecycle.test.mjs + test/standing-scope.test.mjs + test/approval-reason.test.mjs（rc.2/3） |
| A5 | 工具注册表 14 动作（读5/写2/命令1+网页3/外发2/删1；白名单+逐审；浏览器 CDP 可读正文） | ✔ | test/tools-registry.test.mjs + test/browser-read.test.mjs（rc.4） |
| A6 | Bot 管理（增改删[删岗拒绝语义+requestId 幂等]、五配置页[工具/技能/记忆/自动化/分析]、title/avatar/visibility） | ✔ | test/crew-collab.test.mjs + test/tickets-ui.test.mjs + rc.4 |
| A7 | 群聊（建群/点名四类/@所有人/在等谁答复/带草稿转交/首条消息起群名/群聊须知） | ✔ | test/crew-collab.test.mjs + test/ui-fixture.test.mjs + rc.4 |
| A8 | 定时例程（15–10080 分钟、暂停默认、触发记录、受阻事件） | ✔ | test/routine-runs.test.mjs + public/routines 页 |
| A9 | 记忆（岗位记忆 CRUD+加密封存+sendToModel 闸；群共享记忆路由；长对话压缩+纪要注入） | ✔ | test/crew-collab.test.mjs + src/crew/memory.mjs（W3 起） |
| A10 | 审计与观测（crew_events 事件链、/api/tickets 分析面、metrics 页、诊断包导出） | ✔ | test/metrics.test.mjs + public/work 页 |
| A11 | 看门狗（心跳 60s 超时回收、runtime_owner 锁、双进程只一活、伴生心跳表） | ✔ | test/watchdog-standalone.test.mjs + restart-acceptance 情形4 |
| A12 | 成果拿得走（产物读回核验+SHA-256、下载 ≤64KiB 文本/超限流式 64MiB 上限） | ✔ | test/artifact-download.test.mjs（rc.3/4） |
| A13 | 备份恢复（snapshot backup/restore 全实例+确认闸；恢复不重跑） | ✔ | test/crewbot-snapshot.test.mjs + http-smoke |
| A14 | DS Bot 搬家导入（dry-run 默认+冲突留人零覆盖） | ✔ | test 内导入器用例 + docs/IMPORT-DSBOT.md；**真实数据导入 ◆** |
| A15 | DSH 可选接入（不装也能用） | ✔ | test/dsh-optional.test.mjs |

## B. 手机（安卓壳=薄 WebView；语音通话）

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| B1 | 安卓薄壳（配对/深链/下载/断网重连/麦克风权限桥） | ✔ | mobile/ + test/voice-ui.test.mjs；**真机 ◆** |
| B2 | 加密中继（X25519+ChaCha20-Poly1305、配对、限值、密封推送信箱） | ✔ | test/relay.test.mjs + relay/README.md；**公网部署 ◆** |
| B3 | 通知（浏览器通知+点跳回+展开已读+去重 256；中继推送 skip 如实落账） | ✔ | test/notify-push.test.mjs；**壳系统通知 ⬜ 待立项** |
| B4 | 手机全套（窄屏样式：审批卡/交办/产物下载/触控目标） | ✔ | @media(max-width:685px) + test 断言；**真机 ◆** |
| B5 | 断线（自动重连退避 1–60s、45s 停滞看门狗、未送达退回+同编号重发、重启找回会话/草稿/发送账/上次会话） | ✔ | test/sse.test.mjs + test/outbox-ledger.test.mjs（rc.3/4） |
| B6 | 发送记账（四步账 prepared→queued→sent→delivered；no_ack/失败分态；重发同编号幂等） | ✔ | test/outbox-ledger.test.mjs |
| B7 | 语音通话（豆包 S2S 流式识别作耳、DeepSeek 岗位作脑、每句语音=真实工单、确认语+回执 TTS 播报、说话自动打断播报、挂断纪要+语音播报；半双工防自闻） | ◆ 施工中（W8：前端+壳权限已完 test/voice-ui.test.mjs 14 绿；后端 v3 二进制协议适配器在途） | 豆包凭据未配=真端点未验 |

## C. 界面与流程（照 Grok 已证行为，文案自写）

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| C1 | 侧栏联系人式+新聊天三入口 | ✔ | index.html + test/ui-fixture.test.mjs |
| C2 | 点名/在等谁答复/带草稿去找另一位 | ✔ | test/crew-collab.test.mjs（rc.4 增强：每消息下拉） |
| C3 | 审批卡聊天流内三按钮+四态终态驻留+卡面按动作目标+查看命令 | ✔ | test/crew-work-ui.test.mjs（rc.3/4） |
| C4 | 活动标记按动作细分+typing+8 秒结算+受阻起始时刻+侧栏圆点+每 Bot 通知开关 | ✔ | test/ui-fixture.test.mjs（rc.3/4） |
| C5 | 结果同线程流式+附件下载+通知展开已读 | ✔ | test/sse.test.mjs + test/notify-push.test.mjs |
| C6 | 岗位页五分页（工具/技能/记忆/自动化/分析） | ✔ | test/static-pages.test.mjs（rc.4） |
| C7 | 手机版整体重设计（移动优先，照 Grok 手机版逐屏对照） | ⬜ **待立项（票#1 候选）**：等 Lau 提供豆包…（实为 Grok 手机版 APK+日常用法口述） | — |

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
| M1 | 隔离 | 竞品材料/Grok 文案零入仓（rc.3 全树 grok=0 扫描为锚） |
| M2 | 密钥 | 密钥只走环境变量引用（keyEnv），零落仓零进日志（tools-registry/webhooks 用例为锚） |
| M3 | 许可 | MIT（LICENSE + package.json license 字段，rc.2 起） |
| M4 | 零依赖 | 根包零 npm 依赖（package.json 无 dependencies；解包即跑） |
| M5 | 候选版口径 | 真机/真实模型/公网/真实数据导入未验=候选版，不称生产可用 |

## T. Tobs 对照批（2026-12-03 Lau 拍板立项；出处=对话逐行拍板 + docs/internal/插件化方案-CrewBot到Juscite.md）

| # | 功能项 | 现势 | 锚 |
|---|---|---|---|
| T1 | 记忆升级：条目版本链（谁/何时/改成什么留痕）+ 可改正 + 跨机同步（对位 Tobs Git 式记忆演化） | ⬜ | 待立项施工 |
| T2 | 一句话立例程：岗位挂 create_routine 工具，自然语言直接立定时任务（对位 Tobs「说一句建日程」） | ⬜ | 小活，待排期 |
| T3 | IM 通道桥：Slack/Discord/飞书/QQ/微信 @岗位即以本人身份应答（对位 Tobs 全内置 IM） | ⬜ | 大活，渠道与优先级待 Lau 圈定 |
| T4 | 多机 Bot 网络：同 Tailscale 网络/局域网双向批准后多台电脑的岗位互发消息（对位 Tobs Bot Network 1.6.1） | ⬜ | 大活 |
| T5 | 总管视图：全员状态/用量/在办汇报面板与话术（对位 Tobs「Home+Tob」） | ⬜ | 小活 |
| T6 | 外观/命名/头像机制对齐 Grok Bot（名册字段语义、头像描述生成口径）；**Tobs 像素小人体系明确不要** | ◆ 部分已对齐（title/avatar/visibility 已落 rc.4；purpose/描述生成待补；**机制正本已定位=dsb-fresh\packages\core\src\bots\avatar-* 全套**） | 照 dsb-fresh bots/ 规格对照 |
| T7 | 插件化：CrewBot DSH 组件（Cordis 形态挂 Juscite 宿主，crewbot_assign/crewbot_ticket_status 出线） | ◆ 组件+测试已落（test/plugin-dsh.test.mjs 4 条绿）；宿主联调待 juscite 侧加包位 | test/plugin-dsh.test.mjs |

## 统计

- 合计 39 行（A15+B7+C7+D2+E3+T6+M5）：✔ 28 / ◆ 5 / ⬜ 6（B7 施工中计 ◆、C7/T1–T5 ⬜、E3 ⬜）
- 翻转以行内注记+Release 标签为凭；统计行以测试套（node --test test）通过数为机检口径。
