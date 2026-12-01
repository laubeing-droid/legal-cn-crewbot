# CrewBot · 自托管同事团队

**当前是预生产候选，不是生产发布。** Web 支持电脑或手机：可直接找同事、拉群、交办或查看审批与回执。岗位通过界面或管理员配置设定，不要求预设角色。此版没有云电脑，也没有自动导入现有 DS Bot、历史对话或真实数据。

先看 [部署与全量恢复](docs/CREWBOT-DEPLOY.md)、[隔离执行边界](docs/CREW-ISOLATION.md) 和 [当前验收](docs/CREWBOT-GATES.md)。保留早版环境变量和 Windows 启动器文件名以便试用，不意味着默认接管旧库。**从新数据目录启动**，不要复用其他机器人数据目录。

## 先跑合成版

需要 Node.js 24 或更新版本，无需安装项目依赖。解包后在该目录打开 PowerShell：

```powershell
.\scripts\pangdun-start.ps1 -Synthetic
```

打开终端打印的本地地址，把终端显示的临时访问令牌填进页面。不使用真实模型 API，也不用输入 API 密钥。合成版的数据库在 `%LOCALAPPDATA%\Pangdun\synthetic\pangdun.sqlite`，与生产数据分开。令牌是本次启动有效的访问凭证；不要截图发送或把它贴进 URL。

合成体验：打开一个机器人私聊发消息；创建群聊后直接发给胖蹲，或在开头连续 @ 几个群成员。机器人回执留在群里；可以回复某个岗位，也可以把它的已完成结果转交给同群另一位。发送后刷新浏览器不会重新派单。任务如果还可停止，用界面操作。重启过程中尚未记录完成的任务会标记中断，不能凭界面状态断言上游请求从未发出。续办前先看任务历史，避免重复调用和计费。

## 配自己的 API

1. 从 `config/bots.example.json` 另存一份为 `config/bots.local.json`。给每个机器人不可重用的独立 ID；可选一位群内默认接话人，不需要固定岗位。按示例配置 `backend`、`baseUrl`、`model` 和 `keyEnv`。`keyEnv` 仅填环境变量名称，绝不填密钥正文。
2. 在同一终端设置每个供应商的环境变量，再启动。测试时先用专门的低权限密钥。机器人只有在被明确触发时才调用接口；向哪个服务派活，就会向该服务传送所需的对话上下文。真实案件、隐私材料先确认接入与脱敏范围。
3. 需要 DSH 的岗位才看 [DSH 接入说明](docs/DSH.md)。不安装 DSH 也能用直接 API 的机器人。不要给普通聊天岗位默认开通命令、磁盘或外部账号权限。

```powershell
$env:PANGDUN_BOTS = (Resolve-Path .\config\bots.local.json).Path
# 在当前终端安全地设置 bots.local.json 中 keyEnv 指向的环境变量。
.\scripts\pangdun-start.ps1
```

启动脚本生产数据默认放 `%LOCALAPPDATA%\Pangdun\data\pangdun.sqlite`。可用 `PANGDUN_DATA` 指定另一个目录，用 `PANGDUN_PORT` 指定端口。访问令牌若由 `PANGDUN_TOKEN` 环境变量提供，脚本不会把它再打印；生产长期使用建议由你自己的 Windows 凭据或服务环境注入。程序不内置后台自启设置，终端关闭时程序就停止。

## 手机怎么连

在电脑上先验证 `http://127.0.0.1:<端口>` 能用。手机不是访问它自己的 localhost。远程使用时，由你控制的私网和受认证的 HTTPS 反向代理转发到电脑的回环地址，手机打开私网 HTTPS 地址并输入胖蹲的访问令牌。代理须保留外部 Host 和认证请求头，不缓存 API 响应，不记录访问令牌。启动前设置 `PANGDUN_ALLOWED_ORIGINS` 为精确的私网 HTTPS origin（不带路径或尾斜杠）。没有私网入口时只在电脑本地使用。请勿把胖蹲端口直接映射到公网。这个包不安装或启用代理，不改防火墙，也没有做实际外网手机验收。

## 工作流和隐私

- 直接私聊、群内点名，或在会话点「交办与回执」。显式安排群协作时，前一位的受限结果会转交下一位，Router 对每组协作只留一张最终回执。
- 新建文件必须看到并批准确切内容；程序不会覆盖。失败或中断不能用换编号重试绕开审批。读失败、真实落盘与纯模型回复分别显示。
- 管理员通过 `CREWBOT_ANALYSIS_SOURCES` 配置明确授权的只读目录别名。分析模式默认关闭，不运行样本，不发送目录或源代码给模型。
- 记忆密钥为独立的 32 字节 base64url 值（可用 `node src/cli.mjs token` 生成）；在运行环境设 `CREWBOT_MEMORY_KEY`。本人记入的笔记加密落盘；只有明确允许发给模型的笔记才用于该岗位任务。不要用真实材料试跑。普通聊天和任务内容没有随之变成端到端加密。
- 默认全入口合计最多 3 个模型执行位；各 Bot 仍按独立状态控制。计量是接口回执，不承诺实时价格或取消后不扣费。

## 备份和恢复

**全实例恢复**请使用 `scripts/crewbot-snapshot.mjs` 并按部署文档操作，以下旧脚本只处理聊天数据库，不能当作全实例备份。

备份脚本使用 SQLite 自带的备份机制，包含已提交的 WAL 内容；不要手工复制一个正在运行的数据库主文件。示例假定当前目录可写，`recovered` 目录已经准备好且为空：

```powershell
node scripts/backup.mjs backup "$env:LOCALAPPDATA\Pangdun\data\pangdun.sqlite" ".\backups-20261202"
node scripts/backup.mjs restore ".\backups-20261202" ".\recovered\pangdun.sqlite"
$env:PANGDUN_DATA = (Resolve-Path .\recovered).Path
.\scripts\pangdun-start.ps1
```

备份目标目录必须不存在；恢复目标文件及同名 SQLite 附属文件也必须不存在。每份备份有数据库和校验清单，恢复会校验字节数、SHA-256 和 SQLite 完整性，用新文件原子落地，不覆盖旧数据库。快照中的未完成任务恢复后均暂停待核，不会自行发出模型请求。请用支持硬链接的本地文件系统（Windows 推荐 NTFS），不要直接把运行数据库放在同步盘。若快照目录缺少 `manifest.json`，说明没有完整生成，换新路径重新备份。机器人配置文件另行保存；真实密钥仍应从凭据配置注入，不能放进 Git、备份包或群聊。

## 验收

```powershell
node --test
```

除真实 Linux 本地隔离探针外，这套功能测试使用合成数据或受控模型模拟接口。测试通过不等于测过真实供应商、真实手机、Windows 启动器或本机 DSH。以交付附带的验收记录为准。该成品是可运行的 Node.js 源码包，有 PowerShell 启动器，不是 Windows 原生安装程序；程序和真实数据始终分开放。
