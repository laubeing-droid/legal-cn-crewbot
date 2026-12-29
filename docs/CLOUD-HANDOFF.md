# CrewBot 云端施工交接（docs/CLOUD-HANDOFF.md）

> 成文：2026-12-29，本机全量盘点后一次写就；本文是云端施工的唯一接手文件（自洽设计，读完即可开工）。
> 施工分支：`codex/cloud-crewbot-optimization`（基线 = main 84e4d5b + 本文，主线不动）。

## 0. 三条铁律（开工前先读）

1. **密钥与真实数据永不进仓**：岗位凭据只走 `keyEnv` 环境变量名间接引用（范式见 `config/bots.example.json`）；测试与冒烟一律合成模式，不需要任何真实密钥。真实聊天、记忆、私人档案、第三方非公开材料不入仓。
2. **诚实口径**：合成绿 ≠ 真机 / 真实模型 / 公网已验；不能把未验说成已验；功能清单翻转必须带证据锚（测试文件 / commit / 标签）。
3. **仓库纪律**：只在本分支施工；main 不动、不强推、不删历史、**不改 LICENSE**、不发 release、不动标签。`docs/internal/` 在本地存在但被 gitignore（内部账本，禁推远端），云端看不到也**勿重建**。

## 1. 产品定位与原需求（业主裁决蒸馏）

- **独立自托管「通用 AI 同事 / 任务协作」产品优先**；Juscite 宿主接入仅作后续可插拔适配（已有 Cordis/DSH 接缝，不提前侵入宿主，不另造引擎）。
- 授权模型：岗位级 `auto_run` 总开关 = 完全访问（显式开、随时关）；关 = 逐次审批（TTL 分档：写 1h / 命令·外发·删除 5min）；「结果不明 = 冻结待核」fail-closed，绝不自动重试。
- 语音通话 = 豆包只当流式 ASR「耳朵」（v3 二进制协议，转写事件 451 / 打断 450），豆包自己的对话回复一律丢弃；**每句最终转写 = 一张真实工单**，走 DeepSeek 岗位管线（工具白名单 / 审批闸 / 审计一视同仁）；确认语 + 回执 + 挂断纪要 TTS 播报。
- 文字与搜索 = DeepSeek（`webSearch` 原生注入 + 独立搜索工具双通道）。
- 停做清单：支付类审批卡；像素头像体系。
- 机制对标已由原竞品切换为 **DS Bot（DeepSeekBot / Tobs）**：按其已有可用机制做等量优化，保留独立产品（代码自研，详见 §5）。
- 完整裁决史在本地 `docs/internal/业主裁决总账.md`（gitignored，云端不可读）；与本文件或仓内公开文档冲突时，以仓内公开面为准并如实记录差异。

## 2. 仓库与云端可读路径（2026-12-29 实测）

- **本仓**：`https://github.com/laubeing-droid/legal-cn-crewbot`（PUBLIC）
  - `main` = `84e4d5b`（末提交为业主本人 2026-12-20 推送的 LICENSE 变更：MIT → **MITNC-1.0「MIT + No Claude」**自定义许可；`package.json` 的 `license` 字段仍为 `"MIT"` 未同步——挂账待业主统一，施工不改许可证）
  - 施工分支：`codex/cloud-crewbot-optimization` = main 84e4d5b + 本文件（仅此一文件增量）
  - 标签 `v0.2.0-rc.1` … `rc.5`；rc.5 = `e0f0f2e`（岗位级语音通话发布）
- **云端可直接读的对照材料**：
  - DS Bot 源码正本：`https://github.com/laubeing-droid/DeepSeekBot`（业主 fork，PUBLIC，MIT，HEAD = `67abf3e0`，比 2026-12-04 树 `308cebb` 更新）
  - 备用源码树：`https://github.com/skyc10/DeepSeekBot`（PUBLIC，`7534f3a9` = 2026-12-03 全源码树）
  - 官方发行薄层：npm 包 `deepseekbot`（latest = `1.8.2`）与 `@botharness/tobs` —— DSH 插件形态的 dist + cordis 装配正本，可 `npm pack` 后静态拆解（本机存档为 1.8.0，云端取更新的 npm 版为准）
  - 原 `penndu/DeepSeekBot` 影子仓已 **404**（2026-12-29 核实），勿再引用
- **云端不可读（本地专属，勿假设存在）**：`docs/internal/`（业主裁决总账 / PIT 台账 / 插件化方案全文——要点已蒸馏进本文 §5–§7）；本机 `crewbot-study/`（DS Bot 走查正本与全源码克隆）；juscite 宿主仓（私有）——插件模式阶段 1 需业主在 juscite 侧配合，云端不得自行尝试。
- **许可注意**：DS Bot 源码 = MIT（BotHarness 版权），可复用但须保留其版权与许可声明；本仓现行为 MITNC-1.0 自定义许可，吸收机制的正确姿势 = 读码学思路 + 自写实现（仓内现有「等量优化」实现均为此口径）。

## 3. 架构一页（零依赖，Node ≥ 26）

单仓多形态：**独立模式**（`node src/cli.mjs` 解包即跑，全套测试跑在此形态）+ **DSH 插件形态**（Cordis 组件 `src/dsh-component.mjs`，见 §5–§7）。

| 层 | 位置 | 要点 |
|---|---|---|
| 入口/CLI | `src/cli.mjs`（39 行）+ `scripts/pangdun-start.ps1` | `token` / 服务 / `watch`（看门狗）子命令 |
| HTTP 面 | `src/server.mjs`（671 行） | 环回硬闸（`:232`，只听 127.0.0.1/::1）、令牌鉴权、SSE 推送、静态页、附件/产物下载、语音 WS |
| 任务内核 | `src/core.mjs`（604）+ `src/ledger.mjs`（297） | 六态工单账（受理≠执行）、续跑/冻结/回执唯一、群聊/点名/转交 |
| 模型通道 | `src/provider.mjs`（218）+ `src/crew/model.mjs`（292） | DeepSeek API 直连、合成模型、窗口组装（PIT-9 缺陷位） |
| 岗位运行时 | `src/crew/runtime.mjs`（595）+ `router/team/routines/memory/…` | 岗位、记忆（加密封存 + 群共享路由）、例程、协作 |
| 工具与审批 | `src/crew/actions.mjs` + `tools-registry`/`local-exec`/`browser`/`webtools` | 14 动作分类（读5/写2/命令1/网页3/外发2/删1）、审批闸、TTL 分档 |
| 语音 | `src/crew/voice.mjs`（258）+ `voice-doubao.mjs`（184） | 豆包 v3 二进制协议 ASR「耳朵」、每句转写=真实工单、TTS 播报（凭据 env 见 §9） |
| DSH 可选 | `src/dsh.mjs`（242，独立沙箱适配器，默认关）+ `src/dsh-component.mjs`（158，Cordis 组件） | 组件契约 name/inject/apply、crewbot_assign / crewbot_ticket_status 工具出线、/api/crewbot/* |
| 网页 | `public/`（index/bots/work/team/routines 五页 + app/shared.js） | 聊天流审批卡、手机优先窄屏、断线重连/草稿/发送账 |
| 安卓壳 | `mobile/`（薄 WebView，`mobile/BUILD.md`） | 配对/深链/下载/重连/麦克风权限桥；真机未验 |
| 加密中继 | `relay/`（独立小包 + `src/relay-client.mjs`） | X25519+ChaCha20-Poly1305 密封信箱推送；公网部署未验 |
| 脚本 | `scripts/`（backup / crewbot-snapshot / import-dsbot / package） | 快照有停服确认闸；打包自校验 |
| 测试 | `test/`（50 文件） | 门禁 + 两个验收入口（§4） |

数据面：一切落 `PANGDUN_DATA` 目录——`pangdun.sqlite`（唯一账本库）+ `crewbot-workspaces/` + `crewbot-artifacts/` + `crewbot-bots.json`（只存 keyEnv 引用名）。备份恢复口径见 README「备份与恢复」。

全局红线（FEATURE-CHECKLIST §M）：M1 竞品材料零入仓 / M2 密钥只走 keyEnv / M3 许可（现 MITNC-1.0，见 §2 挂账）/ M4 根包零 npm 依赖 / M5 候选版不称生产。

## 4. 测试与验收命令（云端开工第一件事：复跑定基线）

```sh
npm test                              # 全套门禁 = node --test --test-timeout=60000 "test/**/*.test.mjs"
node test/http-smoke.mjs              # HTTP 冒烟 16 项（验收入口，不进门禁）
node test/restart-acceptance.mjs      # 重启四情形（直接读 pangdun.sqlite，验收入口）
node --test test/plugin-dsh.test.mjs  # DSH 组件 4 条
# 合成模式起服冒烟：
PANGDUN_DATA=<独立临时目录> PANGDUN_SYNTHETIC=1 PANGDUN_TOKEN=<43字符token> node src/cli.mjs
```

- 本地最后一次全量门禁（2026-12-07，rc.5+DSH 第一刀）：**218 条 / 209 过 / 0 挂 / 9 跳**（跳过 = 需真实装置，如 DSH bwrap 真运行时）；并行时序偶发单红以复跑绿为准。云端须自行复跑确认后再动码。
- 全部测试合成模式：隔离临时数据目录、不联网、不需要任何密钥。README 各命令有 W7 隔离实跑记录（`docs/ACCEPTANCE.md` 附表 19 条）。
- 验收诚实口径：`docs/ACCEPTANCE.md`「尚须在现场完成」四项（真机 / 真实手机 / 真实供应商 / 真实 DSH 隔离）云端**无法替代验收**，未验就是未验。

## 5. Tobs（DS Bot / DeepSeekBot）机制对照与 T 批现势

**Tobs 的 DSH 插件化机制要点**（云端可从 §2 公仓/npm 自行核对）：

1. 双声明：包内 `package.json` 带 `dsh` 清单（`manifestVersion: 1`）+ `bundle.patch` 指向 `cordis.patch.yml`；
2. 声明式装配：cordis.patch.yml = 一组 `insert` 操作（组件 id/name/config）；
3. 组件契约：`export const name` / `export const inject = ['tools','connection',…]` / `export function apply(ctx, config)`；
4. 能力出线一律 **EXACT-NAME 具名注册**（`ctx.tools.register(defineTool({...}))`），HTTP 面挂 `ctx.connection.fetch.register` 包 `ctx.effect`；
5. patch/preset 由 sync 脚本从宿主版本生成、**禁手改**；PROVENANCE 记来源 commit + SHA-256 对表；
6. 1.8 官方装配新模式：组件可带 `disabled` 条件表达式——宿主已有同类接收器时不挂载不卸载（crew-ui/crew-voice 挂载照此加共存护栏）。

**CrewBot 已落的第一刀**（`src/dsh-component.mjs` + `cordis.patch.yml` + `package.json` dsh 字段，测试 `test/plugin-dsh.test.mjs` 4 条绿）：`name='crewbot'`、`inject=['tools','connection']`、引擎全接线（ledger→events→core→crew）、两工具出线、/api/crewbot/* 挂宿主。已踩实的两个坑：openCrew 的 model 不传 = undefined 调用即炸；合成分支必须返回 `{text}` 对象不是裸字符串（否则泵判 task.failed）。

**T 批现势**（照 `docs/FEATURE-CHECKLIST.md` §T）：

| # | 项 | 现势 | 体量 |
|---|---|---|---|
| T1 | 记忆升级：条目版本链（谁/何时/改成什么留痕）+ 可改正 + 跨机同步（对位 Tobs Git 式记忆演化） | ⬜ | 中 |
| T2 | 一句话立例程：岗位挂 create_routine 工具 | ⬜ | 小 |
| T3 | IM 通道桥（Slack/Discord/飞书/QQ/微信 @岗位应答） | ⬜ 渠道待业主圈定 | 大 |
| T4 | 多机 Bot 网络（Tailscale/局域网双向批准互发） | ⬜ | 大 |
| T5 | 总管视图（全员状态/用量/在办面板） | ⬜ | 小 |
| T6 | 外观/命名/头像机制对齐（title/avatar/visibility 已落 rc.4；purpose/描述生成待补） | ◆ 部分 | 小 |
| T7 | 插件化 Cordis 组件 | ◆ 组件+测试已落，宿主联调待 juscite 侧包位 | — |

## 6. 实际缺口（诚实清单，缺陷位均在 2026-12-29 现树核实）

| 票 | 症状与根因（file:line 现核） | 修法 | 守卫要求 |
|---|---|---|---|
| PIT-9（开） | 长对话纪要被窗口裁掉：`src/provider.mjs:52` `messages.slice(-MAX_HISTORY_MESSAGES)` 发生在纪要注入之后，前置纪要条目无置顶保护 | 窗口组装时纪要置顶保护（超窗保留纪要 + 最近 N 条） | 新增窗口组装测试 |
| PIT-10（开） | 群共享记忆哑火：`src/server.mjs:424` recall 闸 lambda 只收 `(botId, ids)` 两参，runtime 传的第三参 roomId 被静默丢弃 | lambda 收 `(botId, ids, roomId)`，群房间转查 `memory.groupList`（`src/crew/memory.mjs:107` 路由已就绪） | 新增群记忆注入测试 |
| PIT-11（开，**口径待业主**） | 中继推送不受岗位 notify 开关：网页通知看开关（`public/app.js`），推送路径无条件推——同一开关管网页不管手机推送 | 建议口径：审批/提问类必达（规格 B3），routine/message 类受开关控制；业主未拍板前可按建议口径实现并明确标注待确认 | 新增推送开关门测试 |
| PIT-12（开，低优） | 附件下载双轨：`src/server.mjs:112` streamWorkArtifact 与 `src/crew/attachments.mjs:93` streamAttachment 两套同口径实现并存 | 以 attachments.mjs 版为准，server 复用单轨 | 既有 artifact-download / attachments 测试为守卫 |
| PIT-13（挂账，**不动**） | 历史提交说明一处含原对标竞品名（随公开仓在案） | 重写全史须业主明令，与提交身份重写同一机制 | — |

**其他缺口**：

- 注释层行为出处锚：rc.3 对齐波在 src/public/test 留下 44 处「原对标竞品 §x.x」体例注释（2026-12-29 git grep 计），与 M1「grok=0 扫描为锚」的锚文本不一致——属账面口径问题，处置（更新 M1 锚文本或清洗注释）待业主，施工不自行处理。
- B7 语音：前后端已随 rc.5 落地（`src/crew/voice.mjs` + `voice-doubao.mjs` v3 二进制协议 + `test/voice.test.mjs` + `test/voice-ui.test.mjs`），**真端点未验**（豆包凭据未配）；`docs/FEATURE-CHECKLIST.md` B7 行仍写「施工中/适配器在途」= 行文陈旧，翻转须带锚。
- C7 手机版整体重设计：待业主提供原对标竞品手机版 APK + 用法口述后立项。
- `package.json` `license:"MIT"` vs `LICENSE`=MITNC-1.0 不一致（§2），待业主统一。
- 插件化四决策点待业主（§7-⑤）。

## 7. 云端施工目标（建议优先序，每项完成标准 = 具名守卫测试绿 + 清单行翻转带锚 + 诚实口径）

1. **复跑全套门禁定基线**（§4 命令；先确认 218/209/9 基线再现，再动码）。
2. **PIT-9 → PIT-10 修复**（各带具名守卫；修完同步 `docs/defect-probe-map.md` 守卫列）。
3. **小活三件**：T2 create_routine 工具（自然语言立例程，走既有 crew_routines 账）；T5 总管视图（全员状态/用量面板，public/ 增页）；T1 记忆版本链（crew_memory 条目留痕 + 可改正；跨机同步可先留接口）。
4. **PIT-12 合并下载双轨**（低优，可顺手）。
5. **插件化阶段 0：CrewPorts 接缝硬化**——把引擎对外依赖收敛为显式五缝（http / emit / store / creds / model），独立模式自带实现、行为零变化（全套测试绿为证）；**四决策点未决前不动阶段 1**：①插件模式模型凭据（自带 keyEnv vs 复用宿主）②网页挂法（独立端口 vs 宿主侧栏缝）③工单账本自带 SQLite 确认 ④阶段 1 时机；宿主 juscite 仓私有，云端不碰。
6. **大活 T3（IM 通道桥）/ T4（多机网络）**：立项文案可先写，动工等业主圈渠道与拓扑。
7. **语音插件形态**（宿主 HTTP 缝无 WS upgrade，需 HTTP 帧式改造或确认 upgrade 缝）：立票待做。

## 8. 环境与安全边界（云端执行须知）

- 测试与冒烟全合成：**不要**在 CI/云端配置真实 API key 去跑真实模型；合成分支返回 `{text}` 对象形状（坑已记录 §5）。
- 服务硬闸：默认只听环回（`src/server.mjs:232`）；远程接入走私网 HTTPS 反向代理（口径见 `docs/MOBILE.md`），**禁止改闸放开公网**。
- 外发 `webhook_post` 白名单 ≤8 且永不常设授权；命令 / 外发 / 删除「结果不明」一律冻结交人。
- 密钥只经 `keyEnv` 环境变量名间接引用；`config/bots.local.json`、`.env*`、`data/`、`logs/`、`backups/`、`dist/`、`docs/internal/` 均 gitignore。
- 零依赖纪律：根包不加 npm dependencies，新能力优先 `node:` 内置平台能力（现仓 6688 行 src 全零依赖即证可行）。
- 备份/恢复与导入脚本自带确认闸，测试时用独立临时目录，勿触真实数据目录。

## 9. 还缺什么（等业主输入，云端勿在这些点上空转）

1. 豆包语音凭据 `DOUBAO_VOICE_APP_ID` / `DOUBAO_VOICE_ACCESS_KEY`（+ 岗位可选 `voice.keyEnv`、`DOUBAO_VOICE_ENDPOINT`）与 DeepSeek key——真端点 / 真模型验收的前置。
2. PIT-11 推送口径拍板（建议：审批/提问必达、routine/message 受控）。
3. 插件化四决策点（§7-⑤）。
4. T3 IM 渠道圈定、T4 多机拓扑。
5. 手机版重设计基准（APK + 用法口述）。
6. juscite 侧包位配合（插件阶段 1）。
7. 三项「业主明示后才动」：M1 锚口径与注释体例处置、`package.json` license 同步、PIT-13 洗史。
