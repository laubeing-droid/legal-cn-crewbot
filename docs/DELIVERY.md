# CrewBot 自托管原型验收

基线为 `829aa6500c02c1a3a41dfc9f80268f44a2fd29fe`，施工分支为 `codex/cloud-crewbot-optimization`。本次版本为 0.2.0-rc.6。请以包内 VERSION.txt、打包清单的提交与 SHA-256 区分构建。原仓 LICENSE 保持不变，未发布公开版本。

> 以下为 `a3eab48` 及之前的验收记录。审计候选仍使用 rc.6 版本号，但已更新 Windows 运行时、Zod 与 Android 许可附件。旧包的 APK、插件散列和安装记录仅适用于当时构建。请根据新包 PACKAGE.md 和[本次审计报告](RELEASE-AUDIT.md)核对实际交付物。

## 下班前与第二天

从 [Windows 上手](WINDOWS.md) 开始。首次可用隔离的体验团队练习审批。要完成自己的工作请连接真实模型。可以给两个同事分别配置接口、模型、推理强度、输出上限和工具，群里只点需要的人。切换接口源时会清空旧凭据引用，默认 DeepSeek 密钥限官方地址。

1. 需要文件时勾选“必须交付文件”，写清文件名、应包含什么、可在哪个工作区操作。只想得到文字时不用勾选。有需要时仅给可信岗位开放工作区内新建且不覆盖的权限，随时可撤销。修改、删除、命令、外发和电脑操作仍逐次审批。
2. 让主机开机并保持服务运行。可关浏览器或离开手机。要远程审批先配置[手机私网连接](MOBILE.md)。Windows 便携版可直接双击“配置手机访问.cmd”保存私网 HTTPS 地址，用户无需手动设置环境变量。未审批的动作会等候，不会擅自代批。Android 可开启直连后台服务接收待审提醒。私聊回复和例程受阻跟随岗位开关。群消息与其他提问请在工作台查看，不能保证系统休眠时立即提醒。
3. 第二天打开“总管”查看岗位和任务，再进“已核验文件”下载。输入文件名或回复，点“查全部历史”可找到更早的工作。已核验的文本原件另存在本机账本中，之后覆盖工作区仍可领取。文件核验确认写入后能读回相同内容，业务质量仍需抽查。未拿到文件时至多补问一次，仍缺件会受阻。只有文字回执的任务单独列出。
4. 看“待审批”与“受阻”。服务重启后查原工单。过期且尚未执行的审批可在原单重新申请。已有拒绝或结果未知的操作不会因此恢复执行。中断的本地新建或编辑如果出现“核对原文件”，点它只读比对实际文件，完全相符后才可以在原单续办。外发、命令等未知结果请先查目标系统，不会自动重放。停手保留历史，不能撤回已经发出的消息。电脑断电期间不运行，登录后要重新启动，或按 Windows 说明自行配置登录启动。

5. 要让两台电脑传文件，打开[跨机协作](TOBS.md)，在“往来与工单”里筛选“待接单”“待回传”或“收到的成果”。发件人确认接收岗位，承办方确认接单。交付原件时从工单跳回原来信，核对文件名后回传。每单可带一份最大 20 MiB 的文件。对端核验通过后，点文件名下载。对方已领取的副本无法收回。

## 从打开网页到取回文件

在 Windows 便携包双击“离线体验.cmd”，或使用[源码体验入口](../README.md)。体验模式回复是示例。使用 `node scripts/preview.mjs --local-model` 时，实际连接同机的 Qwen3-0.6B。已用 Chromium 试过错误登录文件拒绝、正确文件登录、选择文员、交办、批准、下载。[查看界面](evidence/preview.png)和[实际成品](evidence/record.txt)。只在本机使用 login.crewbot，勿分享。停止体验会清除本次数据。正式团队使用另一份数据目录。


用 Qwen3-0.6B 实际新建两个岗位，在[群内只点一人](evidence/overnight/group.png)，收到一个回答。向另一人交办文件，刻意丢掉已经受理的 HTTP 响应，刷新再交仍是一单。待审时强制终止服务，重启用手机宽度的 Chromium 找到原审批。放行后只调用一次创建工具。换掉工作区里的同名文件，从历史下载的仍是原始 57 字节。

[下载原件](evidence/overnight/meeting.txt) · [下载画面](evidence/overnight/received.png) · [同一工单及散列](evidence/overnight/result.json) · [从头复跑](LOCAL-MODEL.md)

另在文件已经写入、尚未记回执时终止子进程。重启后动作保持冻结，文件不一致时无法继续。只读核对相符后再续办，最终没有第二次写入。该故障注入使用受控模型和真实文件系统，见 test/crew-artifact.test.mjs。

## 同一张单跨主机取回结果

- [隔离主机实测](evidence/isolated-model.txt)使用一台云机内的两个容器、独立磁盘、独立账号和私有网桥，无文件系统挂载。模型和应用均在生成样本前安装。发件端只在 dispatch.txt 中放入随机交付编号。办公室 Qwen3-1.7B 真正调用读取工具，提交新建文件的请求。在待批时杀掉并重启承办服务，核对原任务和审批参数，配对设备协议客户端审批一次。只执行一次创建。发件端下载 receipt.txt，五个字节是 70114，独立散列与原编号一致。
- 另一次随机交办保留了[随单资料](evidence/receipt/dispatch.txt)、[发件端下载的原始回执](evidence/receipt/receipt.txt)与[执行记录](evidence/receipt/run.txt)。本次编号为 26227。五字节回执取自发件端的 HTTP 下载，导出后再次计算散列与下载端一致。撤销主机连接后，已下载的本地文件仍能打开。可设置 `CREWBOT_CAPTURE` 为新的空目录，执行 `python3 test/network-containers.py --model` 保留当次输入与下载文件。
- [六种文件](evidence/isolated-files.txt)包括 PNG、PDF、DOCX、XLSX、PPTX 和 342,032 字节的长文本。图像接收到 86,016 字节时终止服务，重启继续。篡改、撤回分享和撤销主机后重新配对均不能取回旧件。这组使用合成岗位并选择回传原件，未验证模型理解或编辑全部格式。另用 Chromium 从桌面上传，在[手机视口](evidence/file-incoming.png)领取、审批，经[桌面下载](evidence/file-returned.png)逐字节比较。两种交付方式均试过，包括直接交付工单的已核验文件。
- [20 MiB 边界实测](evidence/isolated-limit.txt)以 20,971,520 字节 CSV 重走一次。中断、重启、续传、接单、批准、回交、下载并比对散列通过，多出一个字节的文件被服务器拒绝，对端没有收到任何消息。含故障模拟整组两次分别为 36.767 秒、53.349 秒，不能按此推算公网吞吐量。按[隔离主机要求](TOBS.md)运行 `python3 test/network-containers.py --boundary`。
- 文件走 Tobs LAN 的同一条授权加密连接。附件引用、分段读取和恢复是本仓适配，需两端新版 CrewBot。外部账号只支持文字，未把此扩展归为原版 Tobs 的跨网能力。
- 测试模型服务在已批准写入时下线，重连后沿用原工单、原审批和已核验文件。只在 DNS 或连接建立明确失败时等 1、3、8 秒重连，仍失败则保留原单供人工续办。等待中可停手。已收到请求再断开时不会自动重发。用 `node --test test/model-reconnect.test.mjs` 在本地 HTTP 测试服务复现。

## Android 模拟器实测

在本机纯软件模拟的 Android 10 上安装了随包 APK。首次安装时系统服务断开，重试成功。首次启动时 Android System UI 未响应，选择等待后恢复。安装后从系统读出 base.apk。[两边的 SHA-256](evidence/android/identity.txt) 与打包清单完全相同。使用 ADB 逐步操作，自动脚本在这台设备只运行到切换中继页。以下还包含手工发出的 ADB 操作。

- [打开连接页](evidence/android/00-open.png)，读取[直连](evidence/android/01-first-open.xml)和[中继](evidence/android/02-relay.xml)控件树，设备码字段具有密码属性。在[系统软键盘](evidence/android/02-native-soft-keyboard-refusal.png)输入 http 后保存，页面提示填写可信私网 HTTPS 地址。
- 退到桌面，等候[休眠](evidence/android/04-sleep.png)，再唤醒屏幕、解除模拟器的无密码锁屏，回到[原界面](evidence/android/06-resume.png)。[系统记录](evidence/android/lifecycle.txt)中原进程一直是 3953。强制停止再打开，系统使用[新进程 4933](evidence/android/restart.txt)，[连接页](evidence/android/08-reopened.png)没有保存上次被拒绝的输入。
- 这台 Android 10 的内置 WebView 为 74，缺少安全注入能力。应用在直连前[提示先更新](evidence/android/07-legacy-webview.png)。此机未通过配对，不能由上述现象推断后台通知能送达。主机连接和断线补发另用实际 Java 客户端、临时 HTTPS 代理和真实服务端验证。

**Android 15 已通过的部分**　[GitHub Actions 在 561605c 的 AOSP API 35 运行](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52579462345/job/162692265852)安装了同源码独立构建的 APK。在原生界面切换连接模式、输入地址、拒绝 HTTP、深链带入地址、切回直连、检查设备码遮罩。通过 adb reverse 连接临时 HTTPS 服务，同时核对客户端连接失败与服务器 TLS 握手拒绝。没有安装根证书或绕过校验。返回桌面、休眠、唤醒后核对同一进程及上次失败提示。强停后重新打开，确认未保存无效连接，最后卸载。[CI 截图、控件树与日志](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52579462345/artifacts/18171870068)由 Actions 保留 14 天。当前云环境读取这份归档返回 403，未将其合并到本地压缩包。上方 Android 10 截图来自本机。

**复验中遇到的问题**　本机 Android 15 软件模拟器遇到系统 watchdog。远端首次启动和[切换连接方式](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52562992394)不稳定。[地址输入](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52565658014)时出现系统窗口，[控件树短暂缺失](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52568605289)。在[确认系统进程无响应](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52570747494)后，检查程序只对已识别的模拟器系统弹窗选择等待，应用自身无响应仍判失败。针对[按钮不在可用区域](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52573396480)与[输入中断](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52576415277)，现按实际窗口和控件树操作、滚动并核对输入，只重填未提交的测试字段，不重复提交连接。

**尚未实测**　模拟器未连接受信私网主机完成有效配对，未验证实体手机的系统通知、麦克风、指纹或密码解锁、厂商省电限制。请按[手机实测步骤](../mobile/BUILD.md)检查。

在一次性、空白的 Android 15 AOSP 模拟器上，按[工作流](../.github/workflows/crewbot-android-device.yml)准备 adb 和 APK。下列检查会安装并在结束后卸载本次应用，拒绝已装应用的环境。不要对个人设备运行。

```sh
ANDROID_SERIAL=emulator-5560 python3 mobile/checks/android-device.py mobile/dist/crewbot-shell-debug.apk /tmp/crewbot-phone
```

## 实测范围

| 场景 | 结果与边界 |
| --- | --- |
| Windows x64 | [Windows Server 2025 构建与解压检查](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52579462186)通过。中文路径解压后执行首次启动、停止和跨机配置。临时启动目录中的登录命令连跑两次，同一团队、同一主机身份。服务被强停后在原端口恢复，保留待审批任务。内置 Node 26.13.1 在中文路径运行，检查用户 DPAPI、匿名拒绝、复用进程、停服、待审恢复、批准、真实文件、去重、快照、错误密码、禁止覆盖、恢复后凭据更替和分岗记忆。测试岗位为合成岗位。 |
| 独立版真实推理 | [Qwen3-0.6B 本机模型](LOCAL-MODEL.md)运行两个岗位，群内单独点名总管。文员请求新建文件，在待审时重启，按原审批核对后放行，验证下载字节和同号去重。[实际文件](evidence/meeting.txt)与[执行记录](evidence/local-model.json)。 |
| DSH 插件 | [官方 RC2](DSH.md) 在临时 Web 配置下实装。[包散列、工具调用和回执](evidence/dsh-rc2.json)可查。检查含登录和未授权拒绝、浏览器键盘进入、宿主工具权限、重启换令牌、标准 Agent 交办、原单审批、实物下载、原会话找回工单时没有重复审批或写入、禁用和移除。该轮模型响应和允许一次的审批人由测试脚本控制。另用真实 Qwen 经宿主模型接口走[两岗位工单和重启](evidence/dsh-required.json)。 |
| 自主操作 | [两次动态网页任务和编辑器](DESKTOP.md)。页面变更后拒绝过时操作，模型根据最新状态改选，站点各收到一次有效点击。首次操作错误保留在回执。在独立 Linux 桌面，Qwen3-4B-Instruct-2507 读到随机值 32345，输入并保存，途中重启，最后下载 [invoice.txt](evidence/model-tools/invoice.txt)。[记录](evidence/model-tools/model-desktop.json)为 130.920 秒，输入 3,075、输出 135 词元。测试程序按目标校验后审批。0.6B 和 1.7B 在相同组合任务上出现漏步骤、错号，未通过严格验收。 |
| 浏览器与应用 | [脚本和实图](DESKTOP.md)。真实 Chromium 和 Windows Edge 填写环回测试网页并读回 42 items。Linux Mousepad 拒绝不支持的输入后继续保存，OCR 和磁盘均读回 Review 73。Windows RC2 通过原生辅助功能读 41 并操作按钮。重启服务，沿原工单重新定位窗口读到 42，按钮写出的独立文件核实一致。共 6 次脚本核对并审批。动作顺序由测试脚本指定。 |
| 语音 | [流程与复验](VOICE.md)。真实本机 VAD、ASR、TTS 与本机语言模型跑通任务、回执及挂断纪要，浏览器使用合成语音和模拟麦克风。打断、[配对凭据下通话内逐单审批](evidence/voice-review.png)、[挂断纪要](evidence/voice-paired.png)及实际下载均已运行。另将“黎明签到”改为“李明签到”后交付。长通话约 94 秒，过期审批经隔离库调整时间触发，重新提审后单次放行。壳的凭据注入由浏览器模拟。 |
| 跨机与手机 | [Tobs 来源与接入](TOBS.md)。两个独立进程和两套隔离容器分别做过检查，含真实 Noise LAN 消息、双向准入、接单、审批、写文件、二进制文件回传、去重和撤权。经[核对确认](evidence/return-phone.png)可通过 Tobs 私信送回一份短文本原文。工作区另行改写后，发件方主机和配对设备取得的 34 字节原文散列仍相同。移动视口验证配对及下载。Java 客户端通过临时 HTTPS 完成配对、附件与产物下载、事件重连、审批消除和撤权。 |
| 界面 | [#177 逐项检查和截图](UI.md)覆盖 Chromium 桌面 1300、触摸视口 390 和 320 像素，各 27 个视图。辅助树累计 1,676 次控件检查。含键盘、确认与取消、任务、审批、下载、记忆纠正恢复、例程和密钥换源。真实屏幕阅读器播报与实体手机未验。 |
| 回归 | [功能清单](FEATURE-CHECKLIST.md)、[缺陷映射](defect-probe-map.md)。PIT-9 保留长聊天纪要，PIT-10 仅注入本群授权记忆，PIT-11 区分待审批与普通通知，PIT-12 统一附件下载。例程从模型创建时默认暂停。不同主机不自动复制记忆。已删除的身份不允许新岗位复用。 |

## 基线与复测

同一台 Linux x64 云机，Node 26.13.1。根运行时无外部 npm 依赖。以下用例数包括主动跳过的测试。服务端实际安装和单独实测见上表。

| 检查 | 基线 | 施工后 |
| --- | --- | --- |
| 默认 npm test | 218 项，213 通过，1 失败，4 跳过 | 256 项，251 通过，0 失败，5 跳过 |
| 明确指定 Chromium 与 RC2 运行目录 | 未作同项比较 | 256 项，254 通过，2 跳过 |
| HTTP 冒烟 | 16/16 | 16/16 |
| 重启 | 4/4 | 4/4 |
| DSH 组件 | 3/3 | 6/6 |

默认跳过三个需浏览器的用例、一个需真实 DSH 的用例和一个不支持隔离系统的分支。指定运行环境后仅跳过不支持隔离系统和未配置浏览器的反向用例。两轮均使用真实 /usr/bin/bwrap。基线的白名单命令失败源于隔离内无法找到当前 Node，现已只读挂载当前运行时。中间复测暴露极早取消会遗留创建中的隔离子进程，已独立进程组收尾，增加连续 8 次短超时及下一次成功读取检查。

### 耗时、内存与费用

[原始样本](evidence/before.json)与[施工后样本](evidence/after.json)来自同一脚本，每组 9 个新进程交替先后顺序取中位数。每个进程用空账本、两岗位、固定模型答复和回环 HTTP。预热 10 次后读取 200 次状态。每组顺序提交 40 项工作，等候全数完成且确认恰好调用模型 40 次。

| 指标 | 基线 | 施工后 |
| --- | ---: | ---: |
| 导入服务至监听，毫秒 | 93.004 | 109.804 |
| 状态读取 p50，毫秒 | 0.657 | 0.658 |
| 状态读取 p95，毫秒 | 1.182 | 1.329 |
| 40 张工单总时长，毫秒 | 533.883 | 544.241 |
| 结束时进程 RSS，含客户端，MiB | 107.207 | 110.785 |

本组启动多用 16.800 毫秒，状态读取 p95 多用 0.147 毫秒，RSS 增加 3.578 MiB，40 项总耗时增加 1.9%。此前在其他作业运行时按版本顺序分别测过一轮，40 项耗时为 744 和 932 毫秒，波动较大，因此改用交替顺序复测。时间受宿主负载影响，未测整夜峰值或并发上限。两组基准均无供应商账单。真实独立模型一次热机工单两轮上报输入 635、输出 64 词元，含群聊、重启及自动审批共 5.114 秒。缺件补问会多消耗一次调用。总管显示工单实际报告量，不包含所有聊天、服务端搜索及音频费用。未取得真实账单，不推算人民币节省。Windows 包增加内置运行时。可选验证模型首次下载约 410 MB，本机语音模型另约 245 MB，均未随包分发。

## 仍需现场验证或处理

- **本人 Windows 10/11**。未在个人电脑实测鼠标双击、复制口令、隐藏输入真密钥、换账号恢复或系统重启。请在解压目录双击“验证安装.cmd”，按 [Windows 步骤](WINDOWS.md)测试。便携版无额外发布签名。Windows 原生命令没有 Linux 的 bwrap 隔离，只给可信岗位配置确切命令。DPAPI 不防同一用户下的其他程序。聊天与工作文件按原样存放，备份密码只保护记忆密钥和清单完整性。
- **实体设备及外部网络**。云机没有连接手机，没有可用的硬件虚拟化设备。Android 为调试签名包，iOS 走浏览器。按[真机脚本](../mobile/BUILD.md)运行 `adb devices` 和 `adb install -r dist/crewbot-shell-debug.apk`，测试后台通知、锁屏、重启、Keystore、麦克风、下载和撤销。不同调试签名无法直接覆盖安装。没有实测两台物理电脑或公网中继。两端运行 `node integrations/tobs/setup.mjs`，根据[网络指南](TOBS.md)测试 LAN、Tailscale 和 Connect。后两者需要本人授权网络或账号。普通私信的正文仍限 20,000 个 UTF-16 码元。超过此长度请选“发送已核验文件”或“另选本机交付件”。
- **第三方凭据**。未登录真实 Slack、Discord、飞书、QQ、微信。在 RC2 临时 Web 配置实装并移除 IM Provider，核验缺账号重连。五种渠道的受控传输使用官方适配器和模拟平台，真实收发需在 DSH Web 设置里绑定测试账号，按[渠道接入](IM.md)限定发送人和会话。未测试付费模型、DeepSeek 搜索与豆包真端点。按[语音指南](VOICE.md)配置后运行 `node integrations/voice/check.mjs --doubao order.pcm`。本机语音曾将“请交办”听成“新交办”，也有同音误写。建议说“安排任务”，重要动作在批准前核查转写。未做真实私人数据迁移。
- **失败与改正**。Windows 登录快捷方式的 COM 调用在 CI 失败，改为当前用户登录目录下可撤销的命令文件，已通过。最初 Windows 打包失败，定位到 PowerShell 模块路径，已限定系统内置模块并实测 DPAPI。首次 DSH 桌面检查没识别已聚焦按钮，已按官方树格式修正。早期小模型只说“已写入”却没有文件，现有强制文件交付检查。DSH 对接 llama.cpp 时曾遇到消息流格式及上下文配置失败，改用经验证的 [OpenAI 兼容接口与上下文设置](LOCAL-MODEL.md)。另一次 Chromium 开放调试端口时首个标签页尚未出现。已改为等候可用页面，只轮询页面列表。三路并行跑十轮真实浏览器检查，均通过，测试结束无遗留浏览器配置目录。一次语音误听后模型把工单要求写进待审内容，现将交付约束移到系统指令，并实测下载逐字一致。不能保证模型每次调用都正确。
- **界面对照**。云机请求 Grok Bot 产品页返回 403，未实际操作其专有服务或手机应用。参考本仓可核实的流程和业主给出的 #177。只读对照 Juscite 设计规范 v3 调整浅色界面，未改变 Juscite 或复制其代码和素材。深色主题、品牌字标、嵌入字体、动画时长及跨平台实际字形未逐项对齐。未验所有读屏程序和系统对话框。

## 从施工分支复跑

在 Git 检出根目录使用 Node 26、npm、Git、curl 和 Python 3。独立基础功能无需 DSH。先完成非付费检查。Windows 专项、真实 RC2、Android 和语音各自有额外前提。

```sh
npm ci --prefix relay
npm ci --prefix integrations/tobs --ignore-scripts
npm test
node test/http-smoke.mjs
node test/restart-acceptance.mjs
node --test test/plugin-dsh.test.mjs test/crew-artifact.test.mjs test/approval-lifecycle.test.mjs
npm test --prefix integrations/tobs
node windows/verify.mjs
node scripts/measure-local.mjs
```

基线对照先在空目录解出 829aa65，例如 `git archive 829aa65 | tar -x -C /path/to/empty`，然后运行 `node scripts/measure-local.mjs --compare /path/to/empty`。更多真实运行入口如下。

| 需要准备 | 运行 |
| --- | --- |
| Chromium、Python Playwright 和中文字体 | `CREWBOT_BROWSER=/usr/bin/chromium node scripts/desktop-acceptance.mjs --browser`、`python3 test/ui-browser.py /tmp/crewbot-ui --browser /usr/bin/chromium`、`python3 integrations/tobs/browser-check.py` |
| Windows 专用测试桌面和官方 RC2 | 按[桌面指南](DESKTOP.md)指定 CLI，运行 `node scripts/windows-desktop.mjs`。不要在私人桌面开启无人确认的操作权限 |
| [官方 DSH CLI 与 pnpm](DSH.md) | `npm run package:dsh`、`node scripts/dsh-rc2-smoke.mjs`。可选 `CREWBOT_DSH_BROWSER` 指向 Chromium 并安装 Node Playwright |
| [Ubuntu x64 本机模型](LOCAL-MODEL.md) | 终端一执行 `bash scripts/local-model.sh`，终端二执行 `node scripts/local-model-check.mjs` 及 `CREWBOT_BROWSER=/usr/bin/chromium python3 test/overnight-browser.py`。改用 `--dsh` 启动时运行 `node scripts/dsh-local-model.mjs` |
| [本机语音](VOICE.md)和本机模型 | `node integrations/voice/check.mjs`、`CREWBOT_BROWSER=/usr/bin/chromium node integrations/voice/browser-check.mjs`。分别加 `--file` 和 `--paired` 核验网页与配对通话审批 |
| 私有 Docker 网桥、Python 文件生成依赖 | [跨容器复验](TOBS.md)的 `python3 test/network-containers.py` 及准备好本机 1.7B 缓存后的 `python3 test/network-containers.py --model` |
| Linux 隔离桌面及真实推理 | [自主读屏、保存和交付](DESKTOP.md)的 `bash scripts/desktop-isolated.sh --model`，需要 4B 模型和隔离 X11 环境 |
| JDK 17、OpenSSL | `node mobile/checks/notifications.mjs` |

### 生成四件交付物

先按 [Android 构建说明](../mobile/BUILD.md)完成 SDK 34 和 JDK 17 设置。已提交的源文件用于 Windows 与源码包构建，请用干净检出。运行后对照 dist/PACKAGE.md 核验四份文件的 SHA-256。同仓库的 GitHub Actions 编译结果用临时调试签名，散列以各自的清单为准。未发布公开 Release。

```sh
(cd mobile && bash gradlew --no-daemon --max-workers=2 assembleDebug lintDebug)
mkdir -p mobile/dist
cp mobile/app/build/outputs/apk/debug/app-debug.apk mobile/dist/crewbot-shell-debug.apk
npm run package:dsh
python3 scripts/windows-package.py
node scripts/package.mjs --all
```
