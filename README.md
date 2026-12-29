# CrewBot · 自托管同事团队

这是可自托管的单一业主原型。可在电脑和手机上与不同同事聊天、交办、审批、领取文件，主机关闭页面后继续工作。数据保存在主机。请从新数据目录开始，不要共用其他机器人的账本。

## 第一次用

1. **Windows 10/11 x64**　解压便携包，双击“验证安装.cmd”，成功后运行“双击启动.cmd”。按回车进入离线体验，正式团队可选择 DeepSeek 或其他兼容模型。体验团队只会给示例回复。具体见 [Windows 上手和恢复](docs/WINDOWS.md)。
2. **交一件能核对的活**　点“总管 → 交办”，勾选“必须交付文件”，写“新建 meeting.txt，内容是周五下午三点开会”。在“待审批”核对文件名与正文，允许一次。关掉浏览器，再打开“任务 → 已核验文件”下载并对照内容。文字回复可单独筛选。
3. **下班前**　只给可信岗位授予必需工具。可单独允许在该岗位工作区新建文件。修改已有文件、删除、外发、电脑操作仍需逐项确认。让主机保持开机和联网。需要在外处理审批时，先按[手机配对](docs/MOBILE.md)配置私网 HTTPS 和 Android 后台提醒。
4. **两台电脑一起做**　在两边的便携版分别双击“配置跨机协作.cmd”，从会话里的“跨机协作与手机配对”相互批准。可发一份最大 20 MiB 的图片、文档或长文本。交付后对方点“领取文件”，核对散列后点文件名保存。详见[跨机文件与撤回](docs/TOBS.md)。
5. **第二天**　从“总管”看哪些事项需处理。在“任务”中输入文件名或回复，点“查全部历史”。已核验的文本原件随工单保存在主机数据库中，之后改写工作区也能取回。工单与原件按原文保存，请保护好磁盘和备份。审批过期可在原单重新提审。看到“核对原文件”可只读比对，其他结果未知的操作请先查真实目标。停手不能撤回已发生的操作。

[界面与截图](docs/UI.md) · [设备、跨机组队与聊天渠道](docs/TOBS.md) · [语音](docs/VOICE.md) · [浏览器和电脑](docs/DESKTOP.md) · [DSH RC2 插件](docs/DSH.md) · [本地模型](docs/LOCAL-MODEL.md) · [交付、复验及限制](docs/DELIVERY.md) · [功能清单](docs/FEATURE-CHECKLIST.md)

以下为**源码版**的启动与部署。便携版已包含 Node 和 Windows 启动器，数据位置与旧 PowerShell 脚本不同。

### 只想先体验

Windows 可以直接双击“离线体验.cmd”。源码版在装有 Node 26 的电脑上运行 `node scripts/preview.mjs`，在同一台电脑上打开终端显示的网页地址。选择终端提示的 login.crewbot 文件，点“连接工作区”。默认合成回复可练习交办和审批。要使用本地真实推理，先按[模型说明](docs/LOCAL-MODEL.md)启动标准端口的 Qwen3-0.6B，另开窗口执行 `node scripts/preview.mjs --local-model`。

这个命令会为本次体验分配回环端口和私有临时目录，每次启动都建新团队。登录文件内含本次访问口令，请勿转发。体验时只用样例资料。**按 Ctrl+C 停止会清除临时目录，请先下载要留的文件。** 想长期使用请按下方正式启动方式操作。

## 安装要求

- **Node.js ≥ 26**（云端验收使用 26.13.1）。根包运行不需安装依赖。运行测试前用 `npm ci --prefix relay` 安装中继依赖，其他扩展见各自说明。
- Windows 用 PowerShell 启动器；Linux 用 `node src/cli.mjs`；可选 Docker 见 [部署文档](docs/CREWBOT-DEPLOY.md)。
- 程序和真实数据始终分开放：数据目录（默认 `%LOCALAPPDATA%\Pangdun\data`，可用 `PANGDUN_DATA` 改）只归你控制，不放进同步盘。

## 生成访问令牌

```powershell
node src/cli.mjs token
```

每次调用输出一枚新的 43 字符 base64url 随机值（32 字节）。用途：

- `PANGDUN_TOKEN`：Web 界面的控制口令。长期使用由你自己的凭据或服务环境注入，不要写进仓库、截图或聊天。
- `CREWBOT_MEMORY_KEY`：加密记忆的独立密钥（32 字节 base64url）。**生成后离线另存**；更换密钥会使已加密笔记不可读。普通聊天和工作区文件不受它保护。

## 启动（合成版先跑通）

```powershell
.\scripts\pangdun-start.ps1 -Synthetic
```

终端会打印一次性访问令牌和本地地址（默认 `http://127.0.0.1:8766`）。打开页面、粘贴令牌。合成版不连真实模型、不要 API 密钥，数据在 `%LOCALAPPDATA%\Pangdun\synthetic`，与生产分开。

配自己的 API：

1. `config/bots.example.json` 另存为 `config/bots.local.json`。每个机器人用不可重用的独立 ID；`keyEnv` 只填环境变量**名称**，绝不填密钥正文。
2. 同一终端先设好密钥环境变量，再启动：

```powershell
$env:PANGDUN_BOTS = (Resolve-Path .\config\bots.local.json).Path
$env:PANGDUN_TOKEN = node src/cli.mjs token   # 或由你的凭据管理器注入
$env:PANGDUN_DATA = "D:\CrewBotData"          # 建议显式指定新目录
.\scripts\pangdun-start.ps1
```

3. 需要 DSH 的岗位才看 [DSH 接入说明](docs/DSH.md)（可选，默认关闭）。手机接入见 [docs/MOBILE.md](docs/MOBILE.md)（直连私网 HTTPS）与 [docs/RELAY.md](docs/RELAY.md)（加密中继）。

## 停止

- 前台窗口：在运行终端按 **Ctrl+C**（Linux 同样响应 SIGINT/SIGTERM）。程序会删除运行锁、停心跳后退出。
- 常驻服务：用服务管理器停止（见下方 NSSM/systemd），不要直接杀数据目录所在盘。
- **备份（快照）前必须完全停服**：`scripts/crewbot-snapshot.mjs` 在检测到运行锁、活动进程或 SQLite 伴随文件（`-wal`/`-shm`）时会拒绝执行且零写入。停服的判定是「没有任何进程在写这个数据目录」，不是「窗口关了」。

## 常驻（看门狗 watch）

`node src/cli.mjs watch` 是独立的常驻监管进程：只读运行锁（PID 探活 + 心跳新鲜度），发现主服务进程消失或 60 秒无心跳就回收并重启它；重启是否成功只认运行锁易主，拿不到锁的新进程会自行退出，不会出现两个主服务。看门狗自身不写任何业务事件。主服务仍由你自己启动（`node src/cli.mjs`）；看门狗只负责把它拉起来。

**Windows（NSSM 示例，两条服务）**——以管理员 PowerShell 执行，路径按现场替换：

```powershell
# 主服务：启动器改为直接跑 cli，令牌由服务环境注入（NSSM AppEnvironmentExtra 或你自己的凭据方案）
nssm install CrewBot "C:\Program Files\nodejs\node.exe" "D:\CrewBot\src\cli.mjs"
nssm set CrewBot AppDirectory "D:\CrewBot"
nssm set CrewBot AppEnvironmentExtra "PANGDUN_DATA=D:\CrewBotData" "PANGDUN_TOKEN=<你的令牌>" "PANGDUN_BOTS=D:\CrewBot\config\bots.local.json"
nssm set CrewBot AppStdout "D:\CrewBot\logs\out.log"   # 先建 logs 目录
nssm set CrewBot AppStderr "D:\CrewBot\logs\err.log"

# 看门狗服务：监视同一数据目录，主服务挂了由它重启
nssm install CrewBotWatch "C:\Program Files\nodejs\node.exe" "D:\CrewBot\src\cli.mjs" watch
nssm set CrewBotWatch AppDirectory "D:\CrewBot"
nssm set CrewBotWatch AppEnvironmentExtra "PANGDUN_DATA=D:\CrewBotData"
nssm start CrewBot
nssm start CrewBotWatch
```

停止时先停看门狗再停主服务：`nssm stop CrewBotWatch; nssm stop CrewBot`（顺序反了看门狗会把主服务拉起来）。交付不替你安装 NSSM 或任何服务；建议专用低权限账户。

**Linux（systemd 示例，`/etc/systemd/system/crewbot.service` 与 `crewbot-watch.service`）**：

```ini
# /etc/systemd/system/crewbot.service
[Unit]
Description=CrewBot main service
After=network.target

[Service]
User=crewbot
WorkingDirectory=/opt/crewbot
Environment=PANGDUN_DATA=/var/lib/crewbot
EnvironmentFile=-/etc/crewbot/crewbot.env     # PANGDUN_TOKEN、密钥环境变量放这里，chmod 600
ExecStart=/usr/bin/node /opt/crewbot/src/cli.mjs
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/crewbot-watch.service
[Unit]
Description=CrewBot watchdog
After=crewbot.service

[Service]
User=crewbot
WorkingDirectory=/opt/crewbot
Environment=PANGDUN_DATA=/var/lib/crewbot
ExecStart=/usr/bin/node /opt/crewbot/src/cli.mjs watch
Restart=always

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now crewbot crewbot-watch
# 停止：先停看门狗再停主服务
sudo systemctl stop crewbot-watch crewbot
```

systemd 的 `Restart` 与看门狗二选一即可；都开会互相抢重启。上面示例让 systemd 只兜底自身崩溃，实际接管交给看门狗；你也可以只留 systemd（去掉 watch 服务）。

## 备份与恢复（全实例）

`scripts/crewbot-snapshot.mjs` 是唯一的全实例退路：含 `pangdun.sqlite`（唯一账本库）、`crewbot-workspaces/`、`crewbot-artifacts/` 和存在时的 `crewbot-bots.json`（密钥引用名，不含密钥正文）。`scripts/backup.mjs` 只处理单份聊天库，不是全实例备份。机器人配置文件和真实密钥另行保管；启用了加密记忆的，恢复时必须提供同一个 `CREWBOT_MEMORY_KEY`。

**第一步：完全停服**（见「停止」）。**第二步：备份到新目录**（目标目录不能事先存在）：

```powershell
node scripts/crewbot-snapshot.mjs backup "$env:PANGDUN_DATA" "D:\CrewBotBackup\crewbot-01" --confirm-server-stopped
# 成功输出：{"verifiedEntries":N}（N≥3），并生成 CREWBOT-SNAPSHOT.json
```

`--confirm-server-stopped` 是你对「已停写」的显式确认，不抵消脚本自身的运行锁/伴随文件检查。运行中实例会被拒绝并零写入（本机实测输出：`CrewBot instance snapshot failed: Unexpected top-level data or SQLite sidecar; stop CrewBot cleanly: pangdun.sqlite-shm`，exit 1，目标目录未创建）。

**第三步：读备份标记**——目录里**没有 `CREWBOT-SNAPSHOT.json` 就不是完整备份**，换新路径重新备份，不要上线。该清单逐文件记录字节数与 SHA-256（标记是完整性校验，不是数字签名；保存位置须防他人改动）。

**第四步：恢复到另一个新目录**（不覆盖任何现有数据）：

```powershell
node scripts/crewbot-snapshot.mjs restore "D:\CrewBotBackup\crewbot-01" "D:\CrewBotRecovery\crewbot-01" --confirm-server-stopped
```

**第五步：读恢复回执并校验**——恢复目录里的 `.crewbot-restore-complete.json` 是唯一完成标记。读法：

- `verifiedEntries` 应与备份清单条数一致；
- `paused` 是恢复时被冻结待核的任务计数：`chat_tickets`/`crew_tickets`/`analysis_tickets` 是未完成任务，`crew_uncertain` 是**写入是否发生无法确认**的任务，`crew_routines`/`crew_team` 是被停用的例程与协作。恢复后它们**不会自行发出模型请求**，逐条人工核实后再在界面续办。
- 校验阅读顺序：先看回执存在与 `verifiedEntries` 对数 → 抽查 `CREWBOT-SNAPSHOT.json` 里熟悉文件的大小/散列 → 用新数据目录启动（`$env:PANGDUN_DATA` 指向恢复目录）读回群、任务回执和工作产物 → 确认无误才切换正式入口。

```powershell
Get-Content -LiteralPath "D:\CrewBotRecovery\crewbot-01\.crewbot-restore-complete.json"
$env:PANGDUN_DATA = "D:\CrewBotRecovery\crewbot-01"
.\scripts\pangdun-start.ps1
```

要求本地文件系统支持同卷硬链接（Windows 推荐 NTFS）；不要把运行数据库放在云同步虚拟目录。真实密钥仍从你的凭据配置注入，不进备份包。

## 行为口径（A1–A5 摘要）

这五条决定任务在重启、失败、审批时的表现。完整归类见 [docs/TOOLS.md](docs/TOOLS.md)。

- **续跑（A1）**：默认续跑同一张工单，不开第二张。聊天任务没有本地写入，重启后自动重新排队；工作/例程/协作任务里，未发起写入的在途步骤照常续跑；**只有「写入已发起、结果不明」的卡点转冻结（`mutation_uncertain`）等人工**。依赖卡点的后续步骤与整单成功回执都要等，不会绕过前提。
- **重做（A3，按动作判）**：纯读/纯检索（`read_file`、`web_fetch` 等）可重新执行；本机写入只在查实未执行（读回/EEXIST/原样比对）后才重放；命令、外发、删除等结果不明一律冻结交人，绝不自动重试。
- **审批（A4）**：文件创建等写动作先停下等人批。批准跟原动作和原执行者走：批准过期、撤销、已用掉或执行人/参数变了，执行闸当场挡下。重启保留有效审批，旧库缺编号时重新签发。过期后须重新提审和批准。常设授权只有「在工作区新建文件」这一类，必须显式打开、随时可撤销，撤销即时生效。
- **外发（A5）**：`webhook_post` 按岗位 URL 白名单（≤8 条）逐次审批。MCP 调用也按外发处理，禁止自动重试。
- **「结果不明 = 待核」的正确预期**：界面上「中断/冻结（写入结果不明）」的含义是**程序无法确认该动作是否已发生**——不是失败，也不是没发生。正确做法：先人工查目标文件/外部系统，确认没发生再续办；确认发生了就不要再发。上游模型请求同理：强制退出时请求可能已到达供应商并计费，程序既不能撤回也不能替你确认，「中断」不等于「没扣费」。续办永远需要本人确认（会再次消耗模型额度）。

## DS Bot 搬家（可选）

想把旧 DS Bot 的群、发言、记忆、岗位搬进来：停服后用 `scripts/import-dsbot.mjs`，默认 dry-run 只出冲突报告不写任何数据。全步骤与冲突报告读法见 [docs/IMPORT-DSBOT.md](docs/IMPORT-DSBOT.md)。不搬家完全不影响使用。

## DSH 可选边界

独立团队不要求安装 DSH。DSH Web 用户可安装 RC2 插件，复用宿主的模型、工具注册、权限及团队工作台。独立版的可选 `backend: "dsh"` 则通过 Linux 隔离环境调用一轮只读文本模型。见 [DSH 接入与卸载](docs/DSH.md)。

## 验收

```sh
npm ci --prefix relay
npm test
node test/http-smoke.mjs
node test/restart-acceptance.mjs
node --test test/plugin-dsh.test.mjs
```

实测结果、安装包生成、真实模型与硬件边界见[本轮交付记录](docs/DELIVERY.md)。旧版本的验收记录仅用于对照。
