# CrewBot 加密中继（docs/RELAY.md）

主机与手机之间的端到端加密隧道。中继把两条 WebSocket 按「设备编号」配成一条链路，只转发不透明帧：它核对谁可以在链路的哪个阶段发哪类帧，但**读不了任何内容**。部署细节速查另见 [relay/README.md](../relay/README.md)；本文面向部署者补充端口、配对、限值与密钥保管。

## 设计参考来源声明

配对流程、帧协议分级、限值口径、设备盘点存储格式的**设计要点**参照了 DS-Bot 项目的 `link/` 模块（开源，Apache-2.0）。本项目的 `relay/` 实现**全部自写**，未拷贝其任何代码；帧集合、密钥调度、信封格式按 CrewBot 自身需要重新设计（帧集合含 `push`、无分片机制、信封上限 2400B）。Apache-2.0 要求的许可与声明随源保留于 `relay/`。

## 端口与部署

中继是独立 Node 进程（`relay/` 目录，`npm install` 后 `npm start`）：

```sh
PORT=8787 HOST=0.0.0.0 CREWBOT_RELAY_DATA=./devices.json npm start
```

- 监听默认 `0.0.0.0:8787`，WebSocket 路径固定 `/v1/relay`；`GET /healthz` 返回 `{"state":"ok"}` 用于探活。
- 中继只说明文 `ws://`：**对外必须放在你自己控制的 TLS 反向代理之后**，手机与主机填 `wss://` 地址。反代需放行 WebSocket 升级，不要缓存事件帧。
- 主机侧不需要开放任何入站端口：主应用设置 `CREWBOT_RELAY_URL=wss://你的中继域名/v1/relay` 后**主动出站**连接中继（`src/server.mjs`）；环回监听与控制口令认证不变。

### 中继环境变量（默认值见 relay/server/main.mjs）

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `HOST` / `PORT` | `0.0.0.0` / `8787` | 监听地址 |
| `CREWBOT_RELAY_DATA` | 不设（仅内存） | 设备盘点文件路径；要跨重启保住已配对设备就必须设 |
| `CREWBOT_RELAY_MAX_SOCKETS` | `256` | 全局并发套接字 |
| `CREWBOT_RELAY_MAX_SOCKETS_PER_ADDRESS` | `64` | 单地址并发套接字 |
| `CREWBOT_RELAY_MAX_NEW_DEVICES_PER_HOUR` | `20` | 单地址每小时新认领设备 |
| `CREWBOT_RELAY_MAX_BYTES_PER_HOUR` | `67108864` | 单设备每小时转发字节 |
| `CREWBOT_RELAY_DEVICE_TTL_DAYS` | 不设（不清） | 设备失联多少天后清理 |

## 配对流程

1. 主机生成一枚**一次性配对码**（同一时刻只开放一枚，5 分钟过期，错 5 次即关闭），并组装 `crewbot://pair?v=1&server=…&host=…&key=…&code=…&name=…` 配对 URI（`relay/src/pairing.mjs` 的 `pairingUri`）。
2. 手机持有该 URI（Android 壳支持 `crewbot://pair?…` 深链带入，见 [docs/MOBILE.md](MOBILE.md)），连上 `server` 指向的中继，与主机做两步加密握手：双 ECDH（临时×静态 + 静态×静态）+ ChaCha20-Poly1305。**配对码只出现在加密握手明文里，中继全程看不到。**
3. 主机核对「设备编号 ↔ 身份公钥」配套后落信任设备表；新设备必须持开放中的配对码。设备编号 = `base64url(sha256(X25519公钥)[:16])`，hello 时中继现场重推核对。
4. 链路就绪后走 `relay` 帧：方向分离密钥 + 严格递增计数器（中继核对单调性，防重放）。

**当前交付的如实边界**：主机侧的配对码生成/设备撤销在 `src/relay-client.mjs` 已实现（`createPairing`/`revokeDevice`）并由 `test/relay.test.mjs` 覆盖，但**尚未接出 HTTP/界面入口**；手机壳侧的配对凭据透传（`sessionStorage["crewbot-relay-offer"]`）就位，中继页面的消费端也**未定稿**。即：端到端配对在真实手机上**未联调**，本波可验的是中继部署、协议与推送单测。

## 尺寸与协议上限

- 控制帧 64KiB；转发帧 256KiB；单条端到端明文 512KiB；推送信封 2400B。
- 控制帧类型：`hello`、`hello.ack`、`connect.request/incoming/accepted/rejected`、`secure.handshake`、`relay`、`push`、`ping/pong`、`error`。
- 隧道内主机只放行白名单动词（`src/relay-client.mjs`）：会话列表分页、会话消息分页、发消息、审批（含撤销）、outbox 回执、事件流订阅；其余一律 `VERB_NOT_ALLOWED`。
- 通知推密封装（B3）：紧急事件（审批/提问/消息）→ `pushSealed`，未连接即刻返回 false，**不排队不重试**；中继按帧转投，读不了内容。

## 密钥保管

- **主机身份**：X25519 私钥存于数据目录 `relay-host.json`（原子写、0600）。首次启动生成后立即落盘——中继在 hello 时就按令牌认领设备，丢失该文件等于换新身份，需重新配对。**备份全实例快照不包含它**（快照只收账本、工作区、产物与岗位盘点），请按敏感凭据单独保管或接受「恢复后重新配对」。
- **中继侧**：`devices.json` 只存 `deviceId → {role, identityKey, tokenHash(=sha256), firstSeen, lastSeen}`，令牌哈希 constant-time 比对；中继不存任何消息内容、不存配对码、不存身份私钥。
- **手机侧**：身份密钥由壳生成并保存在应用私有存储；配对码是短时凭证，用后即弃（主机侧一次性消费）。
- TLS 证书与私钥归你的反代管；中继进程本身没有 TLS。
- 撤销设备：主机从信任表删除后，该设备无法再握手（已建链路随断开失效）。

## 与中继无关的边界

中继只负责加密转发与配对准入，不改变 CrewBot 的审批、审批撤销与外发口径；手机经隧道做的事与网页直连完全同一套权限。中继不可达时主应用照常工作（`pushSealed` 返回 false，界面直连不受影响）。
