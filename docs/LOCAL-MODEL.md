# 本机模型实测

验收使用 Linux x64、Node 26.13.1、[llama.cpp b13801](https://github.com/ggml-org/llama.cpp/releases/tag/b13801)（MIT）与 [Qwen3-0.6B Q4_K_M](https://www.npmjs.com/package/tripilot-model-qwen/v/0.1.0-alpha.1)（Qwen / Unsloth，Apache-2.0）。npm 包是第三方拆分的原始模型文件。复验脚本保留许可与来源，核对模型与 llama.cpp 压缩包的 SHA-256，不执行该 npm 包代码。模型和推理引擎不随 CrewBot 分发。

在可信的 Ubuntu x64 测试机安装 Node 26、npm、curl、tar 和 sha256sum，预留约 1.5 GB 空间。在仓库根目录，先运行以下命令。

```sh
bash scripts/local-model.sh
```

首次下载约 410 MB。默认缓存位于 ~/.cache/crewbot/local-llm。等到模型加载并监听 127.0.0.1:19891 后，另开终端在仓库目录执行以下命令。

```sh
node scripts/local-model-check.mjs
```

脚本使用单独的临时团队，不需要 API 密钥。模型服务只在本机监听，未启用鉴权，测试期间不要打开不可信网页或转发端口。验证后回到第一个窗口按 Ctrl+C 停止模型。工作台使用同样配置时，地址填 http://127.0.0.1:19891/v1，模型填 Qwen3-0.6B，协议为 Chat Completions，凭据变量名留空。

实际运行记录见 [成功回执](evidence/local-model.json) 和 [下载的文件](evidence/meeting.txt)。总管和文员在同一个群，仅点名总管作答。文员单独接到中文工单，模型请求创建文件。待审批时停服、重新加载同一账本，核对原审批编号和参数散列，脚本只批准预期文件，模型收到工具回执。下载后与实际写入内容核对，再重复提交原请求并检查工单数仍为一。示例耗时 5.114 秒，模型已热身，包含群聊、重启和自动审批。工单模型两轮共计输入 635、输出 64 个 token，不含聊天。没有云端模型费用，本机计算和下载仍消耗资源。

小模型有时会给出错误答复。最初要求“成功后只回复已写入”时，模型直接说“已写入”，没有工具请求或文件，文件验收失败。随后改用明确的文件名与目标内容，英文和中文请求分别通过。这一结果只说明工具链能打通，使用时请核对下载的具体内容和实际工具回执。

如果必须拿到文件，请在交办时勾选“必须交付文件”。没有文件回执时系统会补问一次，仍无回执则阻塞。重跑上面的中文误报任务，审批后取得了 48 字节的会议通知。变更文件或恢复工单的自动测试为 `node --test test/crew-artifact.test.mjs`。

## DSH Web 宿主复验

先按 [DSH 指南](DSH.md) 安装官方 RC2 CLI 与 pnpm。第一个终端运行 `bash scripts/local-model.sh --dsh`，等待 127.0.0.1:19892 加载完成。另开终端在仓库根目录执行以下命令。

```sh
npm run package:dsh
node scripts/dsh-local-model.mjs
```

脚本在 dist 目录写入 dsh-local-model.json。使用隔离的 Web 配置，自动安装并移除插件，在宿主设置名为 crew-local 的 llm-pi-ai 兼容接口。模型运行在本机，使用随机临时占位凭据，不连接云端模型。模型服务按 Ctrl+C 退出。

[实测记录](evidence/dsh-local-model.json) 包括两张工单。第一张由总管回答算术题。第二张由文员请求写入会议通知，停掉并重启 DSH Web 后继续等待原审批。脚本按文件名和内容精确匹配后批准，实际下载文件并核验，随后重复提交同一请求验证去重。两岗位模型共计输入 700、输出 79 个 token。此次使用已认证的宿主工单 API 交办。DSH 标准 Agent 内的权限测试见 DSH 指南。

两种失败配置也做过实测。连接 llama.cpp 的 Messages 接口时，流式工具开始事件缺少 RC2 DeepSeek 解析器要求的 input 对象，文本成功但写入失败。切换到宿主的 openai-completions 接口后，初始 4096 上下文与 512 最大输出配置只发出 1 个输出 token，未得到完整回复。复验入口将服务端上下文和宿主模型上下文统一为 16384，模型能力上限为 4096，岗位实际请求上限仍为 512。

另一次[指定文件交付的宿主实测](evidence/dsh-required.json)也通过了重启与核验。当前脚本显式要求必须交付文件。

## 从浏览器建团队到下载

启动上面的本机模型，再安装 Python Playwright、系统 Chromium 和中文字体。以下命令会创建独立的临时账本，测试中会强制终止它自己启动的 CrewBot 进程。

```sh
CREWBOT_BROWSER=/usr/bin/chromium python3 test/overnight-browser.py
```

在真实界面新建两名 API 同事，群内只让核对员作答。给文员交办时，在服务器受理后切断响应，刷新并再次提交相同任务。核对只有一张工单，在待审批时强制终止进程。用相同账本重启，换到手机宽度的浏览器查原单、审批。脚本随后改写工作区副本，再从历史查找文件名，核对下载文件与原交付一致，工具只调用一次。手机宽度的浏览器以主机账户登录，独立设备配对另测。

[群聊](evidence/overnight/group.png) · [历史下载](evidence/overnight/received.png) · [下载原件](evidence/overnight/meeting.txt) · [文件散列及回执](evidence/overnight/result.json)
