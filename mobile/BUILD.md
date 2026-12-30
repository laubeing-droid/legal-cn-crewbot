# CrewBot Android 0.2.0-rc.6

适用 Android 10 或以上。自用测试包 `crewbot-shell-debug.apk` 采用调试签名。安装前请核对本次交付包里的 SHA-256，保持 Android System WebView 为最新版。旧版本若使用不同签名，先在主机撤销旧设备，再卸载重装。

## 连接主机

1. 先在电脑启动 CrewBot。主机保留回环监听，使用可信私网 HTTPS 反向代理。Windows 便携版双击「配置手机访问.cmd」填写地址。源码版把精确的 HTTPS 源写入 `PANGDUN_ALLOWED_ORIGINS`，例如 `https://crewbot.example.internal`。代理保留原始 Host，转发 WebSocket，关闭事件流缓冲，连接超时设在 45 秒以上。证书须受手机系统信任。详见 [设备与网络说明](../docs/TOBS.md)。
2. 电脑打开「跨机协作 → 生成一次性配对码」。手机选「直连 CrewBot 地址」，填同一 HTTPS 源和 32 位配对码，十分钟内点「保存并连接」。请勿在手机输入主机控制口令。配对码只用一次，验证失败或重装后重新生成。
3. 可勾选「后台接收审批提醒」，Android 13 以上还要允许系统通知。以后在右上菜单随时开启或关闭，无须再次配对。拒绝通知仍可进任务页处理。在电脑开启某岗位的通知后，手机也可收到该岗位的私聊回复和例程受阻提醒。
4. 打开某个同事的会话聊天或交办。点「+ 附件」从系统文件选择器选取文件，选定后上传到主机暂存，确认后发送。工作台可查进度，打开 64 KiB 以内的 UTF-8 纯文本或确认保存产物。点私聊「通话」时再授权麦克风。丢机或换机请在电脑「跨机协作 → 刷新设备」撤销对应设备，已下载到公共 Downloads 的文件需另行处理。
5. 退出时通过右上菜单「退出并清除本机连接」确认清除凭据和未发草稿。此操作不会删除主机已有工作，请在原主机另行撤销设备。

## 后台提醒能做什么

- 开启后会有一条低优先级的连接状态通知。主机发来待审批事件时，手机核对最新工单，另发一条高优先级提醒。提醒不含会话内容、工具参数或凭据。点开直达原任务，仍需阅读和明确确认。通知栏不能批准动作。
- 手机保存当前任务和审批编号的组合，重复事件、断线补发及进程重启均按组合去重。主动划掉提醒后，同一项不会反复响。已批准、拒绝、撤销或停手的事项下次同步时从通知栏移除。工作流后续产生新审批编号时会再次提醒。
- 直连采用 Android 前台服务 `remoteMessaging`，不经过第三方推送。主机每 15 秒发送心跳，45 秒无数据后重新连接，失败退避 1 至 60 秒。断网时通知显示重连，恢复时重新核对 `/api/work?pending=1` 返回的待审编号。响应超过 16 MiB 会放弃本次同步并重试。主机返回 401 或 403 会关闭服务并清除提醒。
- 主机按岗位通知开关发送 `notify.available`。私聊回复按会话合并，例程受阻合并到一条提醒。点开直达会话或例程页。手机系统通知设置可以单独关闭「私聊与例程受阻」。首次开启跳过历史聊天提醒，断线恢复按游标补发。主机只保留最近一万条事件，长时间断网后请在应用内核对完整消息和任务记录。待审批核对独立于这些提示和岗位开关。
- 后台连接会额外消耗电量和流量。系统省电、休眠、代理缓冲、断开私网、强制停止与厂商后台限制都可能推迟或阻断提醒。系统回收后可按 Android 策略恢复服务，强停或设备重启后需重开应用。高风险授权可能在五分钟内失效，处理前以任务页为准。
- 高级中继仅保留旧的网页配对入口。它要求自备兼容的 HTTPS 页面读取 `sessionStorage["crewbot-relay-offer"]`，未验证中继端到端，不能使用本版原生审批提醒。

## 设备与权限

直连通过 `POST /api/devices/redeem` 换取独立凭据。Android Keystore 中的 AES-GCM 密钥按服务地址保护凭据。升级删除旧的明文口令，关闭应用备份和设备数据迁移。仅配置的同源页面在文档启动时取得 `window.crewbotDeviceToken`，请不要在该源混放不可信网页。主机可单独撤销设备，岗位授权、设备签发等管理动作仍须在主机操作。

系统文件选择器只接受用户授权读取的内容 URI，每次最多 8 个。原生下载限定同源的聊天附件、工单产物、跨机往来文件和文本回执，拒绝 HTTP 重定向。文件由应用直接读取，不在系统下载队列保存凭据。确认后通过 `MediaStore.Downloads` 写入公共目录，完整读完才发布。下载期间请保持应用打开，断线或退出后回到原任务重试。预览只显示纯文本。直连首页或任务页遇到网络错误会重新请求同源 GET 页面，不会重发写入或审批。

| Android 权限 | 使用范围 |
|---|---|
| INTERNET | 私网 HTTPS 和语音 WebSocket |
| RECORD_AUDIO | 仅直连的同源通话按需申请麦克风，定位和摄像头请求拒绝 |
| POST_NOTIFICATIONS | 用户选择后台提醒后申请 |
| FOREGROUND_SERVICE 和 FOREGROUND_SERVICE_REMOTE_MESSAGING | 用户启用后，接收主机审批事件并显示连接状态 |

后台机制参照 [Tobs 官方 Android 源码](https://github.com/BotHarness/DeepSeekBot/tree/4e5310f518647bb5f82009b66d7cf8cd973e151f/apps/mobile/modules/conversation-notifications/android/src/main/java/expo/modules/conversationnotifications) 的 `ConnectionService.kt` 与 `ApprovalAlerts.kt`。本应用使用原生 Java 适配同类前台服务、通知通道和审批对账行为，复用 CrewBot 的 SSE、工单和 Tobs 设备配对。没有打包 Expo、React Native 或 Tobs 云服务。APK 附 [BotHarness MIT 许可](app/src/main/assets/BOT-HARNESS-LICENSE)。唯一直接的 Android 依赖为 AndroidX WebKit 1.12.1，Apache-2.0。

## 构建与验签

安装 JDK 17、Android SDK 34、Build Tools 34.0.0 和 platform-tools。设置 JAVA_HOME 与 ANDROID_HOME。构建使用 Gradle Wrapper 8.9、Android Gradle Plugin 8.7.3。Windows 可在 mobile 目录运行 `gradlew.bat assembleDebug lintDebug`，APK 位于 `app/build/outputs/apk/debug/app-debug.apk`。在 Bash 下可用以下命令生成交付副本。

```sh
cd mobile
bash gradlew --no-daemon --max-workers=2 assembleDebug lintDebug
mkdir -p dist
cp app/build/outputs/apk/debug/app-debug.apk dist/crewbot-shell-debug.apk
"$ANDROID_HOME/build-tools/34.0.0/apksigner" verify --verbose dist/crewbot-shell-debug.apk
"$ANDROID_HOME/build-tools/34.0.0/aapt" dump badging dist/crewbot-shell-debug.apk
sha256sum dist/crewbot-shell-debug.apk
"$ANDROID_HOME/platform-tools/adb" install -r dist/crewbot-shell-debug.apk
```

## 云端复验

审计候选的本机调试 APK 共 3,222,848 字节，SHA-256 为 `e288cb1e6521259f065779550aae9864df35e8adf1f5458093f8e3ed95493a4a`。包内 assets/LICENSE 与仓库根目录 LICENSE 逐字节相同，并附 BotHarness 许可、Apache 2.0 和组件说明。Gradle 构建成功，Android Lint 显示 `No issues found`，apksigner 验证 v2 签名成功，aapt 读出包名 `app.crewbot.shell`、版本 0.2.0-rc.6（3）、最低 API 29、目标 API 34。CI 或自行构建使用的调试签名和散列可能不同，请对照各自交付清单。初次构建时未连接实体手机。之后的模拟器实测见[交付记录](../docs/DELIVERY.md)。

以下命令从仓库根目录运行。最后一项另需 JDK 17、OpenSSL 和 curl。仅为在桌面 JVM 执行 Android 的 Java 源文件，脚本从 Maven Central 取 `org.json:json:20250517` 并校验 SHA-256，也可用 `CREWBOT_JSON_JAR` 指向对应文件的绝对路径。它不会进入 APK。

```sh
node --test test/devices.test.mjs test/voice-ui.test.mjs test/notify-push.test.mjs
node mobile/checks/notifications.mjs
```

Linux 云机运行了 Android 的 Java 配对、文件和事件客户端。临时回环 HTTPS 代理连接实际 CrewBot 服务器，服务器使用独立数据库和合成岗位。检查了配对码单次兑换、中文附件和核验产物的实际字节、文本预览、切断事件流、主机重启、私聊通知开关、重连去重、批准或停手后移除提醒、撤权关闭。代理另行注入重定向、截断及超限响应，检查拒绝保存。测试库将例程到期时间提前，由实际调度器触发错过周期的提醒。此检查不包含 Android 设备、真实语音或付费模型。

## Android 实机检查（真机未验，等设备）

1. 用 `adb devices` 确认测试机在线，安装后按上方步骤配对。拒绝再重开通知权限，核对右上菜单和系统通知均能控制提醒。
2. 退到桌面，在电脑新建一项需批准的写文件任务。检查锁屏通知不泄露内容，断网并恢复后同一审批只提醒一次。点通知，核对任务编号及请求内容，再在手机批准。检查电脑工单完成，手机能下载并打开结果文件。
3. 再交办一项，提醒出现后在电脑停手，检查系统通知消失。重启手机后打开应用，验证免重复配对、未结任务仍可见。撤销此设备，确认事件通道关闭，无法继续操作。
4. 配好语音供应商后，直连私聊打开通话，允许麦克风，说话、打断、语音交办并挂断。核对转写、真实工单、审批和纪要。再次进入会话，确认麦克风已释放。
5. 选择中文名附件，取消一次，重新选择并发送。点附件后取消保存，再次操作并确认。检查下载目录内仅有完整文件。预览纯文本产物，断网中断一次下载并返回原任务重试，核对字节和摘要。通过跨机协作页领取文本回执和二进制附件，核对下载文件的 SHA-256。
6. 分别给开启、关闭岗位通知的同事发送私聊。主机重启再接通私网，检查只提醒已开启的岗位。点开应进入对应会话。再在系统设置禁用「私聊与例程受阻」，检查待审批提醒仍送达。首次打开时先断开私网，恢复后检查页面自动连接，工单没有重复。
