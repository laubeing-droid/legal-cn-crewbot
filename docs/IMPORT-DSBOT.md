# DS Bot → 胖蹲搬家（docs/IMPORT-DSBOT.md）

`scripts/import-dsbot.mjs` 把旧 DS Bot 的岗位、群、发言、记忆和定时任务搬进胖蹲。**源目录全程只读**；默认 dry-run 只产出冲突报告、不写目标任何数据。搬家前先**完全停服**（脚本检测到运行锁有存活进程会直接拒绝）。不搬家完全不影响使用。

## 源位置矩阵（按序探测，取第一个含 `bot/state.json` 且至少一位 Bot 的目录）

| 顺位 | 位置 | 说明 |
| --- | --- | --- |
| 1 | `DS_BOT_HOME` 环境变量 | 显式指定优先 |
| 2 | `~/.ds-bot` | DS Bot 默认数据目录 |
| 3 | `%APPDATA%/DS Bot/locations.json` 的 `dataDir` | Electron 版用户目录 |
| 4 | `~/.dsh` | DSH 家目录（`bot/`、`sessions/` 直接在其下） |

用 `--source <目录>` 可跳过探测直接指定。源目录若有 `bot/state.lock`，报告会提示 DS Bot 可能仍在运行，建议先退出 DS Bot。

## 数据落点矩阵

| DS Bot 数据 | 落点 | 规则 |
| --- | --- | --- |
| `state.json` 的 bots | `crewbot-bots.json` 合并 | 岗位编号清洗为 `[a-z][a-z0-9_-]{0,39}`；同名 id 冲突不覆盖、留人；**API 密钥不随迁**，导入后需在岗位配置补 `baseUrl`/`keyEnv` |
| `state.json` 的 rooms | `rooms` 表（群） | 群 id 用 `group:dsbot-<散列>` 防撞；成员只保留能落到岗位清单的 |
| `bot/ledger/group-<roomId>.jsonl` | 每条群发言 | 落一张 `source='dsbot'` 的**已完成** chat 工单 + 一条消息；残缺行跳过并计数；超 16000 字截断（与胖蹲消息上限一致） |
| `bot/memory/**` | `crew_memory`（加密） | bot 侧→`preference`、team 侧→`project_fact`；**必须提供 `CREWBOT_MEMORY_KEY`**，否则只记未导入清单、不落明文；群共享记忆暂无落点不导入；超 12000 字不导入 |
| `state.json` 的 schedules[]（可识别字段） | `crew_routines` | 只认 `kind='rrule'` 且 FREQ∈{HOURLY,DAILY,WEEKLY[;INTERVAL=n]}、有 title 与 prompt/goal、周期在 15–10080 分钟、目标岗位在清单内；**一律停用导入**（`enabled=0`），识别不到的进「未找到」 |
| `sessions/`、`bot/memory/journal.jsonl` | 只清点 | Bot 私聊与任务历史留在原会话目录，不映射 |

## 流程：dry-run → 读报告 → resolve

**第 1 步：完全停服**（含任何导入/编辑脚本）。

**第 2 步：dry-run（默认，不写目标）**：

```powershell
node scripts/import-dsbot.mjs --source "D:\ds-bot-home" --data "$env:PANGDUN_DATA" --report "D:\dsbot-import-report.json"
```

目标数据目录还不存在时按空目标规划（绝不建库）；已存在则只读打开。输出 `{"phase":"dry-run","report":…,"summary":{…}}`。

**第 3 步：读报告**。报告 JSON（`format: "dsbot-import-report-v1"`）各字段读法：

- `summary`：`bots/rooms/messages/memory/schedules` 是计划导入数；`truncatedMessages` 截断数；`conflicts` 冲突数；`notImported` 有落点但未导入的（含原因）；`notFound` 识别不到的（如定时任务字段）；`notes` 需要人看的提示（如「记忆未配 key，不入库」）。
- `conflicts[]` 每条含 `type/key/existing/incoming/suggestion`：`type` ∈ `roster`（现有配置文件不可解析）、`bot_id`（同名岗位）、`room`（同编号会话，多为重复导入）、`message`（同源发言已导入过）、`memory`（同内容记忆已存在）、`schedule`（同源例程已存在）。**`suggestion` 字段就是处置建议**——同名岗位确认保留现有即无需处理；重复导入的现有记录一律保留、本次跳过。**任何冲突都不覆盖现有数据**。
- 导入历史的 user 行工单以群第一位成员为登记岗位（仅为满足工单账岗位字段），一律已完成状态，不会被续跑。

**第 4 步：resolve（二跑执行，只写无冲突项）**：

```powershell
$env:CREWBOT_MEMORY_KEY = "…"   # 要导入记忆才需要；用 node src/cli.mjs token 生成，与正式密钥同一份才能读
node scripts/import-dsbot.mjs --resolve "D:\dsbot-import-report.json" --data "$env:PANGDUN_DATA"
```

`--resolve` 只接受报告路径与 `--data`（数据目录也可用 `PANGDUN_DATA` 环境变量）。执行时逐条写无冲突项（bots 最后原子改写 `crewbot-bots.json`），报告原文件被更新为 `phase:"resolved"` 含 `summary` 的实际执行计数。

**冲突裁决怎么读（实测示例）**：对同一报告连续 resolve 两次，第二次全部变成冲突跳过——`summary` 变为全 0 写入、`conflicts:7`（`bot_id×2, room, memory×3, schedule`），每条 `suggestion` 指明「同源已存在，保留现有」。这是**幂等安全**的验证方式：不确定上次执行到哪，就重跑一次 resolve，看冲突条目对数即可，不会产生重复数据。

**第 5 步：启服核对**：启动后检查导入的群、发言、记忆（记忆按岗位可见性受 `CREWBOT_MEMORY_KEY` 保护）与停用的例程，确认后逐条手动启用例程。

## 边界

- 源只读、目标无覆盖：`--resolve` 在任何冲突上都跳过而不是替换；`crewbot-bots.json` 不可解析时本轮不改它。
- 服务的运行锁有存活进程时 resolve 直接失败（「先停服再导入」）。
- 本工具不迁移 DS Bot 的 API 密钥、权限、会话日志和 journal；这些留在原处或另行处理。
