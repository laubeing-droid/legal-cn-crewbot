# mobile/ — CrewBot Android 薄壳

纯 WebView 壳（无 RN/Flutter/Compose）。业务全部在 CrewBot Web 端；壳只做六件事：

1. **首启配置页**：直连模式（地址 + 控制口令）或中继模式（中继页面地址 + 配对信息）。
2. **口令带入**：文档脚本阶段写入 `sessionStorage`，页面启动即登录（见下方契约）。
3. **下载转发**：`DownloadListener` → 系统下载管理器 → 公共 `Downloads/`。
4. **权限弹窗转发**：页面申请麦克风/摄像头 → Android 运行时权限弹窗 → grant/deny 回填；定位一律拒绝。
5. **深链**：`crewbot://room/<会话id>` 跳原会话；`crewbot://pair?…` 带入中继配对信息。
6. **渲染进程崩溃自愈**：`onRenderProcessGone` 拆毁重建 WebView（参照 openclaw `ControlUiWebView.kt` 的公开做法，代码自写）。另含状态栏配色与返回键导航。

## 工程结构

```
mobile/
├── settings.gradle / build.gradle / gradle.properties   # AGP 8.7.3，Gradle 8.9
├── gradlew / gradle/wrapper/                            # wrapper（发行包地址指向官方源）
├── dist/crewbot-shell-debug.apk                         # 本波构建产物（debug 签名，自用直装）
└── app/
    ├── build.gradle                                     # namespace app.crewbot.shell，minSdk 29，targetSdk 34
    └── src/main/
        ├── AndroidManifest.xml                          # INTERNET + RECORD_AUDIO（语音通话）；crewbot://room 与 crewbot://pair 深链
        ├── java/app/crewbot/shell/MainActivity.java     # 壳全部逻辑，单文件
        └── res/                                         # 暗色主题（#121719）、配置页布局、自绘图标
```

依赖仅一个：`androidx.webkit:webkit:1.12.1`（文档脚本注入 `addDocumentStartJavaScript`），开源（Apache-2.0 / AndroidX）。

**W8 新增**：AndroidManifest 增加 `RECORD_AUDIO` 权限——用途：岗位级语音通话（Web 端在私聊会话点「通话」，
页面 getUserMedia 采集麦克风，经 `/api/voice` WebSocket 上行；壳内不自写采集代码，仍只做权限弹窗转发，
见 `MainActivity.answerPermissionRequest` 对 `RESOURCE_AUDIO_CAPTURE` 的动态请求与 grant）。

## 语音通话真机手测清单（W8，真机未验，等设备）

1. 装壳：`adb install app-debug.apk` → 配置主机地址与口令 → 免登录进入私聊会话。
2. 开通话：私聊头部点「通话」→ 首次弹系统麦克风权限，允许后浮层状态行变「通话中」，计时器走字。
3. 说一句话：浮层转写区出现「你：…」与岗位回复的实时转写文本。
4. 挂断：点「挂断」→ 状态行显示通话时长与转写摘要，点「关闭」收起浮层；再进会话页麦克风指示灯已灭。

## 本波实际构建记录（2026-12-03，W4）

产物已就位：`mobile/dist/crewbot-shell-debug.apk`（3,155,760 字节，`aapt dump badging` 核验：
`app.crewbot.shell` v0.1.0，minSdk 29 / targetSdk 34，仅 INTERNET 权限，两个深链 filter 均已编入）。

过程如实记录（三个工具全缺 + 代理出境断，走了镜像路线）：

1. **代理**：`127.0.0.1:10808` 端口可达、CONNECT 隧道能建立（HTTP 200），但境外站点 TLS 握手无响应
   （dl.google.com / services.gradle.org / api.adoptium.net 全部超时，纯 http 目标也超时；国内直连正常）。
   结论：出境链路本波窗口不可用，改用国内镜像，全部直连（不挂代理）。
2. **工具来源**（均在仓库外 `<ASCII 构建根>\` 安装，产品仓零污染）：
   - OpenJDK 17.0.2：`https://mirrors.huaweicloud.com/openjdk/17.0.2/openjdk-17.0.2_windows-x64_bin.zip`
   - Gradle 8.9：`https://mirrors.cloud.tencent.com/gradle/gradle-8.9-bin.zip`
   - cmdline-tools：`https://mirrors.cloud.tencent.com/AndroidSDK/commandlinetools-win-11076708_latest.zip`
   - platform 34：`.../AndroidSDK/platform-34-ext7_r03.zip`；build-tools 34：`.../AndroidSDK/build-tools_r34-windows.zip`；platform-tools：`.../AndroidSDK/platform-tools-latest-windows.zip`
   - 许可证：`sdkmanager --licenses --sdk_root=…` 接受（生成 `sdk/licenses/`）
3. **Maven 依赖**（AGP 8.7.3、androidx 等）：仓库内 `settings.gradle` 保持官方 `google()`/`mavenCentral()`
   （CI 用）；本机构建时用仓库外 init 脚本把 aliyun 镜像前置（见附录 A）。AGP 经该镜像自动补齐了
   platforms/android-34 与 build-tools/34.0.0 的 `package.xml` 元数据（手动解包缺元数据时 AGP 会自动装包）。
4. **中文路径**：AGP 拒绝非 ASCII 项目路径。实际构建在 ASCII 路径副本 `<ASCII 构建根>\mobile`
   进行，wrapper 与产物回拷入仓。CI 在 ASCII 路径构建不受影响；在中文路径本地构建的替代做法是
   `android.overridePathCheck=true`，不推荐（AGP 明确警告可能构建失败）。
5. **构建命令**（本波实际执行，Gradle 二进制与 init 脚本均在仓库外）：

   ```sh
   cd <ASCII 构建根>
   JAVA_HOME=<ASCII 构建根>/jdk/jdk-17.0.2 \
   ./gradle/gradle-8.9/bin/gradle -I <ASCII 构建根>/aliyun-init.gradle \
     -p mobile :app:assembleDebug
   ```

   构建中出现并已修复的问题（如实留档）：Java 文件混入 Kotlin 属性写法（`settings` 等）、
   `PermissionRequest.Resource` 型不存在（框架 API 实为 `String[]`）、XML 注释含 `--`、
   `Intent.parseUri` 的受检异常未被捕获。

## 标准构建步骤（任何人）

要求：JDK 17、Android SDK（platforms;android-34 + build-tools;34.0.0 + platform-tools + 已接受 licenses）、
网络可达 google()/mavenCentral()（或按附录 A 换镜像）。

```sh
cd <仓库>/mobile
./gradlew assembleDebug        # 产物：app/build/outputs/apk/debug/app-debug.apk
```

安装：`adb install app-debug.apk`，或把 APK 传到手机直接点开（debug 签名，自用）。

## 壳与 Web 端的契约（W7 与后续波次必读）

| 事项 | 契约 | 依据 |
|---|---|---|
| 直连登录 | 壳在文档脚本阶段写 `sessionStorage["pangdun-token"] = 控制口令`；页面启动即已登录，用户无需再敲口令。壳内「连接设置」就是登出入口 | `public/shared.js:11` 与 `public/app.js:17` 都从该键读 |
| 下载鉴权 | `/api/work/<id>/artifacts/*` 需要 `Authorization: Bearer`；壳对同源下载补此头，仅直连模式持有口令时补 | `src/server.mjs:319` 的 /api 统一门 |
| 深链-会话 | `crewbot://room/<会话id>`（如 `dm:chief`、`group:<uuid>`，见 `src/core.mjs:99`、`public/app.js:158`）。壳注入 JS：拉 `/api/state` 找会话名，按名字点对应 `.room-link`（Web 端按钮无 id 属性可寻址，`public/app.js` 的 `directory()`）；约 5 秒内未命中则放弃，停留当前页 | 匹配依赖会话名唯一 |
| 深链-配对 | `crewbot://pair?…`（`relay/src/pairing.mjs` 的 `pairingUri`）。壳把整条 URI 原样存进口令字段，并按 `server` 参数猜页面地址（ws→http、wss→https），用户可改 | `relay/src/pairing.mjs:19` |
| 中继凭据传递 | 中继模式下壳写 `sessionStorage["crewbot-relay-offer"]` = 口令字段原值（整条 `crewbot://pair?…` URI 或裸码）。**这是壳侧单方提议的键名**，中继页面侧契约尚未定稿；页面确定读取方式后如需改键，壳内只动 `KEY_RELAY_OFFER` 一处 | 本波新增，未对齐验证 |
| WebView 兼容 | 文档脚本注入需 `WebViewFeature.DOCUMENT_START_SCRIPT`；本机 WebView 过旧时降级为页面自登录（Toast 提示），不硬失败 | androidx.webkit |

## W7 手测清单（壳侧相关项）

1. 首启见配置页；输 `http://<主机>:8765` + 控制口令 →「保存并连接」→ 免登录进入私聊/群。
2. 错误地址（非 http/https）与空口令各自有提示，不误连。
3. 菜单「连接设置」改地址重连；「重新加载」断网恢复后可用。
4. 交办任务产物的「下载产物」→ 系统下载通知 → `Downloads/` 出现文件。
5. 页面内麦克风/摄像头请求 → 弹系统权限框；允许后页面拿到采集，拒绝后页面收到 deny。
6. 深链（应用在前台 / 后台 / 未启动三种状态各试）：
   `adb shell am start -a android.intent.action.VIEW -d "crewbot://room/dm:<botId>"`
   → 跳到对应会话；不存在会话 id → 停留当前页不崩。
7. `adb shell am start -a android.intent.action.VIEW -d "crewbot://pair?v=1&server=wss://…&host=…&key=…&code=…&name=…"`
   → 配置页中继模式已带入。
8. 返回键：有页内历史回退；无历史退出。配置页按返回 → 已有配置时回连接页。
9. 渲染崩溃自愈（真机验证项）：开发者选项开启「不保留活动」+ 低内存压测，或等真实崩溃；
   壳应弹「已自动重建」并重新加载，不整应用闪退。

## 单元测试声明

**无单元测试。** 壳逻辑以「构建通过（assembleDebug + aapt badging/xmltree 核验）+ 上述 W7 手测清单」覆盖，
本波如实声明，未伪造测试。

## 已知限制（如实）

- **系统通知栏**：壳未实现。Android WebView 不支持 Web Notification API（`public/app.js:437` 的
  `new Notification` 在壳内不触发系统通知）；推送→系统通知链路待中继推送契约（本波 B 组）定稿后由壳侧承接，深链入口已就位。
- 中继模式端到端未联调（中继页面侧消费者尚缺），仅配置链路与凭据透传就位。
- 深链会话跳转依赖会话名唯一；同名会话命中第一个。
- debug 签名交付，无 release 签名配置（自用，不上架）。
- `mobile/` 本波未提交 git（与并行工人共享工作树，由波末统一收口）。

## 附录 A：国内镜像 init 脚本（仅本机构建用，不进 CI）

保存为 `aliyun-init.gradle`（仓库外任意位置），构建时 `-I` 传入：

```groovy
settingsEvaluated { settings ->
    def depRepos = settings.dependencyResolutionManagement.repositories
    def kept = new ArrayList<>()
    depRepos.each { r -> try { kept << r.url } catch (Exception ignored) { kept << null } }
    depRepos.clear()
    depRepos.maven { url 'https://maven.aliyun.com/repository/public' }
    depRepos.maven { url 'https://maven.aliyun.com/repository/google' }
    kept.each { u -> if (u != null) depRepos.maven { url u } }

    def pluginRepos = settings.pluginManagement.repositories
    def keptPlugins = new ArrayList<>()
    pluginRepos.each { r -> try { keptPlugins << r.url } catch (Exception ignored) { keptPlugins << null } }
    pluginRepos.clear()
    pluginRepos.maven { url 'https://maven.aliyun.com/repository/gradle-plugin' }
    pluginRepos.maven { url 'https://maven.aliyun.com/repository/public' }
    pluginRepos.maven { url 'https://maven.aliyun.com/repository/google' }
    keptPlugins.each { u -> if (u != null) pluginRepos.maven { url u } }
}
```

## 附录 B：GitHub Actions 一键构建（维护者侧，可选）

本波本机构建已成功，此文件**未**安装为 workflow（`.github/` 不在本波改动范围内）。需要 CI 兜底时，
把下面内容存为 `.github/workflows/android-build.yml`：

```yaml
name: android-shell-build
on:
  workflow_dispatch:
  push:
    paths: [mobile/**]
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with: { distribution: temurin, java-version: '17' }
      - uses: android-actions/setup-android@v3
      - name: Assemble debug APK
        run: cd mobile && ./gradlew assembleDebug --no-daemon
      - uses: actions/upload-artifact@v4
        with:
          name: crewbot-shell-debug
          path: mobile/app/build/outputs/apk/debug/app-debug.apk
```
