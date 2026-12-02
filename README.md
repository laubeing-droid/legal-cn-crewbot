# CrewBot · 自托管同事团队

**当前是预生产候选，不是生产发布。** Web 支持电脑或手机：可直接找同事、拉群、交办或查看审批与回执。岗位通过界面或管理员配置设定，不要求预设角色。此版没有云电脑；不自动导入现有 DS Bot 数据（手动搬家见 [docs/IMPORT-DSBOT.md](docs/IMPORT-DSBOT.md)）。

先看这份 README 的「安装要求」「启动与常驻」「备份与恢复」，再按需读 [动作与审批归类](docs/TOOLS.md)、[加密中继](docs/RELAY.md)、[手机壳](docs/MOBILE.md)、[DS Bot 搬家](docs/IMPORT-DSBOT.md)、[验收与实跑记录](docs/ACCEPTANCE.md)。**从新数据目录启动**，不要复用其他机器人数据目录。

## 安装要求

- **Node.js ≥ 26**（本版全部文档命令在 Node v26.13.1 上实跑；`node --version` 自查）。无需 npm 安装项目依赖，源码包直接运行。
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
- **审批（A4）**：文件创建等写动作先停下等人批。批准跟原动作和原执行者走：批准过期、撤销、已用掉或执行人/参数变了，执行闸当场挡下。重启时未批的任务会换新审批编号重新弹卡，**旧确认作废**。常设授权只有「在工作区新建文件」这一类，必须显式打开、随时可撤销，撤销即时生效。
- **外发（A5）**：`webhook_post` 是唯一外发工具，按岗位 URL 白名单（≤8 条）逐次审批，无任何常设授权，不自动重试。
- **「结果不明 = 待核」的正确预期**：界面上「中断/冻结（写入结果不明）」的含义是**程序无法确认该动作是否已发生**——不是失败，也不是没发生。正确做法：先人工查目标文件/外部系统，确认没发生再续办；确认发生了就不要再发。上游模型请求同理：强制退出时请求可能已到达供应商并计费，程序既不能撤回也不能替你确认，「中断」不等于「没扣费」。续办永远需要本人确认（会再次消耗模型额度）。

## DS Bot 搬家（可选）

想把旧 DS Bot 的群、发言、记忆、岗位搬进来：停服后用 `scripts/import-dsbot.mjs`，默认 dry-run 只出冲突报告不写任何数据。全步骤与冲突报告读法见 [docs/IMPORT-DSBOT.md](docs/IMPORT-DSBOT.md)。不搬家完全不影响使用。

## DSH 可选边界

DSH（DeepSeek Harness）是**可选**适配器，默认关闭：只有明确 `backend: "dsh"` 的岗位才调用，胖蹲本体、聊天、群聊、任务账和直连 API 都不依赖它。当前接入限一轮文本应答（只读权限、无外部副作用动作）；隔离实跑只在 Linux+bwrap 环境完成过，**Windows 真机 DSH 未验**，未验前保持关闭。不开 DSH 时其他岗位照常工作。详见 [docs/DSH.md](docs/DSH.md)。

## 验收

```powershell
node test/http-smoke.mjs        # HTTP 冒烟：16 项逐项断言（W5 验收入口之一）
node test/restart-acceptance.mjs # 重启四情形：断电续跑/冻结/回执唯一/看门狗接管
```

这两个脚本是验收入口（不进 `node --test` 门禁），全绿加现场逐项核对后按 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) 记录。除真实 Linux 本地隔离探针外，功能测试用合成数据或受控模型模拟接口：**真实供应商计费、真实手机、Windows 常驻服务、本机 DSH 均未验**，测试通过不等于测过这些。当前已知未验清单以 [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) 与 [docs/CREWBOT-GATES.md](docs/CREWBOT-GATES.md) 为准。
