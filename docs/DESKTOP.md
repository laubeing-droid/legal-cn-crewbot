# 浏览器和电脑操作

每个岗位在「同事」中只勾选需要的工具。在交办区交代目标、允许操作的应用与验收条件。网页填写、点击、提交、电脑读屏和输入都需要核对参数后逐次批准。关闭应用或网络中断时，先在进行中的任务查看回执。写入结果不明时先查目标，禁止重复提交。不要把凭据作为网页填写内容或交办文字。读取到的内容会进入任务上下文，可能发送给岗位配置的模型。

## 浏览器

DSH RC2 的 Playwright MCP、Chrome DevTools MCP 和 Stagehand 均在官方 packages/experimental 下。独立模式沿用仓内 CDP 工具，按岗位、任务隔离临时浏览器，空闲五分钟释放。Windows 可自动寻找 Edge，Linux 可指定环境变量。浏览器重启后要重新打开并检查页面，不能假定登录状态仍在。页面提交回执只证明已发起，继续读取结果核对。

```sh
CREWBOT_BROWSER=/usr/bin/chromium node scripts/desktop-acceptance.mjs --browser
```

本次使用真实 Chromium 与环回测试网页，工单 9c4b9be6-df02-4b3d-a354-880db099d624 的 4 次工具调用含 2 次测试驱动审批。填入 6，点击合计，读回 42 items。动作序列来自脚本。导航改为核对文档及加载状态，两个浏览器用例在同一台云机上从约 17.7 秒降至 1.3 秒，单次观测，实际速度取决于网页。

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

[Windows Server 2025 的独立检查](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52540064852/job/162555270826)中，Edge 与 DSH 原生桌面两个步骤通过。Edge 通过 CrewBot 的工单审批与 CDP 执行网页任务。桌面脚本调用 CrewBot 的 computerUse 与官方 RC2 cua-mcp，不经过模型或工单审批。脚本创建自己专属的 Windows Forms 应用，确认会话已解锁，按随机窗名选中应用，从 UI Automation 辅助树读到 Count 41，调用按钮默认动作，从辅助树和应用写出的文件分别核实 Count 42，最后执行重置。第一次匹配遗漏聚焦标记而失败，修复后通过。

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
