# DeepSeek Harness 0.4.0 RC2 与 CrewBot

普通用户直接运行 CrewBot 即可。已在使用 DSH 的用户可把同一个工作台安装到 Web 宿主。也可让独立版 Linux 岗位调用隔离的 DSH 进程。

## 在 DSH Web 中使用团队

在运行 DSH 的电脑准备 Node.js 26、pnpm 和官方 CLI。已有 RC2 时跳过第一条安装命令。

```sh
npm install --global @deepseek-ai/dsh@0.4.0-rc.2
dsh --version
pnpm --version
```

核对版本为 0.4.0-rc.2。若从源码安装，在 Git 检出根目录执行 `npm run package:dsh`。如果已有压缩包，请保留 tgz 文件，进入其所在目录，以下路径相应去掉 `./dist/`。可先对照同名 .sha256 文件核验下载。

```sh
dsh web --dump-config
dsh plugin --profile web add ./dist/crewbot-0.2.0-rc.5.tgz
dsh web
```

1. 用 DSH 启动时给出的私人登录链接登录 Web，不要转发该链接。首次使用请在 DSH 设置里配好可用模型。
2. 在同一浏览器、同一端口，将登录后的地址路径改成 `/api/crewbot/ui`。点「复制口令」，再点「进入 CrewBot 工作台」，粘贴口令并连接。入口只给已认证的宿主所有者使用。工作台监听本机环回端口，重启后从 DSH 入口重新进入。
3. 初始岗位为「总管」，可在同事页增设岗位。没有单独填写接口或凭据引用的 API 岗位使用宿主模型。可以单独设该供应商支持的模型名、推理强度和输出预算。若配置了独立 API 地址或凭据引用，则使用 CrewBot 的直连 API 配置。实际费用跟随所选模型。
4. 在 DSH 标准会话中要求「用 crewbot_assign 交办一项任务给 chief，返回工单号」。确认宿主的一次性交办请求。也可直接在工作台交办。文件写入等动作仍走 CrewBot 自身的授权和审批，建议先试写一个新文件并下载核对。需要文件时，指定 `requireArtifact` 为 `true`。岗位必须有新建或编辑文件权限。
5. 原 DSH 会话可用 `crewbot_ticket_status` 查询进度。填工单号 `ticketId` 或交办时指定的 `requestId`，二选一。工作台「任务」可查看全部进度。工具仅查本 DSH 会话交办的工单。确认工具返回的 `verification` 为 `artifact_verified` 再领取文件。`response_only` 只表示已回复文字。要求文件但模型只回复文字时，系统提醒一次，仍未写入则暂停并标记 `artifact_missing`。没有审批渠道时，宿主工具拒绝新交办。

**交办时请指定唯一请求号**，例如 `meeting-2026-12-30-01`。断线没收到工单号时，回到原 DSH 会话，要求「用 crewbot_ticket_status 查询 requestId 为 meeting-2026-12-30-01 的任务」。即使关掉并重启 DSH Web，仍能找回该工单。原请求号和原参数一起重发只会读回已有记录，CrewBot 不再申请一次新交办，宿主额外的权限策略仍然有效。变更岗位、目标或文件要求请另开新单。工具返回的 `artifacts` 列出已核验文件名、字节数与 SHA-256。未指定请求号且丢失回执时，先到工作台确认，避免重复交办。

[DSH 入口](evidence/dsh-entrance.png) · [进入工作台](evidence/dsh-team.png)

### 禁用、恢复和移除

先停 DSH Web。临时禁用时，新建独立文件 `crewbot-off.yml`，内容如下。

```yaml
- id: crewbot
  disabled: true
```

执行 `dsh web --patch ./crewbot-off.yml`。下次用普通 `dsh web` 即可恢复。要卸载时，停服后执行以下命令。

```sh
dsh plugin --profile web remove crewbot
dsh web --dump-config
```

配置中应不再有 `crewbot/dsh-rc2`。本机账本、工作区、产物和角色记忆会保留。首次启动前可用 `CREWBOT_DSH_DATA` 指定一个新目录。默认位置是进程的 `DSH_HOME/crewbot-dsh-data`，没有 DSH_HOME 时使用用户主目录下的 `crewbot-dsh-data`。不能与正在运行的独立实例共用同一目录。备份前请完全停服。配置 `CREWBOT_MEMORY_KEY` 后，恢复记忆仍需原密钥。

### 技术边界

- 入口 `src/dsh-rc2.mjs` 从宿主解析 `@deepseek-ai/dsh-tools` 和 `@deepseek-ai/dsh-llm`，使用 RC2 的 `defineTool`、`tools/pre-execute`、`agentDefaultModel.currentSelection`、`llm.prepareCall` 和 `BlockAssembler`。团队与界面由同一 `startServer` 实例提供。宿主通过 `ctx.effect` 管理实例与 HTTP 路由的卸载。
- Web 所有者可用 `GET /api/crewbot/state`、`GET|POST /api/crewbot/tickets`、`GET /api/crewbot/ticket?id=工单号`。在这个接口交办的任务也可用 `GET /api/crewbot/ticket?requestId=原请求号` 找回。交办需 JSON，字段含 `goal`、可选的 `botId`、`requestId`、布尔值 `requireArtifact`（默认 `false`）。同一请求号更改文件要求会返回 409。宿主登录和工作台令牌分别校验。勿把 DSH 所有者权限授予不受信任的远程用户。
- DSH 标准 Agent 负责宿主工具调用及其权限。工单内的模型请求只提供当前岗位获准的 CrewBot 工具，不会给后台任务继承任意 DSH Shell。DSH IM 服务如已安装，可由可选网络适配器使用。插件模式不自动连接独立版的手机中继。
- 仅针对 RC2 的 Web profile 验收。未验证原生 Windows、DSH Desktop、生产账户或真实付费端点。插件工作台需在运行 DSH 的设备上打开。关闭页面不会停止任务，结束 DSH 进程会停止插件。重启后由持久化账本处理续作与未知写入。

## 复验插件

在 Node 26、pnpm 11 和 PATH 中有 dsh 的环境执行。脚本生成新的临时 DSH HOME，在本机启动 Web 宿主、验证并清理。需要网络安装依赖，不使用个人模型密钥。

```sh
npm run package:dsh
node --test test/plugin-dsh.test.mjs
node scripts/dsh-rc2-smoke.mjs
```

可选真实浏览器步骤需要已有 Node Playwright 与 Chromium。Linux 示例：

```sh
mkdir -p dist/dsh-check
CREWBOT_DSH_BROWSER=/usr/bin/chromium CREWBOT_DSH_CAPTURE=dist/dsh-check node scripts/dsh-rc2-smoke.mjs
```

云端已在 Linux x64、Node 26.13.1、pnpm 11.25.0、官方 DSH 0.4.0 RC2 上执行。安装、加载、匿名 401、登录、Chromium 键盘进入工作台、包内 Tobs 回环传输启动、宿主 LLM 请求去重、无审批时工具拒绝、状态工具查询、标准 Agent 交办、等待写入审批期间退出并重启 Web、旧工作台口令拒绝、同一网络身份和审批记录读回、工单审批、真实文件写入和下载核对、禁用 404 与移除均通过。模型返回使用本地 Messages SSE 测试服务。一次性批准由仅挂在测试代理的受限应答器返回，写入由脚本按审批编号和参数散列批准，未模拟真人点击。测试插件只在一次性 profile 内生成，不进入安装包。

断线复验还通过 RC2 的 `ctx.agents.resume` 在待审批和已完成两个时点打开原会话，凭请求号找回同一工单，重发时没有再次请求批准。篡改文件要求被拒绝。脚本核验账本中只有一次创建和一次对应回执，模型续写时收到真实文件散列。指定 `CREWBOT_DSH_CAPTURE` 后，本地会保存 `dsh-rc2.json` 记录。

另用本地 Qwen3-0.6B Q4_K_M 通过实际 RC2 Web 的 `llm-pi-ai/openai-completions` 接口验证。给文员交办时，在 `POST /api/crewbot/tickets` 中设置 `requireArtifact: true` 并指定文件名和内容。等待写入审批时退出并重启 DSH，放行原审批，下载 meeting.txt 后核对 57 字节的中文通知。两岗位两单共用输入 729、输出 79 个 token。仓库的 docs/LOCAL-MODEL.md 说明相同推理服务的安装与基础实测，运行 `node scripts/dsh-local-model.mjs` 时已指定文员必须交付文件，并在重启后用原请求号找回待审批工单。宿主标准 Agent 的交办工具路径另由本地 Messages 测试服务检验。

## 独立版的可选 Linux 文本岗位

需要可运行的 /usr/bin/bwrap 与单独的新目录。无需同时启动 DSH Web。设置后在机器人配置里选择 `backend: "dsh"`，用 `keyEnv` 指向有权限的岗位密钥变量名，如 `DSH_NOTES_KEY`。不要把密钥正文写入文件或提交到仓库。

```sh
export PANGDUN_DSH_SANDBOX="$HOME/crewbot-text-box"
mkdir -p "$PANGDUN_DSH_SANDBOX/install"
npm --prefix "$PANGDUN_DSH_SANDBOX/install" install --save-exact --ignore-scripts @deepseek-ai/dsh@0.4.0-rc.2
export PANGDUN_DSH_PACKAGE="$PANGDUN_DSH_SANDBOX/install/node_modules/@deepseek-ai/dsh"
export PANGDUN_DSH_VERSION=0.4.0-rc.2
export PANGDUN_DSH_ENABLE=1
export PANGDUN_DSH_ISOLATION=linux-bwrap
PANGDUN_TEST_DSH_ROOT="$PANGDUN_DSH_SANDBOX" node --test test/dsh.test.mjs test/dsh-optional.test.mjs
```

Linux 验收 8/8 通过。实际 CLI 在隔离目录使用 `--profile headless --permission-mode read-only --approval-policy never -`，本机合成 Messages 服务收到一条 POST、零工具声明，回执为 `DSH_LOOPBACK_OK`。仅挂载本岗位数据目录可写，使用独立主目录、只读安装树、固定补丁。保留旧版 0.2.2-rc.5 的独立策略文件。网络仍可访问指定模型端点，bwrap 不提供出站隔离。取消不会撤回外部已收请求或费用。

## 官方依据

[DeepSeek Harness 0.4.0 RC2 源码](https://github.com/deepseek-ai/deepseek-harness/tree/29eacede0b60be1d4943f53ab40854d55a207ffd)（MIT，Copyright © 2026 DeepSeek），[发行说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.2)，[安装与组合包](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/docs/user/develop/basic/publish.zh.md)，[工具注册契约](https://github.com/deepseek-ai/deepseek-harness/blob/29eacede0b60be1d4943f53ab40854d55a207ffd/docs/cordis-tutorial/07-into-the-harness.zh.md)。npm 发行包为 `@deepseek-ai/dsh@0.4.0-rc.2`，其 dist.integrity 是 `sha512-n5YMXGD3N7V6EtogLmrHo7zGZvLMU6NbLnDn5yFBEaZAyGocSGbWIiLa/Yr0mksP9BAbniGJtEMszHIwIQPNyg==`。使用宿主提供的 API 与实际运行时，无需分发 DSH 安装树。
