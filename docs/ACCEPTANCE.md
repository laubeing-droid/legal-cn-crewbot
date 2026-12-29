# 合成验收与现场门槛

> 以下是旧版本验收记录。当前结果与复验入口见[交付记录](DELIVERY.md)。

## 验收入口（W5）

两个自足脚本是本版的验收入口（文件名不含 `.test.mjs`，不进 `npm test` 的显式 glob 门禁，由验收步骤显式运行）：

```powershell
node test/http-smoke.mjs          # HTTP 冒烟：起服→鉴权→SSE→岗位→建群→点名→交办→审批→产物→对账→追问→例程→计量→快照干跑，16 项逐项断言
node test/restart-acceptance.mjs  # 重启四情形：受理即杀→写入在途→回执未确认→看门狗接管，先杀进程再查账（直接读 pangdun.sqlite）
```

两脚本隔离临时数据目录、合成模式、不联网不依赖真实密钥；任一项失败 exit 1。**只有两脚本全绿且下方「尚须在现场完成」逐项补齐，才可把对应路记为已验**；真实模型、真实手机、真实计费仍未验，边界照旧，不以合成绿抢「生产通过」结论。

## 可重复的合成验收

在独立目录使用 Node 24 运行 `node --test test/http.test.mjs`，或随全套 `npm test` 执行。此组检查启动真实本地 HTTP 服务、独立测试 SQLite 目录和合成机器人。API 端口同样绑定环回，不联网、不依赖个人密钥、用户数据或计费模型。测试结束仅清理自己创建的临时目录。

| 检查 | 实物或判据 |
| --- | --- |
| 前门 | 匿名、错误口令拿不到聊天 API；根页面有手机 viewport；其他 Host、来源和未允许的监听范围拒绝；网页/API 不把口令或模型密钥引用写进返回内容。 |
| 对话 | 创建三个私聊和一个机器人群。群里胖蹲默认接话，显式点名只交给该成员，非群成员不能接；私聊历史不进入群的模型上下文。 |
| 任务与断点 | 相同请求号并发只落一个任务；同号异内容拒绝。真实 HTTP 停手、原编号续办、重开服务后读回；完成的任务不能重复执行或重复落回复。 |
| 异常退出 | 启动独立 OS 子进程、留下运行中的任务、终止进程、重新打开同一数据库。任务保留为中断，未自动重发，明确续办后只落一个最终回复。 |
| API | 主应用真实路由到本地模拟兼容接口，收到所选岗位的模型名和用户输入；模拟 429 进入失败，不重试，不把提供方原始诊断透出。 |

合成结果只证明上述程序行为。强制退出时可能已经把请求发到了实际供应商，程序不能确认对方是否执行或计费；显示为中断后，应核对后再明确续办。

## 尚须在现场完成

1. 家里 Windows 机器用新数据目录启动，确认旧 DS Bot 未改变，用本机浏览器登录并发送一条合成消息。
2. 按最终批准的私网 HTTPS 入口，用真实手机连入：建群、默认胖蹲接话、点名只由目标答、查看真实状态、点停手和续办。手机断连/网页刷新后重进，原任务和会话还在，不重复派单。确认没有暴露公网。
3. 确认接入真实模型供应商时只使用专用密钥和测试文本。群聊会把该群有界历史给当前选中的机器人供应商，切勿把真实卷宗或敏感资料当测试数据。
4. DSH 属可选适配器。真实宿主未通过隔离运行验证前保持关闭；不开 DSH 时，前述 API 任务应照常完成。

用带手机宽度的浏览器测试替代不了真机私网链路。没有真实回执的项不得记为已验。

## 总装读回（0.1.0）

- Node 24 合成套件共 34 项通过、0 失败、0 跳过（显式开启下述真实 DSH 冒烟测试）。普通 `node --test` 不提供 DSH 测试装置时会如实跳过那一项。
- HTTP 走的是实际应用入口；验证群内多点名只落一条人类消息、独立上下文、重试无重复、转交附同群来源、跨群转交被拒。
- 界面用 JavaScript DOM 合成夹具，通过登录、切换会话、草稿、建群、点名、断线重发去重和停止/续办。尝试打开真实浏览器时执行环境间回环不互通；未完成真实浏览器与实体手机验收。
- 真实 DeepSeek Harness 0.2.2-rc.5 在 Linux 隔离环境以本机合成服务完成一轮，1 次模型请求、0 个模型工具。未接外部模型或生产密钥。原生 Windows DSH 不启用。
- 在线 SQLite 快照读回、独立位置恢复和运行中任务冻结已验。原任务/档案未读入。Windows PowerShell 启动器和私网接入留待真机核验。

## 附表：W7 文档命令隔离实跑记录（2026-12-03）

环境：Windows 10（win32 10.0.26200 x64）+ Git Bash；`node --version` → **v26.13.1**。全部命令在系统临时目录隔离实跑（`mktemp -d` 建独立目录，合成模式，不触真实数据、不联网）；README/docs 各条命令均来自本次实跑。令牌为当场生成的一次性值，仅记录前缀。

| # | 命令（Git Bash 形式；PowerShell 形式见 README） | 实跑输出（关键行） | 判定 |
| --- | --- | --- | --- |
| 1 | `node src/cli.mjs token` | 43 字符 base64url（前缀 `-6FpS8Rw…`）；再跑一次输出不同值；exit 0 | PASS |
| 2 | `PANGDUN_DATA=<tmp>/data PANGDUN_SYNTHETIC=1 PANGDUN_PORT=8791 PANGDUN_TOKEN=<token> node src/cli.mjs` | stdout：`胖蹲已启动：http://127.0.0.1:8791（合成模式）`；匿名 `GET /api/state` → HTTP 401；带口令 → HTTP 200 | PASS |
| 3 | 同数据目录重启（上进程先被 SIGKILL 强停） | 重启成功，同输出行，带口令 200（runtime_owner 死 PID 被接管） | PASS |
| 4 | 停服 | 本 harness 从后台向 Windows 原生 node 子进程投递 SIGINT/SIGTERM **不生效**（进程仍在、端口仍 401）；改用 `kill -9`/`taskkill /F` 后端口关闭。干净停机改由 `startServer().close()` 驱动验证（与 Ctrl+C 同一停机链：`runtime_owner` 行删除、`-wal/-shm` 消失）。**控制台用户仍以 Ctrl+C 为准** | PASS（含 harness 限制如实记录） |
| 5 | `PANGDUN_DATA=<tmp>/watchdata node src/cli.mjs watch` | stdout：`胖蹲看门狗已启动：监视 <tmp>\watchdata\pangdun.sqlite`；空目录自动建库、无 owner 行时不拉起子进程 | PASS |
| 6 | `node scripts/backup.mjs backup <data>/pangdun.sqlite <tmp>/backups-crashed`（对 SIGKILL 后残留 `-wal/-shm` 的已停实例） | exit 0，输出 `{"format":"pangdun-sqlite-snapshot-v1","bytes":184320,"sha256":"365b…"}`（SQLite 自带备份机制含已提交 WAL） | PASS |
| 7 | `node scripts/backup.mjs backup <cleandata>/pangdun.sqlite <tmp>/backups-docs-01` | exit 0，`{"format":"pangdun-sqlite-snapshot-v1","createdAt":"…","bytes":184320,"sha256":"4beb…"}`；目录含 `manifest.json`+`pangdun.sqlite` | PASS |
| 8 | `node scripts/backup.mjs restore <tmp>/backups-docs-01 <tmp>/recovered/pangdun.sqlite` | exit 0，同一 manifest；恢复文件字节数/SHA-256 与清单一致；目标不覆盖 | PASS |
| 9 | `node scripts/crewbot-snapshot.mjs backup <运行中实例> <tmp>/snap-refused-live --confirm-server-stopped` | **拒绝**：`CrewBot instance snapshot failed: Unexpected top-level data or SQLite sidecar; stop CrewBot cleanly: pangdun.sqlite-shm`，exit 1，目标目录未创建（零写入） | PASS（预期拒绝） |
| 10 | 同上，对「被只读检查工具留过 `-shm`」的已停目录 | 同样拒绝（检查工具的临时伴随文件被当作写证据）——停服判定含伴随文件，重跑前须确认无进程后清理 | PASS（边界如实记录） |
| 11 | `node scripts/crewbot-snapshot.mjs backup <tmp>/cleandata4 <tmp>/snap-docs-01 --confirm-server-stopped`（干净停机、未触碰的实例） | `{"verifiedEntries":3}`；`CREWBOT-SNAPSHOT.json`：`format=crewbot-instance-v1`、逐文件 bytes/sha256、含 `pangdun.sqlite`/`crewbot-workspaces`/`crewbot-artifacts` | PASS |
| 12 | `node scripts/crewbot-snapshot.mjs restore <tmp>/snap-docs-01 <tmp>/recovered-full-01 --confirm-server-stopped` | `{"verifiedEntries":3}`；`.crewbot-restore-complete.json`：`verifiedEntries:3`、`paused` 六项计数（本例全 0：实例只有已完成任务） | PASS |
| 13 | 用恢复目录起服：`PANGDUN_DATA=<tmp>/recovered-full-01 … node src/cli.mjs` | `胖蹲已启动：http://127.0.0.1:8792（合成模式）`；带口令 `/api/state` 200 | PASS |
| 14 | `node scripts/import-dsbot.mjs --source <合成 DS-Bot 夹具> --data <空目标> --report <tmp>/dsbot-import-report.json`（dry-run，未设 `CREWBOT_MEMORY_KEY`） | `{"phase":"dry-run","summary":{"bots":2,"rooms":1,"messages":3,"memory":0,"schedules":1,"conflicts":0,"notImported":1,…}}`；未配 key 时记忆列入 notImported、不落明文；exit 0 | PASS |
| 15 | `CREWBOT_MEMORY_KEY=<token> node scripts/import-dsbot.mjs --resolve <报告> --data <空目标>` | `{"phase":"resolved","summary":{"bots":2,"rooms":1,"messages":3,"memory":3,"schedules":1,"conflicts":0,…}}`；exit 0 | PASS |
| 16 | 同报告再 resolve 一次（冲突裁决演示） | `summary` 全 0 写入、`conflicts:7`（`bot_id×2,room,memory×3,schedule`），每条带 `suggestion`「同源已存在，保留现有」——重复执行幂等安全 | PASS |
| 17 | `node test/http-smoke.mjs` | 末表 16/16 通过：`HTTP 冒烟：16/16 通过`；exit 0 | PASS |
| 18 | `node test/restart-acceptance.mjs` | 结果表四情形×四断言全 PASS＋门禁排除 PASS：`重启验收全绿：门禁排除＋四情形（含各自第四条断言）全部通过`；exit 0 | PASS |
| 19 | `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/pangdun-start.ps1 -Synthetic` | stdout：`Session access token (enter in your browser; not saved): <43字符>`＋`胖蹲已启动：http://127.0.0.1:8766（合成模式）`；匿名 401／带口令 200；数据落 `%LOCALAPPDATA%\Pangdun\synthetic`；停服后端口关闭 | PASS |

Harness 注记（如实）：本机 Git Bash 后台无法向 Windows 原生 node 进程投递 SIGINT/SIGTERM，#4 的「停止」用 SIGKILL 记录；干净停机语义由 `startServer().close()` 驱动（与 `cli.mjs` 的 SIGINT 停机同一 `close()` 链路：停心跳→删运行锁→关库）覆盖。Linux systemd 常驻示例未在本机实跑（无 Linux 宿主）；NSSM 示例未安装 NSSM 实跑，两者按文档给出、标注未验。两脚本（#17/#18）为本波文档命令有效性的佐证；全套 `node --test` 按流程在波末统一跑，不在本附表范围。
