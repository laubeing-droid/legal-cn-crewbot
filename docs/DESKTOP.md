# 浏览器和电脑操作

每个岗位在「同事」中只勾选需要的工具。在交办区交代目标、允许操作的应用与验收条件。网页填写、点击、提交、电脑读屏和输入都需要核对参数后逐次批准。关闭应用或网络中断时，先在进行中的任务查看回执。写入结果不明时先查目标，禁止重复提交。不要把凭据作为网页填写内容或交办文字。读取到的内容会进入任务上下文，可能发送给岗位配置的模型。

## 让本机模型根据回执操作

先按[本机模型说明](LOCAL-MODEL.md)准备 Linux x64、Node 26、llama.cpp 和 Qwen3-0.6B Q4_K_M。第一个终端运行 `bash scripts/local-model.sh --dsh` 启用较大的上下文。本次在 127.0.0.1 的 19892 端口使用兼容 API，无需启动 DSH。等服务就绪后，在第二个终端执行以下命令。桌面部分需要下文列出的隔离 X11 依赖。

```sh
CREWBOT_BROWSER=/usr/bin/chromium node scripts/model-operations.mjs --browser East
CREWBOT_BROWSER=/usr/bin/chromium node scripts/model-operations.mjs --browser West
CREWBOT_DESKTOP_CAPTURE="$PWD/dist/agent-tools/model-entry.png" bash scripts/desktop-isolated.sh --entry
```

每次都启动临时团队，按普通工单交办。工具由岗位模型逐轮选择。脚本限制测试网页地址，批准范围限于目标仓库、指定文档和可核对的文件内容。脚本不会代填模型参数。测试数据由现场生成，使用真实 Chromium、Mousepad 和本地推理。审批由脚本核对并执行。运行记录和文件写入 `dist/agent-tools/`，同种复验会更新同名文件。

| 任务 | 发生的变化与核验 | 模型输入 / 输出词元 | 耗时 |
| --- | --- | --- | --- |
| [东仓](evidence/model-tools/east.json) | 原按钮 `#east-134` 在审批期间被替换。模型重新申请 `#east-420`，实际点击一次，下载[运单号 221211](evidence/model-tools/east.txt) | 3329 / 131 | 13.535 秒 |
| [西仓](evidence/model-tools/west.json) | 原按钮 `#west-358` 换成 `#west-518`，实际点击一次，下载[运单号 773896](evidence/model-tools/west.txt) | 3334 / 131 | 38.249 秒 |
| [编辑原文档](evidence/model-tools/model-entry.json) | 从[实际窗口](evidence/model-tools/model-entry.png)读到 34732，模型请求录入并保存。独立读回[磁盘文件](evidence/model-tools/saved.txt)，逐字比对且未重复录入 | 1807 / 96 | 8.729 秒 |

网页是本机测试站点，测试脚本在批准前让站点更新控件。工单保留首次点击失败的记录，状态为 `completed`，核验栏为 `tool_errors`。两份文件均有独立的写后读回记录，下载散列一致。早期模型曾把失效按钮改选成另一个仓库，被测试审批拦下。现在控件变化时会附带原标签的候选项。每次操作仍需独立审批。桌面工单直接修改打开的文档，工具只确认按键发出，工单核验栏为 `response_only`。独立文件校验由验收脚本完成。

**组合任务**。执行 `bash scripts/desktop-isolated.sh --model`，要求同一工单先保存原文档，再创建只含五位数字的 `invoice.txt`。0.6B 模型曾在[保存前申请交付](evidence/model-tools/blocked-save.json)，也曾[混入光标和重复的 OCR 行](evidence/model-tools/blocked-ocr.json)。审批均拒绝，保留这项严格检查。使用小模型时建议分别交办，核对原应用里的保存状态和实际附件内容。以上结果不代表 Windows 自主操作或无人值守的普遍成功率。

### 在同一工单里保存桌面文档再交付文件

本次 [4B 本机模型工单](evidence/model-tools/model-desktop.json)在隔离 Linux 桌面读到随机生成的 32345。模型选择了读屏、录入、保存和新建文件。保存待审时关闭并重启 CrewBot，核对原审批完整恢复后继续。四次动作与回执逐项对应，未重复输入。脚本在批准新建文件前独立读取[编辑器保存的文件](evidence/model-tools/editor-4b.txt)，核对原文和新增的五位数字，再从同一工单下载 [invoice.txt](evidence/model-tools/invoice.txt)，核验内容和 SHA-256。[窗口截图](evidence/model-tools/model-desktop.png)可与文件对照。

本次工单耗时 130.920 秒，输入 3075 词元，输出 135 词元，不计下载和加载模型。模型运行在本机 CPU，未调用收费推理服务。测试仅覆盖该隔离窗口和英文任务。原文保存由验收脚本通过磁盘检查，产品内的 `artifact_verified` 仅针对另交的附件。

较大模型的复验入口使用 [llama.cpp b13801](https://github.com/ggml-org/llama.cpp/releases/tag/b13801)（MIT），只监听本机。Linux x64 需准备 curl、tar、sha256sum，首次下载约 2.5 GB，合并分块时预留 6 GB。第一终端执行 `bash scripts/desktop-model.sh`，另开终端执行 `curl -fsS http://127.0.0.1:19896/health`，状态为 ok 后运行以下命令。测试后按 Ctrl+C 停服。模型无鉴权，测试期间不要打开来历不明的网页。

```sh
export CREWBOT_TOOLS_MODEL=Qwen3-4B-Instruct-2507
CREWBOT_DESKTOP_CAPTURE="$PWD/dist/agent-tools/model-desktop.png" bash scripts/desktop-isolated.sh --model
```

[Qwen3](https://github.com/QwenLM/Qwen3) 开放权重按 Apache-2.0 授权。脚本使用 [Dream 提供的 Unsloth 4B Q4_K_M 分块](https://github.com/dream-gh-org/dream-models/releases/tag/brain-qwen3-4b-instruct-2507-q4km)，核验每段和合并后 SHA-256，使用端口 19896。若需对照 [Rambla 的 1.7B Q4_K_M](https://github.com/Angusatgithub/rambla-models/releases/tag/models-v4)，两个终端都先执行 `export CREWBOT_TOOLS_MODEL=Qwen3-1.7B`，改用端口 19895。模型缓存位于 `~/.cache/crewbot/local-llm`，模型和引擎均不随包分发。1.7B 测试中，模型读到 26325 却想输入 53261，[被验收审批拒绝](evidence/model-tools/blocked-number.json)。

## 浏览器

DSH RC2 的 Playwright MCP、Chrome DevTools MCP 和 Stagehand 均在官方 packages/experimental 下。独立模式沿用仓内 CDP 工具，按岗位、任务隔离临时浏览器，空闲五分钟释放。Windows 可自动寻找 Edge，Linux 可指定环境变量。浏览器重启后要重新打开并检查页面，不能假定登录状态仍在。页面提交回执只证明已发起，继续读取结果核对。打开与读取页面时会提供至多 32 个可见控件的标签和 CSS 选择器，不读取输入值作为标签。点击会附上当时可见的短文本。页面跳转、标签改变、控件失效或存在多个匹配项时先停下核对。明确未发出的动作可由模型修正后重新提审，已经发出但结果不明的动作仍冻结。

```sh
CREWBOT_BROWSER=/usr/bin/chromium node scripts/desktop-acceptance.mjs --browser
```

本次使用真实 Chromium 与环回测试网页，工单 b3d32b0e-fa85-45e2-b30e-1c64701a3efa 的 4 次工具调用含 2 次测试驱动审批。填入 6，点击合计，读回 42 items。动作序列来自脚本。导航改为核对文档及加载状态，两个浏览器用例在同一台云机上从约 17.7 秒降至 1.3 秒，单次观测，实际速度取决于网页。

## DSH 官方桌面

在可信本机安装官方发行，再为启动 CrewBot 的会话指定 CLI。可先只做探测，不需要模型密钥。
```powershell
npm install --prefix "$env:LOCALAPPDATA\CrewBot\dsh" @deepseek-ai/dsh@0.4.0-rc.2
$env:CREWBOT_DSH_CLI = "$env:LOCALAPPDATA\CrewBot\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js"
node scripts/desktop-acceptance.mjs --dsh
```
工具通过官方 cua-mcp profile 的 stdio 协议调用。检查输出的工具名和权限信息，未列 cua_run_code 就没有原生操作能力。Linux 现场取得 dsh_cua 0.4.0-rc.2，调用了参考和重置，宿主明确不支持操作。原生 Windows x64 和 macOS 需要在已解锁的交互桌面执行。若有受限专用账户且接受 DSH 端自动放行应用和键鼠权限，才可由机主显式设置 DSH_CUA_CONSENT=allow 并重启服务。不要在含私人资料的日常桌面启用。CrewBot 侧仍逐次审批。只授权 computer_use 的岗位依次调用 reference、program 和 reset，先用计算器验证 6 × 7 和读回 42。程序由宿主解释，审阅完整输入，拒绝任何越界访问。撤销时删除该变量、取消岗位勾选并重启。macOS 未验。

每张工单使用自己的桌面程序上下文。切换同一岗位的工单、重启服务或工具连接断开后，先重新读取接口说明和应用状态，不能沿用上次的窗口对象。连接初始化、工具发现和执行合计最多等待 14 秒，超时会关闭连接。程序已发出但执行中报错时，工单冻结，先核对应用里实际发生的动作。再次批准只适用于确认未执行且系统允许重新提审的操作。

`node --test test/desktop-mcp.test.mjs` 会用临时 stdio 进程测试超时断开、失败回执、结构化结果、拒绝无权限操作和跨任务隔离。此项测试使用协议样例。

## Windows 隔离桌面实测

[Windows Server 2025 隔离桌面](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52550355264/job/162590760624)上实跑 Edge 与官方 RC2 原生桌面。脚本在已解锁的临时账户创建专用 Windows Forms 窗口，使用预定的模型响应和审批处理器驱动真实工单。先读接口说明，用 UI Automation 读 Count 41，调用按钮默认动作。第三步后关闭 CrewBot，重新打开同一工单，建立新的桌面连接，重新定位窗口，读到 Count 42，再执行重置。共 6 次单项审批。窗口独立写出的文件也必须是 Count 42。最早匹配遗漏了聚焦标记，另一次窗体启动未赶上等待期限。修正匹配、路径和就绪检查后通过。

仅在不含私人内容的独立测试账户中复验。按上文安装 RC2 并指定 CREWBOT_DSH_CLI。先在普通桌面运行 Edge 测试，确认隔离桌面可授权后再在新建的临时 PowerShell 中执行桌面测试。

```powershell
node scripts/desktop-acceptance.mjs --browser
$env:DSH_HOME = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
$env:DSH_CUA_CONSENT = 'allow'
try { node scripts/windows-desktop.mjs } finally { Remove-Item Env:DSH_CUA_CONSENT,Env:DSH_HOME }
```

## Linux 独立桌面验收

仅供隔离 X11 会话。安装 Python 3、python-xlib 0.33、ImageMagick、Tesseract 英文数据、Mousepad。已有 Xvfb、xauth、mcookie、xwininfo 时，在仓库根目录执行 `bash scripts/desktop-isolated.sh`，脚本创建只允许本地访问的独立虚拟显示器、临时主目录和空白文档。专用的 Xorg dummy 测试机亦可执行。若需保留验收窗口截图，先创建输出目录，再设置 `CREWBOT_DESKTOP_CAPTURE` 为 PNG 文件路径。

手动复验时，打开一个专用空白文件，确认焦点、窗口号及输入法为英文。不要用现有文档。此适配器仅支持单个指定窗口的 OCR、输入英文数字空格和 Ctrl+S。输入会改变该窗口，专用显示器不能有其他应用抢焦点。
```sh
export CREWBOT_TEST_DOCUMENT="$(mktemp --suffix=.txt)"
mousepad --disable-server "$CREWBOT_TEST_DOCUMENT" &
xwininfo -root -tree
# 用刚创建的文档窗口号替换 0x200003
CREWBOT_X11_WINDOW=0x200003 node scripts/desktop-acceptance.mjs --mousepad
```
云机独立 Xorg 虚拟屏实测工单 238118c7-5071-42d0-836d-d1dd1163888b。5 次动作分别由脚本核对参数并审批。首次复验时 Tesseract 整块文字模式漏掉菜单下方的正文，切换为稀疏文字模式后通过。输入时先拒绝不支持的字符，再改用允许的文本。保存前关闭并重新启动 CrewBot 服务，沿用原工单和审批。账本中 5 对调用与回执逐一匹配，OCR 和实际保存的文件均读到 Review 73，未重复输入。动作序列由脚本指定。[窗口实图](evidence/linux-mousepad.png)。此用例不替代 Windows 验收。
