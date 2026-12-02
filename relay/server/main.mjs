// CrewBot 加密中继：独立部署入口。
//   PORT=8787 HOST=0.0.0.0 CREWBOT_RELAY_DATA=./devices.json node server/main.mjs
// 中继只说明文 ws://；对外请放在 TLS 反代之后，把 wss:// 地址发给手机。
import { createServer } from 'node:http';
import { DeviceStore } from './store.mjs';
import { Gateway } from './gateway.mjs';
import { RELAY_PATH } from '../src/protocol.mjs';

const host = process.env.HOST ?? '0.0.0.0';
const port = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 须为 0–65535');
const dataFile = process.env.CREWBOT_RELAY_DATA || undefined;
const intEnv = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(name + ' 须为正整数');
  return value;
};
const ttlDays = Number(process.env.CREWBOT_RELAY_DEVICE_TTL_DAYS ?? '');

const store = new DeviceStore(dataFile);
const gateway = new Gateway({
  store,
  serverVersion: 'crewbot-relay-0.1.0',
  maxSockets: intEnv('CREWBOT_RELAY_MAX_SOCKETS', 256),
  maxSocketsPerAddress: intEnv('CREWBOT_RELAY_MAX_SOCKETS_PER_ADDRESS', 64),
  maxNewDevicesPerHour: intEnv('CREWBOT_RELAY_MAX_NEW_DEVICES_PER_HOUR', 20),
  maxBytesPerHour: intEnv('CREWBOT_RELAY_MAX_BYTES_PER_HOUR', 64 * 1024 * 1024),
  ...(Number.isFinite(ttlDays) && ttlDays > 0 ? { deviceTtlMs: ttlDays * 86_400_000 } : {}),
});

const server = createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/healthz' || req.url === '/' + 'healthz')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ state: 'ok' }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: '中继只提供 WebSocket 升级：' + RELAY_PATH }));
});
server.on('upgrade', (req, socket, head) => {
  let path;
  try {
    path = new URL(req.url, 'http://internal').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (path !== RELAY_PATH) {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    return;
  }
  gateway.handleUpgrade(req, socket, head);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close();
    gateway.close();
    store.close();
  });
}
server.listen(port, host, () => {
  console.log(`[crewbot-relay] 监听 ${host}:${port}，路径 ${RELAY_PATH}，盘点 ${dataFile ?? '仅内存'}`);
});
