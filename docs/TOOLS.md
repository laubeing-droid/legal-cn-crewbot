# 动作归类与审批要求（TOOLS）

本文是模型可调用工具的行为口径，逐项同步自 `src/crew/actions.mjs` 的动作归类注册表（裁决2 落地）。程序按**动作类别**判定，不按工具名猜测；改注册表必须同步改本表。

## 三列含义

- **effect（物理效果）**：
  `read` 纯读/纯检索，不改变任何外部状态；`local_write` 只改动本 Bot 工作区内的文件；`command` 在本机执行命令（影响面超出单个文件）；`outbound` 向本机之外发送数据；`destructive` 删除或不可逆改动（**移入回收站仍属此类**）。
- **redo（结果不明时的重做策略）**：
  `rerunnable` 纯读可重新执行；`verify_first` 本机写入仅查实未执行（读回/EEXIST/原样比对）或声明幂等才重放；`never_auto` 结果不明一律冻结交人，绝不自动重试。
- **审批**：`require_approval` 出现在执行前；「永不常设」指不允许登记常设授权，只能逐次审批；「可常设」的绑定口径见下方要点。

## 注册工具归类表

| 工具 | effect | redo | idempotent | 审批 | 归类依据 |
| --- | --- | --- | --- | --- | --- |
| `read_file` | read | rerunnable | 是 | 无需（读动作） | 纯读 |
| `web_fetch` | read | rerunnable | 是 | 无需（读动作） | 纯读 |
| `web_search` | read | rerunnable | 是 | 无需（读动作） | 纯读 |
| `browser_open` | read | rerunnable | 是 | 无需（读动作） | 纯读 |
| `browser_read` | read | rerunnable | 是 | 无需（读动作） | 纯读 |
| `create_file` | local_write | verify_first | 否 | 逐次审批；可按工作区常设 | 本机写入，写后读回可查实；**新建且不覆盖**，失败或中断不能换编号重试绕审批 |
| `edit_file` | local_write | verify_first | 否 | 逐次审批；永不常设 | 本机写入，写后读回可查实 |
| `delete_file` | destructive | never_auto | 否 | 逐次审批；永不常设 | 移入 `.trash/` 仍是删除，结果不明交人 |
| `run_command` | command | never_auto | 否 | 逐次审批；永不常设 | 命令副作用不可枚举 |
| `mcp_call` | outbound | never_auto | 否 | 逐次审批；永不常设 | 出网动作，送达与对方处理结果本机不可知 |
| `webhook_post` | outbound | never_auto | 否 | 逐次审批；永不常设（A5） | 外发；另有岗位级 URL 白名单（≤8 条）与 15s 超时 |
| `browser_click` | command | never_auto | 否 | 逐次审批；永不常设 | 网页交互（登录、下单、发帖） |
| `browser_fill` | command | never_auto | 否 | 逐次审批；永不常设 | 同上 |
| `browser_submit` | command | never_auto | 否 | 逐次审批；永不常设 | 网页提交，最重的外部效果 |
| `create_routine` | local_write | verify_first | 是 | 逐次审批 | 只创建暂停的例程，启用须本人操作 |
| `computer_use` | command | never_auto | 否 | 逐次审批 | 电脑屏幕读取、输入、保存和宿主自动化程序 |

## 执行要求

- **isWrite 判定**：一切非 `read` 效果都走审批与「不确定冻结」路径（`isWriteAction`），没有按工具名开的后门。
- 仅允许在指定岗位工作区自动新建文件，默认关闭。已存在的文件不会覆盖。编辑、删除、外发、命令、网页交互、创建例程和电脑操作必须逐次审批。
- 本机写入审批默认 1 小时，其他需审批动作 5 分钟。服务重启保留未过期编号。过期、暂停未执行或从快照恢复的待审单，在原工单重新提审，重新确认才会运行。新编号作废原批准。曾被拒绝、撤销、已使用或尝试执行的写入不走重新提审。
- **写后核验**：`create_file`/`edit_file` 只有写后逐字节读回一致才算已核实交付（`artifact_readback`）；读回不一致按未核实处理，不自动重写。
- **结果不明路径**：任何非读动作发起后进程中断且无法确认是否发生，任务转 `blocked(mutation_uncertain)`，续办请求被拒（HTTP 409「写入结果不明，不能自动重放；请先人工查实」）——先查目标文件/外部系统，再人工续办。

源码位置：`src/crew/actions.mjs`（注册表）、`src/crew/runtime.mjs`（执行闸与重放策略）、`src/crew/outbound.mjs`（webhook 白名单）。
