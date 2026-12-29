# CrewBot Android 0.2.0

适用 Android 10 或以上。自用测试包 `crewbot-shell-debug.apk` 采用调试签名。安装前请核对本次交付包里的 SHA-256，保持 Android System WebView 为最新版。旧版本若使用不同签名，先在主机撤销旧设备，再卸载重装。

## 连接主机

1. 先在电脑启动 CrewBot。主机保留回环监听，使用可信私网 HTTPS 反向代理。把精确的 HTTPS 源写入 `PANGDUN_ALLOWED_ORIGINS`，例如 `https://crewbot.example.internal`。代理保留原始 Host，转发 WebSocket，关闭事件流缓冲，连接超时设在 45 秒以上。证书须受手机系统信任。详见 [设备与网络说明](../docs/TOBS.md)。
2. 电脑打开「跨机协作 → 生成一次性配对码」。手机选「直连 CrewBot 地址」，填同一 HTTPS 源和 32 位配对码，十分钟内点「保存并连接」。请勿在手机输入主机控制口令。配对码只用一次，验证失败或重装后重新生成。
3. 可勾选「后台接收审批提醒」，Android 13 以上还要允许系统通知。以后在右上菜单随时开启或关闭，无须再次配对。拒绝通知仍可进任务页处理。
4. 打开某个同事的会话聊天或交办，在「任务」页看进度和下载产物。点私聊「通话」时再授权麦克风。丢机或换机请在电脑「跨机协作 → 刷新设备」撤销对应设备，已下载到公共 Downloads 的文件需另行处理。
5. 退出时通过右上菜单「退出并清除本机连接」确认清除凭据和未发草稿。此操作不会删除主机已有工作，请在原主机另行撤销设备。

## 后台提醒能做什么

- 开启后会有一条低优先级的连接状态通知。主机发来待审批事件时，手机核对最新工单，另发一条高优先级提醒。提醒不含会话内容、工具参数或凭据。点开直达原任务，仍需阅读和明确确认。通知栏不能批准动作。
- 手机保存当前任务和审批编号的组合，重复事件、断线补发及进程重启均按组合去重。主动划掉提醒后，同一项不会反复响。已批准、拒绝、撤销或停手的事项下次同步时从通知栏移除。工作流后续产生新审批编号时会再次提醒。
- 直连采用 Android 前台服务 `remoteMessaging`，不经过第三方推送。主机每 15 秒发送心跳，45 秒无数据后重新连接，失败退避 1 至 60 秒。断网时通知显示重连，恢复时重新核对 `/api/work`。响应超过 16 MiB 会放弃本次同步并重试。主机返回 401 或 403 会关闭服务并清除提醒。
- 后台连接会额外消耗电量和流量。系统省电、休眠、代理缓冲、断开私网、强制停止与厂商后台限制都可能推迟或阻断提醒。没有开机自启，系统终止后请重开应用，已开启提醒的设备会重新连接。当前只提醒待审批，普通聊天、例程和任务进展请在应用中查看。高风险授权可能在五分钟内失效，处理前以任务页为准。
- 高级中继仅保留旧的网页配对入口。它要求自备兼容的 HTTPS 页面读取 `sessionStorage["crewbot-relay-offer"]`，未验证中继端到端，不能使用本版原生审批提醒。

## 设备与权限

直连通过 `POST /api/devices/redeem` 换取独立凭据。Android Keystore 中的 AES-GCM 密钥按服务地址保护凭据。升级删除旧的明文口令，关闭应用备份和设备数据迁移。仅配置的同源页面在文档启动时取得 `window.crewbotDeviceToken`，请不要在该源混放不可信网页。附件与工单下载限定同源路径，经系统下载管理器保存。主机可单独撤销设备，岗位授权、设备签发等管理动作仍须在主机操作。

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

当前云端交付的调试 APK 共 3,242,257 字节，SHA-256 为 `faaaa7af08ce79374418d2d344ffa3d2144685081111c72b6f229d78cb3ac380`。Gradle 构建成功，Android Lint 显示 `No issues found`，apksigner 验证 v2 签名成功，aapt 读出包名 `app.crewbot.shell`、版本 0.2.0、最低 API 29、目标 API 34。自行构建时签名和散列可能不同。

以下命令从仓库根目录运行。最后一项另需 JDK 17、OpenSSL 和 curl。仅为在桌面 JVM 执行 Android 的 Java 源文件，脚本从 Maven Central 取 `org.json:json:20250517` 并校验 SHA-256，也可用 `CREWBOT_JSON_JAR` 指向对应文件的绝对路径。它不会进入 APK。

```sh
node --test test/devices.test.mjs test/voice-ui.test.mjs
node mobile/checks/notifications.mjs
```

Linux 云机运行了实际的 Java 配对和事件客户端，使用临时本机 HTTPS 证书、独立数据库、真实服务器和合成岗位，检验配对、出现待审、切断事件流、拒绝 HTTP 重定向、重连去重、批准或停手后移除、撤权关闭。此检查没有执行 Android 通知栏、Keystore、实际麦克风或真实模型。

## Android 实机检查（真机未验，等设备）

1. 用 `adb devices` 确认测试机在线，安装后按上方步骤配对。拒绝再重开通知权限，核对右上菜单和系统通知均能控制提醒。
2. 退到桌面，在电脑新建一项需批准的写文件任务。检查锁屏通知不泄露内容，断网并恢复后同一审批只提醒一次。点通知，核对任务编号及请求内容，再在手机批准。检查电脑工单完成，手机能下载并打开结果文件。
3. 再交办一项，提醒出现后在电脑停手，检查系统通知消失。重启手机后打开应用，验证免重复配对、未结任务仍可见。撤销此设备，确认事件通道关闭，无法继续操作。
4. 配好语音供应商后，直连私聊打开通话，允许麦克风，说话、打断、语音交办并挂断。核对转写、真实工单、审批和纪要。再次进入会话，确认麦克风已释放。
