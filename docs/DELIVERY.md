# CrewBot 自托管原型验收

基线为 `829aa6500c02c1a3a41dfc9f80268f44a2fd29fe`，施工分支为 `codex/cloud-crewbot-optimization`。版本号沿用 0.2.0-rc.5。请以包内 VERSION.txt、打包清单的提交与 SHA-256 区分构建。原仓 LICENSE 保持不变，未发布公开版本。

## 下班前与第二天

从 [Windows 上手](WINDOWS.md) 开始。首次可用隔离的体验团队练习审批。要完成自己的工作请连接真实模型。可以给两个同事分别配置接口、模型、推理强度、输出上限和工具，群里只点需要的人。切换接口源时会清空旧凭据引用，默认 DeepSeek 密钥限官方地址。

1. 需要文件时勾选“必须交付文件”，写清文件名、应包含什么、可在哪个工作区操作。只想得到文字时不用勾选。有需要时仅给可信岗位开放工作区内新建且不覆盖的权限，随时可撤销。修改、删除、命令、外发和电脑操作仍逐次审批。
2. 让主机开机并保持服务运行。可关浏览器或离开手机。要远程审批先配置[手机私网连接](MOBILE.md)。未审批的动作会等候，不会擅自代批。手机系统提醒目前只覆盖开启直连后台服务后的待审项。其他重要提问仍要进工作台查看。
3. 第二天打开“总管”查看岗位和任务，再进“已核验文件”下载。文件核验确认写入后能读回相同内容，业务质量仍需抽查。未拿到文件时至多补问一次，仍缺件会受阻。只有文字回执的任务单独列出。
4. 看“待审批”与“受阻”。服务重启后查原工单。过期且尚未执行的审批可在原单重新申请。已有拒绝或结果未知的操作不会因此恢复执行。先核对外部真实结果，再决定是否续办。停手保留历史，不能撤回已经发出的消息。电脑断电期间不运行，登录后要重新启动，或按 Windows 说明自行配置登录启动。

## 实测范围

| 场景 | 结果与边界 |
| --- | --- |
| Windows x64 | [Windows Server 2025 构建与解压检查](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52540064852)通过。内置 Node 26.13.1 在中文路径运行，检查用户 DPAPI、匿名拒绝、复用进程、停服、待审恢复、批准、真实文件、去重、快照、错误密码、禁止覆盖、恢复后凭据更替和分岗记忆。测试岗位为合成岗位。 |
| 独立版真实推理 | [Qwen3-0.6B 本机模型](LOCAL-MODEL.md)运行两个岗位，群内单独点名总管。文员请求新建文件，在待审时重启，按原审批核对后放行，验证下载字节和同号去重。[实际文件](evidence/meeting.txt)与[执行记录](evidence/local-model.json)。 |
| DSH 插件 | [官方 RC2](DSH.md) 在临时 Web 配置下实装。9 项检查含登录和未授权拒绝、浏览器键盘进入、宿主工具权限、重启换令牌、标准 Agent 交办、原单审批、实物下载、禁用和移除。该轮模型响应和允许一次的审批人由测试脚本控制。另用真实 Qwen 经宿主模型接口走[两岗位工单和重启](evidence/dsh-required.json)。 |
| 浏览器与应用 | [脚本和实图](DESKTOP.md)。真实 Chromium 和 Windows Edge 填写环回测试网页并读回 42 items。Linux Mousepad 拒绝不支持的输入后继续保存，OCR 和磁盘均读回 Review 73。Windows RC2 通过原生辅助功能从 41 操作到 42，按钮产生的独立文件核实一致。动作顺序由测试脚本指定。 |
| 语音 | [流程与复验](VOICE.md)。真实本机 VAD、ASR、TTS 与本机语言模型跑通任务、回执及挂断纪要，浏览器使用合成语音和模拟麦克风。打断和需批写入有受控协议测试。 |
| 跨机与手机 | [Tobs 来源与接入](TOBS.md)。同一台云机两个独立主机进程，真实 Noise LAN 消息、双向准入、接单、审批、写文件、检查回传、去重和撤权。自动交换范围限文字，回传前由本人确认，文件留在承办端。移动视口验证配对及下载。Java 客户端通过临时 HTTPS 事件、断线重连、审批消除与撤权。 |
| 界面 | [#177 逐项检查和截图](UI.md)覆盖 Chromium 桌面 1300、触摸视口 390 和 320 像素，各 26 个视图。辅助树累计 1,525 次控件检查。含键盘、确认与取消、任务、审批、下载、记忆纠正恢复、例程和密钥换源。真实屏幕阅读器播报与实体手机未验。 |
| 回归 | [功能清单](FEATURE-CHECKLIST.md)、[缺陷映射](defect-probe-map.md)。PIT-9 保留长聊天纪要，PIT-10 仅注入本群授权记忆，PIT-11 区分待审批与普通通知，PIT-12 统一附件下载。例程从模型创建时默认暂停。不同主机不自动复制记忆。已删除的身份不允许新岗位复用。 |

## 基线与复测

同一台 Linux x64 云机，Node 26.13.1。根运行时无外部 npm 依赖。以下用例数包括主动跳过的测试。服务端实际安装和单独实测见上表。

| 检查 | 基线 | 施工后 |
| --- | --- | --- |
| 默认 npm test | 218 项，213 通过，1 失败，4 跳过 | 240 项，236 通过，0 失败，4 跳过 |
| 明确指定 Chromium 与 RC2 运行目录 | 未作同项比较 | 240 项，238 通过，2 跳过 |
| HTTP 冒烟 | 16/16 | 16/16 |
| 重启 | 4/4 | 4/4 |
| DSH 组件 | 3/3 | 5/5 |

默认跳过两个需浏览器的用例、一个需真实 DSH 的用例和一个不支持隔离系统的分支。指定运行环境后仅跳过不支持隔离系统和未配置浏览器的反向用例。两轮均使用真实 /usr/bin/bwrap。基线的白名单命令失败源于隔离内无法找到当前 Node，现已只读挂载当前运行时。中间复测暴露极早取消会遗留创建中的隔离子进程，已独立进程组收尾，增加连续 8 次短超时及下一次成功读取检查。

### 耗时、内存与费用

[原始样本](evidence/before.json)与[施工后样本](evidence/after.json)来自同一脚本，每组 5 个新进程取中位数。每个进程用空账本、两岗位、固定模型答复和回环 HTTP。预热 10 次后读取 200 次状态。每组顺序提交 40 项工作，等候全数完成且确认恰好调用模型 40 次。

| 指标 | 基线 | 施工后 |
| --- | ---: | ---: |
| 导入服务至监听，毫秒 | 136.349 | 117.806 |
| 状态读取 p50，毫秒 | 0.809 | 0.674 |
| 状态读取 p95，毫秒 | 2.537 | 1.386 |
| 40 张工单总时长，毫秒 | 583.449 | 473.135 |
| 结束时进程 RSS，含客户端，MiB | 107.199 | 109.922 |

该组内存上升约 2.7 MiB。时间受宿主负载影响，未测整夜峰值或并发上限。两组基准均无供应商账单。真实独立模型一次热机工单两轮上报输入 635、输出 64 词元，含自动审批约 3.9 秒。缺件补问会多消耗一次调用。总管显示工单实际报告量，不包含所有聊天、服务端搜索及音频费用。未取得真实账单，不推算人民币节省。Windows 包增加内置运行时。可选验证模型首次下载约 410 MB，本机语音模型另约 245 MB，均未随包分发。

## 仍需现场验证或处理

- **本人 Windows 10/11**。未在个人电脑实测鼠标双击、复制口令、隐藏输入真密钥、换账号恢复或系统重启。请在解压目录双击“验证安装.cmd”，按 [Windows 步骤](WINDOWS.md)测试。便携版无额外发布签名。Windows 原生命令没有 Linux 的 bwrap 隔离，只给可信岗位配置确切命令。DPAPI 不防同一用户下的其他程序。聊天与工作文件按原样存放，备份密码只保护记忆密钥和清单完整性。
- **实体设备及外部网络**。云机没有连接手机，没有可用的硬件虚拟化设备。Android 为调试签名包，iOS 走浏览器。按[真机脚本](../mobile/BUILD.md)运行 `adb devices` 和 `adb install -r dist/crewbot-shell-debug.apk`，测试后台通知、锁屏、重启、Keystore、麦克风、下载和撤销。不同调试签名无法直接覆盖安装。没有实测两台物理电脑或公网中继。两端运行 `node integrations/tobs/setup.mjs`，根据[网络指南](TOBS.md)测试 LAN、Tailscale 和 Connect。后两者需要本人授权网络或账号。暂无自动跨主机传输附件。
- **第三方凭据**。未登录真实 Slack、Discord、飞书、QQ、微信。五种渠道的受控传输使用官方适配器和模拟平台，真实收发需在 DSH Web 设置里绑定测试账号，按[渠道接入](TOBS.md)限定发送人和会话。未测试付费模型、DeepSeek 搜索与豆包真端点。按[语音指南](VOICE.md)配置后运行 `node integrations/voice/check.mjs --doubao order.pcm`。本机语音曾将“请交办”听成“新交办”，也有同音误写。建议说“安排任务”，重要动作在批准前核查转写。未做真实私人数据迁移。
- **失败与改正**。最初 Windows 打包失败，定位到 PowerShell 模块路径，已限定系统内置模块并实测 DPAPI。首次 DSH 桌面检查没识别已聚焦按钮，已按官方树格式修正。早期小模型只说“已写入”却没有文件，现有强制文件交付检查。DSH 对接 llama.cpp 时曾遇到消息流格式及上下文配置失败，改用经验证的 [OpenAI 兼容接口与上下文设置](LOCAL-MODEL.md)。不能保证模型每次调用都正确。
- **界面对照**。云机请求 Grok Bot 产品页返回 403，未实测其私有云和移动端交互。依据可读的仓内流程和业主提供的 #177 要求设计，未使用专有素材。未取得 Juscite 私仓设计资产，缺少品牌标志、色板与状态色值、字体及回退顺序、字号字重行高、间距单位、图标网格和线宽、圆角阴影、菜单和弹窗尺寸、焦点环、动效时长与缓动曲线。没有宣称逐像素一致或所有辅助技术均已通过。未修改 Juscite。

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

基线对照先在空目录解出 829aa65，例如 `git archive 829aa65 | tar -x -C /path/to/empty`，然后运行 `node scripts/measure-local.mjs /path/to/empty`。更多真实运行入口如下。

| 需要准备 | 运行 |
| --- | --- |
| Chromium、Python Playwright 和中文字体 | `CREWBOT_BROWSER=/usr/bin/chromium node scripts/desktop-acceptance.mjs --browser`、`python3 test/ui-browser.py /tmp/crewbot-ui --browser /usr/bin/chromium`、`python3 integrations/tobs/browser-check.py` |
| Windows 专用测试桌面和官方 RC2 | 按[桌面指南](DESKTOP.md)指定 CLI，运行 `node scripts/windows-desktop.mjs`。不要在私人桌面开启无人确认的操作权限 |
| [官方 DSH CLI 与 pnpm](DSH.md) | `npm run package:dsh`、`node scripts/dsh-rc2-smoke.mjs`。可选 `CREWBOT_DSH_BROWSER` 指向 Chromium 并安装 Node Playwright |
| [Ubuntu x64 本机模型](LOCAL-MODEL.md) | 终端一执行 `bash scripts/local-model.sh`，终端二执行 `node scripts/local-model-check.mjs`。改用 `--dsh` 启动时运行 `node scripts/dsh-local-model.mjs` |
| [本机语音](VOICE.md)和本机模型 | `node integrations/voice/check.mjs`、`CREWBOT_BROWSER=/usr/bin/chromium node integrations/voice/browser-check.mjs` |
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
