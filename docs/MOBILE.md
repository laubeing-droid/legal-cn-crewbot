# 手机（Android 壳）构建、安装与配对（docs/MOBILE.md）

`mobile/` 是 CrewBot 的 Android **WebView 薄壳**：业务全部在自托管的 CrewBot Web 端，壳只做首启配置、口令带入、下载转发、权限弹窗转发、深链和渲染进程崩溃自愈。构建细节与全部已知限制的权威记录是 [mobile/BUILD.md](../mobile/BUILD.md)；本文是使用者视角的入口。

## 构建

要求：JDK 17、Android SDK（platforms;android-34 + build-tools;34.0.0 + platform-tools，已接受 licenses）、能访问 google()/mavenCentral()（或按 BUILD.md 附录 A 换国内镜像）。**AGP 拒绝非 ASCII 项目路径**，中文路径机器请在 ASCII 路径副本构建。

```sh
cd mobile
./gradlew assembleDebug        # 产物：app/build/outputs/apk/debug/app-debug.apk
```

发行包已带一枚本机构建的 `mobile/dist/crewbot-shell-debug.apk`（debug 签名，自用直装；`aapt dump badging` 口径：`app.crewbot.shell` v0.1.0，minSdk 29 / targetSdk 34，仅 INTERNET 权限）。需要 CI 兜底时用 BUILD.md 附录 B 的 GitHub Actions 配方。

## 安装与首启

1. `adb install app-debug.apk`，或把 APK 传到手机直接点开（debug 签名自用，不上架）。
2. 首启见配置页，二选一：
   - **直连模式**：填 `http://<主机IP>:<端口>` + 控制口令（`PANGDUN_TOKEN`）。壳把口令写进页面的 `sessionStorage["pangdun-token"]`，页面启动即登录；壳菜单「连接设置」就是登出入口。
   - **中继模式**：填整条 `crewbot://pair?…` 配对 URI（或裸配对码），壳按 `server` 参数猜页面地址（ws→http、wss→https），可手改。
3. 前提：主机侧已在跑（见 README「启动」），远程直连须有你自己的私网 HTTPS 入口（[部署文档](CREWBOT-DEPLOY.md)），中继模式见 [docs/RELAY.md](RELAY.md)。

### 最简路径（Tailscale，零代码，家内外通吃）

主机服务按安全设计**只监听本机回环**（`server.mjs` 硬闸：非环回地址拒绝启动），所以手机连电脑必须经一个 HTTPS 入口。最省事的入口是 [Tailscale](https://tailscale.com)（免费）：

1. 电脑与手机都装 Tailscale 并登同一账号（各自获得仅你账号可达的虚拟域名）；
2. 电脑上执行 `tailscale serve 8765`（把 127.0.0.1:8765 挂成 `https://<机器名>.ts.net`，自动带有效证书）；
3. 启动服务时设 `PANGDUN_ALLOWED_ORIGINS=https://<机器名>.ts.net`（让前门认该来源）；
4. 手机壳直连模式填 `https://<机器名>.ts.net` + 控制口令。

不想装 Tailscale：用自有反向代理（Caddy/nginx）监听私网地址转发到 127.0.0.1:8765，`PANGDUN_ALLOWED_ORIGINS` 照配——**不要**让端口绕过入口直接暴露（服务有硬闸，这是设计而非缺陷）。

## 权限行为

- **下载**：交办产物点「下载产物」→ 壳转发给系统下载管理器 → 落公共 `Downloads/`；壳对同源下载自动补 `Authorization: Bearer` 头（仅直连模式持有口令时）。
- **麦克风/摄像头**：页面发起采集时弹 Android 运行时权限框，允许/拒绝回填页面；**定位一律拒绝**。
- 除此之外壳只声明 `INTERNET` 一个权限（见 `AndroidManifest.xml`），不申请存储、联系人或通知权限。

## 深链

- `crewbot://room/<会话id>`：跳回原会话（如 `dm:chief`、`group:<uuid>`）。会话 id 依赖会话名唯一匹配；约 5 秒未命中停留当前页，不崩。前台/后台/未启动三种状态都会进。
- `crewbot://pair?…`：把配对 URI 带进配置页的中继模式。

## 通知：如实边界

**壳未实现系统通知栏。** Android WebView 不支持 Web Notification API，页面内的 `new Notification` 在壳内不会触发系统通知；`AndroidManifest.xml` 也未声明通知权限。中继推送（`pushSealed`）的加密信封协议已就绪（[docs/RELAY.md](RELAY.md)），但「推送 → 系统通知」的壳侧承接与页面侧契约**未交付**，深链入口已就位。当前版本看通知 = 打开页面自己看。

## 配对流程（含未完成项）

主机生成一次性配对 URI → 手机深链/粘贴进中继模式 → 端到端握手（配对码只出现在加密明文，中继不可见）。**如实**：主机侧配对码生成的界面/HTTP 入口与壳侧中继页面的消费端在本交付里都还没有接通（见 [docs/RELAY.md](RELAY.md) 的「如实边界」与 mobile/BUILD.md「已知限制」），所以中继模式端到端在真机上**未联调**；已可验的是配置链路与凭据透传。

## 手测清单

验收以 [mobile/BUILD.md](../mobile/BUILD.md) 的「W7 手测清单」为准（首启免登录、错误地址提示、下载、权限框、深链三态、返回键、渲染崩溃自愈）。真机链路未验的项不得记为已验。
