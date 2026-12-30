# CrewBot rc.6 试用前审计

2026-12-30 · 施工分支 `codex/cloud-crewbot-optimization` · 从 `a3eab48` 到 [`cc6aaf4`](https://github.com/laubeing-droid/legal-cn-crewbot/commit/cc6aaf4ff75001866e1d4612715b36dcb75dd38c)

**建议从 Windows 单机试用开始，保留重要操作审批。** 按[便携版说明](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/WINDOWS.md)先运行“验证安装.cmd”，再运行“双击启动.cmd”。旧团队先备份、取消旧启动项并停服，换目录解压。版本号仍为 0.2.0-rc.6，请按文末散列区分新旧。模型可能提交格式错误的文件，涉及金额、编号和对外材料时，先读拟写正文，再核对下载件。结果不明的外发先查目标系统，不要重新交办。

## 一单能否接着做

- **浏览器交办**。从候选源码包启动，在 Chromium 创建两个岗位，用本地 Qwen3-0.6B，群聊点名一人只收到一个回答。服务已受理时切断响应，重交仍是一单。待批时强停服务，重启后换手机宽度的浏览器查原单并批准，执行一次新建。覆盖工作区同名文件后，历史下载仍为原始 57 字节。[下载画面](evidence/audit/received.png) · [文件](evidence/audit/meeting.txt) · [工单及散列](evidence/audit/browser.json)
- **失败两次**。两个隔离容器通过 Tobs LAN 交办，要求回执恰好五位编号。Qwen3-1.7B [第一次多写了换行和城市，第二次多写了换行](evidence/audit/failed-proposals.json)。两次均停在待批，由验收脚本发现不符并停止。产品不会自动理解这一格式要求，文件核验只确认写入后读回的字节。
- **另一次成功**。保持同样的任务与断言，换 Qwen3-4B-Instruct-2507 和新随机编号。承办端读附件、申请写文件，强停后同一工单和审批恢复。配对协议客户端批准一次，仅创建一次，发件端下载到 `78400` 五个字节。撤销主机后已下载文件仍可读。[交办原件](evidence/audit/dispatch.txt) · [回执](evidence/audit/receipt.txt) · [执行记录](evidence/audit/network.txt)
- **传输边界**。同一 Linux 云机上两容器独立磁盘、私有网桥、无目录挂载。六类样本 PNG、PDF、DOCX、XLSX、PPTX、长文本回传散列一致。篡改、撤回、撤权后重配均不能领取旧件。每单一份附件，**上限 20 MiB**。20,971,520 字节的 CSV 收到 86,016 字节时杀进程，重启续传成功。再多一字节被拒且对端无来信。原脚本用 Node 26.13.1，另取 Windows 包里的源码与依赖在候选 Linux 容器 Node 26.15.1 重试边界，同样通过。两轮含故障和下载分别耗时 43.184、38.189 秒。

## 安装、权限和恢复

| 环境 | 本轮观察 |
| --- | --- |
| [Windows Server 2025 CI](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52672003852/job/163005268405) | 从候选提交构建并解压到中文路径。首次启动、停止、DPAPI、重复启动、待批重启、备份恢复、旧口令失效、分岗记忆及 Edge 回环任务通过。DSH RC2 在隔离窗口点击一次，UI Automation 和独立文件均回读 42。CI 在隔离环境预先同意电脑操作，未实测个人 Windows 登录和交互式授权。便携包未另加发布者签名。 |
| 官方 DSH Web 0.4.0-rc.2 | Linux 隔离安装实际 tgz，启用后键盘进入。无审批通道拒绝，重启旧令牌失效。使用[受控模型和单次批准](evidence/audit/dsh-rc2.json)核对宿主权限、续接、禁用和卸载。另用[本地真实 Qwen 模型](evidence/audit/dsh-local.json)经宿主接口交办并重启，下载的通知与浏览器试验同散列，最后移除插件。 |
| 工具和故障 | 岗位白名单内的读取无需逐次确认。网络搜索仍可能传出查询词。可单独授权工作区内新建且不覆盖。编辑、删除、命令、外发、浏览器交互和电脑操作保留逐次审批。过期、撤销、换参数和重复调用不能沿用批准。中断时可恢复安全步骤，结果未知的写操作冻结，已存回执补发去重。详见[工具表](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/TOOLS.md)。 |
| [Tobs](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/TOBS.md) 与 [IM](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/IM.md) | 真实 LAN 传输和回执丢失恢复通过。Chromium 分离会话完成配对、领取、审批、下载、撤权。Java 直连客户端接临时 HTTPS 主机验证断线与重启。官方 im-provider 4.32.0-botharness.31 在 RC2 实装、注入、无账号重连和移除。飞书、Slack、Discord、微信和 QQ 使用模拟平台。 |
| Android | **Android 15 虚拟设备，调试签名**。[首跑](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52671111055/job/163002387925)安装成功后报找不到 MainActivity。aapt 确认入口存在。仅在验收脚本中增加首次启动前当前用户的启动器解析检查，不重试启动。原失败根因尚未确定。[复跑](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52672987850/job/163008485416)通过模式切换、拒绝 HTTP、深链、掩码、不可信 TLS 握手拒绝、休眠唤醒同进程、强停重开和卸载。未验证有效账号配对。 |
| Android 10 | 本地纯软件虚拟设备安装交付 APK。[从设备读回的安装文件](evidence/audit/android-10-installed.txt)与下载包逐字节一致。启动时系统界面一度无响应，等待后[进入配对页](evidence/audit/android-10.png)。模式切换、HTTP 拒绝、深链和掩码通过。WebView 74 被拦在配对之前，未进入 TLS 测试。HTTP 拒绝与旧版提示首次截屏为空，已核对[控件树文字](evidence/audit/android-10-status.txt)及[同进程唤醒后的画面](evidence/audit/android-10-resumed.png)。强停重开无残留连接，已卸载。 |

**尚未验证的场景包括**不同物理电脑跨网、真实 Tailscale 或 Connect、外部平台账号、实体手机私网配对、锁屏与后台通知、真机通话、真实模型供应商账单、个人 Windows 10/11，以及整套 Compose 与 Caddy 部署。设备现场复验按[手机操作](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/mobile/BUILD.md)、[双主机](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/TOBS.md)和[渠道绑定](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/IM.md)进行。勿将主机端口公开。Grok Bot 仅作交办、找回、交付体验的参考，本轮没有接入其云服务。

## 修正与隐私核对

1. 原 Windows 包和插件依赖清单里的 Zod 4.4.3 命中[高危公告](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)，锁至 4.6.7。Windows 内置 Node 从 26.13.1 升至 26.15.1，覆盖[上游安全更新](https://github.com/nodejs/node/blob/v26.15.1/doc/changelogs/CHANGELOG_V26.md)，按 npm 完整性与 [Node 官方散列](https://nodejs.org/dist/v26.15.1/SHASUMS256.txt)核对。未判定旧问题在本应用内可触发。核查 43 个锁定依赖和[60 组基线公开版本及更新版公告](evidence/audit/dependencies.json)，更新版未命中。Windows 中 8 个 npm 运行依赖共 1,641 个文件与原始包逐字节一致。公告核查不涵盖所有间接构建工具或未知问题。
2. Android 补入项目许可、第三方说明与 Apache 2.0 全文。保留 BotHarness MIT 声明，[Tobs 1.8.2 对应源码](https://github.com/BotHarness/DeepSeekBot/tree/4e5310f518647bb5f82009b66d7cf8cd973e151f)。Android lint、调试签名校验通过。APK 新增三个许可附件，原清单和三个 DEX 字节未变。Windows 和 DSH 包均指向实际许可。**仓库与源码包的根 package.json 仍有历史 MIT 字段，授权以 [LICENSE](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/LICENSE) 的 MITNC-1.0 限制为准。** 本轮未改许可正文。
3. 私有目录解包时 Docker 原有非特权用户读不到程序，启动报 EACCES。仅修正镜像内只读程序文件属组和读取权限，补入 LICENSE。候选镜像用 UID 1000、只读根、无网络、无端口映射、去除全部 capabilities 启动。匿名访问状态接口返回 401，认证后 200，日志未出现临时口令。
4. 核对旧总包、四类新旧交付物、归档路径、嵌套 JAR、私钥与令牌特征、账本和配置文件。两次源码包分别与对应 Git 树的 395、397 个文件一致。候选 Windows 和插件的 src 与 public 均匹配提交。Gitleaks 8.30.1 扫历史和解包目录，仅命中同一豆包公开协议参数，客户访问凭据另行提供。额外规则命中测试用 URL 与样例令牌。对旧包及证据 129 张不同 PNG 在本地 OCR 排查，新包复用相同图像，本次新增截图另行查看。**未发现用户密钥、真实聊天、案件或私人记忆进入交付物**。扫描无法排除所有图像文字遗漏，不涉及用户本机或私人账本。

## 复验与构建身份

[基线 Windows](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52583165766)与[上次 Android 15](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52579462345)各有成功记录。本次[候选打包与 Windows](https://github.com/laubeing-droid/legal-cn-crewbot/actions/runs/52672003852)独立通过。下列散列适用于本地交付的 `cc6aaf4ff75001866e1d4612715b36dcb75dd38c`，CI 独立构建的 APK 调试签名可能不同。后续 `d71993e` 只改模拟器验收脚本，本报告提交只更新文档与试验样本。

| 文件 | 字节 | SHA-256 |
| --- | --- | --- |
| crewbot-src-0.2.0-rc.6.zip | 6950098 | e5fa9830b2ce5b024140ae5e2f69ae5ba248e5146c9d9cb240484a3bc69a2435 |
| crewbot-shell-debug.apk | 3222848 | e288cb1e6521259f065779550aae9864df35e8adf1f5458093f8e3ed95493a4a |
| crewbot-windows-x64.zip | 49265967 | 76796615550fe494f0b39227d1515666094c646abd147640de869e6e452997d4 |
| crewbot-0.2.0-rc.6.tgz | 1687248 | 5c566fc810a2a2686b031ed2e5f7074468e66de09d87ee792e1fcfad7c198333 |

在 Node 26 的空白测试目录执行下列命令。HTTP、重启和常规回归使用隔离数据。此次在 `a8d7665` 的解包源码执行主回归，至候选提交只改 Dockerfile 和文档。主套件 254 通过、0 失败，跳过不受支持的主机与无浏览器两项环境分支。HTTP 16 项和重启 4 种情形通过。跨机脚本另需 Linux、Docker 与[样本生成依赖](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/TOBS.md)。

```sh
npm ci --ignore-scripts --prefix relay
npm ci --ignore-scripts --prefix integrations/tobs
npm test
node test/http-smoke.mjs
node test/restart-acceptance.mjs
npm test --prefix integrations/tobs
python3 test/network-containers.py
python3 test/network-containers.py --boundary
```

- 按[本机模型](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/LOCAL-MODEL.md)分别运行 `python3 test/overnight-browser.py` 和 `node scripts/dsh-local-model.mjs`。宿主权限另按 [DSH](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/DSH.md) 运行 `node scripts/dsh-rc2-smoke.mjs`。Tobs 的实装用例需指定 `CREWBOT_IM_TARBALL`，本次已另用官方发行包单跑。
- 1.7B 按[容器复验](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/docs/TOBS.md)运行 `python3 test/network-containers.py --model`。4B 对照仅在一次性源码副本中将脚本内的 `Qwen3-1.7B` 和权重摘要换成 [desktop-model.sh](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/scripts/desktop-model.sh) 中 `Qwen3-4B-Instruct-2507` 和对应的合并文件摘要，保持任务、审批条件和断言不变。试验记录仅用随机样本，去除临时地址和调用标识。
- Android 先核对散列，再按[设备说明](https://github.com/laubeing-droid/legal-cn-crewbot/blob/cc6aaf4ff75001866e1d4612715b36dcb75dd38c/mobile/BUILD.md)用 `adb install -r crewbot-shell-debug.apk` 安装到测试设备。调试签名不同时先处理旧设备绑定和本地草稿。仅在一次性空白模拟器运行 [CI 设备脚本](https://github.com/laubeing-droid/legal-cn-crewbot/blob/d71993e3e0a2a8f6bbbe5a15c9276e13d8ab12f9/mobile/checks/android-device.py)，结束会卸载应用。
