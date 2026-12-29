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

实际运行记录见 [成功回执](evidence/local-model.json) 和 [下载的文件](evidence/meeting.txt)。总管和文员在同一个群，仅点名总管作答。文员单独接到中文工单，模型请求创建文件。待审批时停服、重新加载同一账本，核对原审批编号和参数散列，脚本只批准预期文件，模型收到工具回执。下载后与实际写入内容核对，再重复提交原请求并检查工单数仍为一。示例耗时 3.899 秒，模型已热身，包含自动审批。工单模型两轮共计输入 635、输出 64 个 token，不含聊天。没有云端模型费用，本机计算和下载仍消耗资源。

小模型有时会给出错误答复。最初要求“成功后只回复已写入”时，模型直接说“已写入”，没有工具请求或文件，文件验收失败。随后改用明确的文件名与目标内容，英文和中文请求分别通过。这一结果只说明工具链能打通，使用时请核对下载的具体内容和实际工具回执。
