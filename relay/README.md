# CrewBot 加密中继（crewbot-relay）

手机与主机之间的端到端加密隧道。中继把两条 WebSocket 按「设备编号」配成一条链路，
只转发不透明帧——它核对谁可以在链路的哪个阶段发哪类帧，但读不了任何内容。

## 设计来源声明

配对流程、帧协议分级、限值口径、设备盘点存储格式的**设计要点**参照了
DS-Bot 项目的 `link/` 模块（开源，Apache-2.0 许可）。
本项目实现**全部自写**，未拷贝其任何代码；帧集合、密钥调度、信封格式均按
CrewBot 自身需要重新设计（如：帧集合含 `push`、无分片机制、信封上限 2400B）。

## 部署

需要 Node ≥ 24。

```sh
npm install
PORT=8787 HOST=0.0.0.0 CREWBOT_RELAY_DATA=./devices.json npm start
```

中继只说明文 `ws://`；对外部署请放在 TLS 反向代理之后，把 `wss://` 地址填进主机的配对码。
设备盘点 `devices.json` 只存 `deviceId → {role, identityKey, tokenHash(=sha256), firstSeen, lastSeen}`，
`.tmp` 原子改名落盘、权限 0600；令牌哈希用 constant-time 比对。中继不存任何消息内容。

| 环境变量 | 默认 | 含义 |
|---|---|---|
| `HOST` / `PORT` | `0.0.0.0` / `8787` | 监听地址 |
| `CREWBOT_RELAY_DATA` | 不设（仅内存） | 设备盘点文件路径 |
| `CREWBOT_RELAY_MAX_SOCKETS` | `256` | 全局并发套接字 |
| `CREWBOT_RELAY_MAX_SOCKETS_PER_ADDRESS` | `64` | 单地址并发套接字 |
| `CREWBOT_RELAY_MAX_NEW_DEVICES_PER_HOUR` | `20` | 单地址每小时新认领设备 |
| `CREWBOT_RELAY_MAX_BYTES_PER_HOUR` | `67108864` | 单设备每小时转发字节 |
| `CREWBOT_RELAY_DEVICE_TTL_DAYS` | 不设（不清） | 设备失联多少天后清理 |

## 协议速览

- 控制帧为 JSON：`{v, id, type, timestamp, payload}`，`v=1`；
  类型：`hello`、`hello.ack`、`connect.request`、`connect.incoming`、`connect.accepted`、
  `connect.rejected`、`secure.handshake`、`relay`、`push`、`ping`、`pong`、`error`。
- 尺寸上限：控制帧 64KiB、转发帧 256KiB、单条端到端明文 512KiB、推送信封 2400B。
- 设备编号 = `base64url(sha256(X25519公钥)[:16])`，hello 时中继现场重推核对。
- 握手两步（手机→主机、主机→手机）：密钥材料 = 临时×对方静态 + 静态×静态 的双 ECDH，
  ChaCha20-Poly1305 加密握手明文；配对码只出现在加密明文里，中继看不见。
- 链路就绪后走 `relay` 帧：方向分离密钥 + 严格递增计数器（中继核对单调性，防重放）。
- 一次性配对码：主机侧同时只开放一枚，5 分钟过期，错 5 次即关闭。
