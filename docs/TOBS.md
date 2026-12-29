# 手机、跨机同事和消息渠道

## 用手机登录

1. 在主机登录，在搜索里找「跨机协作」，点击「生成一次性配对码」。新码会替代旧码，十分钟后过期，使用一次即作废。配对码和登录口令都请保密。
2. 手机通过[私网 HTTPS 入口](MOBILE.md)打开同一主机的 `/network`，填写设备名和配对码。配对码只在 HTTPS 或本机的页面提交。不要把管理口令复制到手机，不要在公网暴露 CrewBot 端口。语音连接参数含鉴权信息，私网反向代理禁止记录请求查询串。
3. 配对成功后，手机能接收消息、聊天、交办、逐单审批、查看进度、通话和下载文件。手机无权签发其他设备凭据、扩大授权、增改岗位和例程、改写记忆或配对新主机。请只授权自己的设备。
4. 手机丢失或换机，在主机「跨机协作 → 刷新设备」中找对应设备，选择「撤销」。现有事件流和语音连接会断开，已下载文件无法收回。清除手机浏览器数据会丢失本地凭据，需重新配对。恢复快照后请重新授权全部设备。

该功能直接复用官方设备配对模块，不需要安装网络扩展。主机只保留凭据摘要和设备状态。仅未使用的配对码存在当前进程，重启失效。

## 两台电脑交换任务

Windows 便携版在两台电脑上各双击「配置跨机协作.cmd」，按向导配置正式团队，然后从第 2 步开始。源码版两端需要 Node.js 26。首次在各自的 CrewBot 目录运行以下命令，选择私网地址、名称和对外开放的岗位。安装和设置脚本不会启动服务。

```sh
npm ci --prefix integrations/tobs --omit=dev --ignore-scripts
node integrations/tobs/setup.mjs
```

1. 在启动 CrewBot 的同一终端执行向导打印的变量设置，照 [README](../README.md) 启动主机。开机启动的服务应在服务环境配置同一个 `CREWBOT_TOBS_HOME`。每台设备、每个独立实例各用一个私有目录，不能共用、复制或放到仓库中。
2. 打开「跨机协作 → 添加电脑」。同一局域网可选附近的设备，也可在两台电脑间交换配对信息。通过另一条可信渠道核对完整公钥，双方各自批准一次。若只批准一边，双方不能接收任务。
3. 刷新，选择本机发件岗位和对方承办岗位，输入交付要求，可选一份随单文件，核对接收人并确认。消息送达只代表对方收到通知，领取完成要在接收端核对。对方点「领取文件」并检查，若中途断线，恢复后点「继续领取」。按需勾选「接单后必须交付文件」，确认接单后，才会在承办机上创建工单，进入常规审批流程。只给承办岗位开通必要工具。发件人无权读取承办机的工作区或记忆。
4. 承办方打开工单查看交付内容，点「去原来信核对并回传」。每张来信可选一次回传。点「发送已核验文件」发送工单读回的原件和回复。点「另选本机交付件」可上传本人检查过的文档或图片，接收端可验证传输完整性，文件内容由你负责。点「回传结果」发送岗位的文字回执，或点「核对并回传正文」选择一个核验过的纯文本文件发送原文。确认接收方与全文，检查是否含有隐私。服务会核对工单原件与 SHA-256，拒绝替换、截断或临时改写。另一台电脑和已配对手机可从跨机协作页点「保存回传正文」领取。
5. 断线后先刷新。接单时若恰好重启，服务按来信编号只读查找已有工单。无法确认送达时显示「送达待核对」，不会自动重发，也不会接受同一对岗位再次发送相同的待核正文。收到与原请求匹配的回复会恢复送达状态。否则请先向对方核实，再在主机上点「确认对方已收到」或「确认对方未收到」。记录核对结果本身不会发信。

**传输范围**　[官方消息类型](https://github.com/BotHarness/DeepSeekBot/blob/4e5310f518647bb5f82009b66d7cf8cd973e151f/packages/core/src/devices/bot-network-wire.ts) 与 [路由接口](https://github.com/BotHarness/DeepSeekBot/blob/4e5310f518647bb5f82009b66d7cf8cd973e151f/packages/core/src/devices/bot-network-port.ts) 提供联系人、消息和因果编号。工单由 CrewBot 在承办机管理。「核对并回传正文」使用普通私信，限非空 UTF-8 纯文本，最多 20,000 个 UTF-16 码元。外部聊天渠道仅可回传文字回执。

**文件原件**　两端都需启用新版 CrewBot 的 LAN 直连，单个文件 1 字节至 20 MiB。格式可选 PNG、JPEG、WebP、GIF、PDF、Word、Excel、PowerPoint、TXT、CSV、MD。发送端确认后仅分享指定版本，接收端点「领取文件」，核对 SHA-256 后点文件名下载。接单会把经核验的附件以独立名称放到承办岗位的工作区，避免重名覆盖。请先确认来源可信。内容可能被所选岗位发送给模型，二进制格式的解析和编辑取决于岗位工具。文件完整性检查不能代替病毒扫描。

官方 Bot Network 的私信只提供文字。复用官方 [附件校验与范围解析](https://github.com/BotHarness/DeepSeekBot/tree/4e5310f518647bb5f82009b66d7cf8cd973e151f/packages/core/src/attachments) 及同一个 Noise 加密通道，在 LAN 适配层增加可选文件引用和限范围读取。以 84 KiB 为一段，写入本机独立数据库。每次读取检查主机、双方当次授权、岗位、消息和文件散列。断线或重启后可从上次已保存的位置继续。未添加公共下载端口。原版 Tobs、纯 Tailnet 或 Connect 路由不会自动获得这个扩展，未确认支持时直接提示。

**撤销与重连**　主机端点「撤回分享」可停止指定文件后续读取，已下载的副本无法收回。撤销许可会阻止新消息，已接单工单需另行停止，对方已经收到的文字也无法收回。重新批准同一台 LAN 主机后，旧授权下的待接单或待回传消息仍保留在历史中，请重新交办。升级前的旧记录只能核对本机批准时间。接单时需要双方在线以复核岗位和许可。

网络配置在 `CREWBOT_TOBS_HOME/settings.json`，可停服后编辑。相同目录的 `tobs.sqlite` 单独保存本机身份私钥、授权、渠道绑定与跨机往来，必须限制本机文件访问权限。该目录独立于主实例快照，备份时请停服并单独保护。每台主机都要有自己的身份。Tobs 兼容的岗位 ID 只用小写字母和数字，允许单个连字符分隔。未列入 `publish` 的岗位不公布。

- **局域网**。环回地址只用于本机联调。跨机请选实际的 RFC1918 私网 IPv4 地址，默认端口 8767，只接收经 Tobs Noise 握手的消息，不提供管理接口。可选 `"discovery":true` 启用官方组播发现，会在局域网公布主机名、公钥和端口。地址改变后请重新交换配对信息。
- **Tailscale**。两台机器用自己的账号连接同一可信 Tailnet，确保 `tailscale status --json` 和 `tailscale whois --json 对端地址` 可用。双方设置 `"tailscale":true` 后重启，同样交换配对信息。Tobs 模块在 Tailnet 接口上选择 43191–43198 中可用的端口，通过节点身份与 Noise 验证。未启用局域网时向导可选环回。
- **Connect**。需要已经授权且未绑定其他 Bot Network 身份的 Connect 主机、同一账号、有效的 Connect HTTPS 入口。将该主机的 `/botharness-device/bots/v1/` 转发至加密连接端口，保持原始路径和请求体，不附加代理的 Cookie 或 Authorization。设置环境变量 `CREWBOT_CONNECT_ACCESS_TOKEN`、`CREWBOT_CONNECT_RELAY_KEY`，在配置顶层添加 `connect` 对象，字段为 `relay`（已核实的 HTTPS 源）、`accountId` 和 `localId`（Connect 主机 ID）。刷新将通过官方模块注册身份，不要指向其他人的主机。过期凭据需要在原账号系统更新。此适配不代办账号、隧道或续期。

## 在 DSH 中接收渠道消息

先按[消息渠道安装、掉线恢复与测试](IM.md)核对宿主服务。

按 [DSH 安装说明](DSH.md) 启动，DSH 进程也需要上述私有目录环境变量。使用宿主现有的 `dshIm` 服务及其官方「设置 → IM 机器人」登录。不要启动两个接收器争用同一账号。Tobs 官方账号支持 Slack、Discord、飞书或 Lark、QQ 和微信，内部渠道标识分别为 `slack`、`discord`、`feishu`、`qq`、`weixin`。

在网络配置顶层添加 `im` 数组，每项填写实际绑定。使用渠道各自的原始标识，账号指纹来自宿主已认证账号，字段说明如下。

| 字段 | 内容 |
| --- | --- |
| platform | 渠道标识 |
| accountRef | 宿主 IM 账号的 botId |
| fingerprint | 服务 describeBot 返回的 account.fingerprint，64 位小写十六进制 |
| botId | 本机承办岗位 ID |
| senders | 允许发消息给该岗位的用户 ID 数组 |
| conversations | 获准的会话或群组 ID 数组 |

重启后在跨机协作页核对账号连接状态。仅允许名单中的人和会话，群聊须明确点名，不接其他机器人发来的群消息。消息进入同一收件箱，接单、审批和回传仍需本人操作。账号改变、原路由不可信或渠道回复窗口过期时不自动改发到其他会话。当前仅桥接文字，实际可用渠道依赖宿主、平台权限和在线状态。

## 来源与实测范围

- 源码为 [BotHarness/DeepSeekBot 固定提交](https://github.com/BotHarness/DeepSeekBot/tree/4e5310f518647bb5f82009b66d7cf8cd973e151f)，MIT，Copyright (c) 2026 BotHarness，附 [原许可](../integrations/tobs/BOT-HARNESS-LICENSE)。复用 `packages/core/src/devices` 下的设备配对、LAN 发现及双向准入、Tailnet、Connect、路由和消息传输，`packages/host-protocol/src/noise/xk.ts` 以及 `packages/core/src/messaging/dsh-im.ts` 的五渠道检查。无像素素材、主题或专有接口。
- npm 对照包 `@botharness/tobs@1.8.2` 的 tgz SHA-256 为 `f4a38e7d497cee1756c68b9b9258cbb0bec8430fe56dc5ed14fdc2be4141b66d`。按发行包的 `cordis.im.patch.yml` 和 `@botharness/im-provider@4.32.0-botharness.31` 核对服务。后者 tgz SHA-256 为 `761d43a2b564d438719afa313abeb66c92a3b47c8f2b332785e22a46653f2524`。对照发行包和源码各自固定，未假定两者构建完全相同。只依赖宿主实际提供的服务，没有再分发 IM Provider。
- [构建脚本](../integrations/tobs/vendor.mjs) 会先核对原始 Git 提交和许可。网络模块用本地错误类型代替宿主错误基类，配对模块去除未开放的私有中继令牌接口，LAN 增加上述文件能力。要复核生成内容，请在清洁检出对应提交后执行以下命令。

```sh
npm ci --prefix integrations/tobs --ignore-scripts
npm run vendor --prefix integrations/tobs -- /path/to/DeepSeekBot
git diff --exit-code -- integrations/tobs/upstream.mjs src/tobs-pairing.mjs
```

常规验证命令如下。最后一条需要 Python Playwright 和本机 Chromium，可通过 `CREWBOT_BROWSER` 指定 Chromium 可执行路径。

```sh
node --test test/devices.test.mjs
npm test --prefix integrations/tobs
python3 integrations/tobs/browser-check.py
```

- 在同一 Linux 云机实跑两个独立 CLI 进程和两份数据库，使用合成岗位和真实 Tobs LAN 传输，检查双向准入、去重、重启、逐单审批、实际落盘、结果回传和撤权。用环回代理断开已送达消息的应答，再重启发件机，获回原工单结果后恢复送达状态。接单后改写工作区副本，工单存档和收件方主机、配对设备请求下载的 34 字节文件散列一致。另用临时 SQLite 触发器打断接单记账，重启后找回原工单。Tailnet 复验使用官方路由、环回监听与模拟成员身份。见[运行记录与版本散列](../integrations/tobs/verification.txt)。
- 真实 HTTP、事件流和 WebSocket 验证设备访问与撤销。Chromium 的独立浏览器上下文以键盘和触摸完成配对、接单、下载和回传。见 [桌面](evidence/network-desktop.png)、[移动视口](evidence/network-phone.png)、[回传正文](evidence/return-phone.png)、[回传辅助树](evidence/return-phone.txt) 和对应的 [桌面辅助功能树](evidence/network-desktop.txt)、[移动辅助功能树](evidence/network-phone.txt)。
- 五渠道通过了 Tobs 官方适配器的受控消息验证，额外使用发行包的 DeliveryService 接入模拟平台传输。可在独立目录运行 `npm pack @botharness/im-provider@4.32.0-botharness.31 --ignore-scripts`，核对上方散列后解包，安装其所需的 `qrcode@1.5.4`。把 `CREWBOT_IM_PROVIDER` 指向解包后的 package 绝对路径，再运行 `npm test --prefix integrations/tobs`。该检查不登录外部账号。
- 未验证不同物理主机间的路由、真实 Tailscale 或 Connect 账号、真实渠道和手机硬件。现场按上述步骤让第二台独立设备完成来信、交办、回传和撤权，检查同一工单与双方收件箱。不要在真实用户群试发，不要向陌生人分享配对码。

### 跨主机复验

在仓库根目录安装 Tobs 依赖后，用 `CREWBOT_BROWSER=/usr/bin/chromium python3 integrations/tobs/browser-check.py` 复验桌面与配对手机视口。需要 Python Playwright。试用 [手机收件](evidence/file-incoming.png) 和 [桌面取件](evidence/file-returned.png) 所示流程时，确认文件来自预期岗位。

另用安装了 Docker、Pillow、python-docx、openpyxl、python-pptx 和 reportlab 的 Linux 执行 `python3 test/network-containers.py`。需要能运行脚本指定摘要的 Node 26 镜像。两个独立容器只有私有网桥互通，无目录挂载，安装完成后才生成六种文件。合成岗位走接单与审批，回传操作选择承办机实际收到的原件。独立校验原件、岗位工作区和下载件，强停接收端再续传，核验撤权和篡改。[实测记录](evidence/isolated-files.txt) 只证明隔离主机间文件交接和读取权限，不代表模型读懂了文档或已在异地物理设备上验收。

### 从附件提取编号并交回新建文件

另一次使用 [Qwen3-1.7B 的真实工单](evidence/isolated-model.txt)。两端启动后，发件方才生成随机五位数，只写入随单文本。承办端在容器内用 llama.cpp 读取随单资料，提出新建 receipt.txt。检查文件名和完整内容才允许继续。待审时强制结束承办服务，重启后对照原工单、批准编号和参数。由新配对的测试客户端批准，任务仅写入一次。交付与发件端的下载走局域网和独立鉴权，按最初随机数字的散列严格比对。验收客户端用程序模拟配对设备的操作。未测试真人审批速度。

在上述 Docker 环境中另需 Ubuntu x64、Python 3.11+ 与经过散列核验的公开权重。先在独立终端按[模型来源](DESKTOP.md)运行下方第一条，等服务加载后按 Ctrl+C 停止。第二条使用已下载的缓存，将模型装进承办容器，数据目录不挂载。模型判断不符会在批准前停止，保留失败信号。

```sh
export CREWBOT_LLM_CACHE="$HOME/.cache/crewbot/local-llm"
CREWBOT_TOOLS_MODEL=Qwen3-1.7B bash scripts/desktop-model.sh
python3 test/network-containers.py --model
```
