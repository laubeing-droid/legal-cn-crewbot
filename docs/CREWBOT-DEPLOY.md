# CrewBot 自托管部署与恢复

只部署单人团队。程序和私聊、群、任务、工作区、工单成果都在自己的电脑；DSH 不作为运行宿主。容器没有 Docker socket、系统宿主挂载和云电脑，也不附带 DSH。需要原生 DSH 的岗位另按 [DSH 接入说明](DSH.md) 在可信环境中配置，不能借 Docker 启动验证声称 Windows DSH 已可用。

## 直接在 Windows 启动

[Windows 便携包](WINDOWS.md)已含 Node.js 26.15.1。源码运行需要 Node.js 26 或更高版本，基础功能无需安装 npm 依赖。解包后按[首页的合成启动说明](../README.md)先跑。常驻运行可由电脑所有者配置 Windows 服务管理器或任务计划程序；这个交付**不会替你安装**后台服务，也不会把长期凭据写进 Windows 任务参数。建议用专用低权限账户，配置只读程序文件、仅该账户有权写的数据目录和本人保存的环境变量。关机、休眠时手机不能继续派活。

## Docker（可选）

需要 Docker Engine 28+ 与 Compose 2.30+。旧版 Docker 的回环端口发布有同网段边界差异，见 [Docker 端口发布文档](https://docs.docker.com/engine/network/port-publishing)；这里的密钥文件用 [Compose 原样 env 文件格式](https://docs.docker.com/reference/compose-file/services/#format)。不要加入宿主机网络、发布零地址端口或允许公网探测。容器没有 root 权限，根文件系统只读；SQLite、工作区及成果都在 `data` 私用持久卷。仅数据卷路径允许 app 正常写入，临时文件进入 `/tmp`。镜像只复制明确列出的应用源文件，不把密钥、配置私件或 SQLite 放入镜像层。部署前查看 Dockerfile 和 Compose，不运行来源不明的替代镜像。

1. 复制 `config/bots.example.json` 为 `config/bots.local.json`，按岗位编辑。只放环境变量名字，不放密钥值。生产请使用真实 API 后端；合成独立试跑要显式启用 `PANGDUN_SYNTHETIC=1`、使用独立 Compose 项目与数据卷。
2. 在项目目录以安全的本地编辑器创建 `.env.crewbot.local`，文件仅本人可读。内容为每行 `变量=值`，不加引号、行内注释或 BOM。令牌可用 `node src/cli.mjs token` 生成。容器内环境对有 Docker 管理权限的人可见，不适合多人共用同一个 Docker 管理账户；不要复制 Compose 的完整解析输出到日志。
   ```dotenv
   PANGDUN_TOKEN=替换为生成的私有控制口令
   DEEPSEEK_API_KEY=仅在本地填写；变量名与岗位的 keyEnv 一致
   # 使用加密记忆时另填独立的 CREWBOT_MEMORY_KEY，由本人生成并离线保管。
   # 如本人已配置真实的私网 HTTPS 入口，去掉下一行开头的井号后替换为精确来源：
   # PANGDUN_ALLOWED_ORIGINS=https://crewbot.example.internal
   ```
3. 只在自己的宿主机执行：
   ```sh
   docker compose config --quiet
   docker compose up -d --build --wait
   docker compose ps
   ```
   端口默认 `127.0.0.1:8765`；需要更换宿主端口，设置 Compose 插值环境变量 `CREWBOT_HOST_PORT` 后再启动。应用进程本身只监听其容器内回环，Caddy 边车使用同一网络命名空间转接，不能从宿主直接绕过应用令牌。固定两个镜像的摘要后再用于有变更控制的长期部署。升级前停服做全实例快照，再重建两项服务。不要用 `docker compose down -v` 清理；该参数会删除数据卷。
4. 在本机打开浏览器，输入访问令牌，确认能看到私聊和群组，然后用测试 Bot 派一件低风险任务。容器健康检查会用认证访问 `/api/state`；它只回答能否读取已启动的应用状态，不探测真实模型账单，不做执行验收。用另一个同网段设备验证服务的 HTTP 端口确实不能直接访问；只有明确批准的私网入口可以远程访问。

### 手机私网 HTTPS

宿主端口只给本机和同机反代用。远程由用户自有私网 ACL 限制设备、由已有 HTTPS 反代终止 TLS，再向 `http://127.0.0.1:8765` 转发。不要自动建公网隧道。示例仅在宿主和设备都已经信任该域名证书、DNS 实际解析到你的私网 IP 时成立：

```caddyfile
crewbot.example.internal {
    bind <替换为本机实际私网地址>
    reverse_proxy 127.0.0.1:8765 {
        flush_interval -1
    }
}
```

域名和端口必须与 `PANGDUN_ALLOWED_ORIGINS` 精确匹配（`https://域名[:端口]`，不加路径或末尾斜杠）。转发保留客户端 Host、Origin、Authorization，流式事件禁缓存/缓冲，不记录认证头。见 [Caddy 反代文档](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)。私网设备身份不代替 CrewBot 控制令牌；进入手机页面后仍需输入令牌。当前包不自动部署 TLS 或私网设施。

## 停服备份与无覆盖恢复

`scripts/backup.mjs` 只备份指定的一份 SQLite，不是完整的 CrewBot 退路。全实例使用下列脚本，涵盖：

- `pangdun.sqlite`、`crewbot-work.sqlite`、`crewbot-tickets.sqlite`；
- `crewbot-workspaces/`、`crewbot-artifacts/`，包括空目录；
- 存在时的 `crewbot-bots.json` 管理配置（密钥引用名，不是密钥）。启动时另从实例之外提供的本地配置和凭据需分别保管，不会自动纳入。如启用了加密记忆，恢复必须用同一个 `CREWBOT_MEMORY_KEY`（32 字节随机值的 base64url），请把密钥与数据快照分开保管。新建该项密钥可用 `node src/cli.mjs token` 生成，但不要替换已经加密的数据所用的原密钥。仅记忆库内容受其保护，普通会话和工作区不借此宣称全盘加密。

先暂停接收工作，让已有任务妥当结束或留断点，完全退出应用和任何导入、编辑脚本。不能靠删掉 SQLite `-wal` 或 `-shm` 解除错误。针对未清理的运行锁，先确认进程不在，然后安全重启应用核对未完任务，再正常关闭。参数 `--confirm-server-stopped` 是操作者对已停写的明确确认，不抵消活动数据库、残留锁或文件变化检查。

**Windows**（示例目录按现场替换；目标目录不能事先存在，父目录需要已存在）：

```powershell
node scripts/crewbot-snapshot.mjs backup "$env:LOCALAPPDATA\Pangdun\data" "D:\CrewBotBackup\crewbot-01" --confirm-server-stopped
node scripts/crewbot-snapshot.mjs restore "D:\CrewBotBackup\crewbot-01" "D:\CrewBotRecovery\crewbot-01" --confirm-server-stopped
Get-Content -LiteralPath "D:\CrewBotRecovery\crewbot-01\.crewbot-restore-complete.json"
$env:PANGDUN_DATA = "D:\CrewBotRecovery\crewbot-01"
.\scripts\pangdun-start.ps1
```

**Docker**（Bash 示例，挂载存档目录与镜像内 `node` 用户必须拥有匹配读写权限；不要为省事转用 root 或给整个卷开放权限）：

```sh
docker compose stop ingress crewbot
docker compose run --rm --no-deps --entrypoint node \
  -v /your/private/backup-dir:/snapshots \
  crewbot scripts/crewbot-snapshot.mjs backup /var/lib/crewbot/instance /snapshots/crewbot-01 --confirm-server-stopped
docker compose -p crewbot-recovered run --rm --no-deps --build --entrypoint node \
  -v /your/private/backup-dir:/snapshots:ro \
  crewbot scripts/crewbot-snapshot.mjs restore /snapshots/crewbot-01 /var/lib/crewbot/instance --confirm-server-stopped
CREWBOT_HOST_PORT=8767 docker compose -p crewbot-recovered up -d --wait
```

恢复从独立项目的新数据卷验证，不覆盖、删除或启动旧任务。启动的是恢复目录，不是存档目录。检查恢复前已有的群、任务回执和完整工作产物，再决定是否切换入口。如果复用另一个测试项目名，先查是否已有目标数据，脚本会拒绝覆盖。

生成快照后核对 `CREWBOT-SNAPSHOT.json`，它是生成成功的标记。脚本逐文件校验 SHA-256、完整清单，并在隔离副本核验 SQLite；恢复最后写 `.crewbot-restore-complete.json`。没有对应标记的失败目录不能上线。要求本地文件系统支持同卷硬链接（Windows 推荐 NTFS）；不要直接对云同步虚拟目录做阶段发布。标记/散列用于发现不完整或损坏，不是数字签名；保存位置需防止他人改动。备份内容可能含全部私聊和工作资料，不和软件包同放、不公开、不自动推远端；同步真实数据需另有明确授权。

## 验证范围

[本次候选审计](RELEASE-AUDIT.md)覆盖了隔离容器内的构建与启动。完整 Compose 和私网 HTTPS 部署仍需在目标环境核验。

此前在云端 Linux / Node 24 环境运行了合成全实例备份与恢复测试，包含数据库、工单成果、工作区、人工篡改、活动/陈旧锁、覆盖拒绝，以及真实应用进程通过合成数据恢复并回读群组和加密记忆。当时对 Compose 只做了 YAML 解析和约束断言。

恢复时，未完成的工作、工单与群协作默认冻结，不自动补发请求；快照原件保持不变，恢复回执记录冻结的条数。
