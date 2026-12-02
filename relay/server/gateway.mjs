// CrewBot 加密中继：网关。手机与主机两条 socket 按设备编号配对成链路，转发不透明帧。
// 中继核对「谁可以在链路的哪个阶段发哪类帧」，但读不了内容——secure.handshake 的
// data 与 relay 帧的 ciphertext 都是端到端密文。
// 设计要点（hello 认领设备、链路阶段机、心跳与慢消费者、按地址的新设备/套接字上限、
// 按设备的小时字节上限）参照 DS-Bot link/ 的 gateway.ts（Apache-2.0）；实现自写。
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import {
  MAX_CONTROL_FRAME_BYTES,
  MAX_RELAY_FRAME_BYTES,
  PROTOCOL_VERSION,
  createFrame,
  decodeFrame,
} from '../src/protocol.mjs';
import { deviceIdFor } from '../src/keys.mjs';
import { LinkError } from './store.mjs';

const HEARTBEAT_MS = 25_000;
const HOUR_MS = 3_600_000;
const LINK_PENDING_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_SOCKETS = 256;
const DEFAULT_MAX_SOCKETS_PER_ADDRESS = 64;
const DEFAULT_MAX_NEW_DEVICES_PER_HOUR = 20;
const DEFAULT_MAX_BYTES_PER_HOUR = 64 * 1024 * 1024;
const TRACE_LIMIT = 64;

/**
 * options:
 *   store                    DeviceStore
 *   serverVersion            服务器版本号（hello.ack 里报给两端）
 *   maxSockets               全局并发套接字上限（默认 256）
 *   maxSocketsPerAddress     单地址并发套接字上限（默认 64）
 *   maxNewDevicesPerHour     单地址每小时新认领设备上限（默认 20）
 *   maxBytesPerHour          单设备每小时收发字节上限（默认 64MiB）
 *   deviceTtlMs              设备失联多久后清理（不设则不清）
 *   traceLimit               转发密文留痕条数（排障与验收用，默认 64）
 */
export class Gateway {
  constructor(options) {
    this.options = options;
    this.peers = new Map();      // deviceId → Peer
    this.links = new Map();      // connectionId → Link
    this.sockets = new Map();    // address → count
    this.registrations = new Map(); // address → { start, count }
    this.traffic = new Map();    // deviceId → { start, bytes }
    this.trace = [];             // 最近转发的端到端密文（排障/验收只见到密文）
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_RELAY_FRAME_BYTES, perMessageDeflate: false });
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
    this.heartbeat.unref();
    this.lastPrune = 0;
  }

  handleUpgrade(req, socket, head) {
    const address = addressOf(req, this.options.trustProxy);
    const open = this.sockets.get(address) ?? 0;
    if (this.wss.clients.size >= (this.options.maxSockets ?? DEFAULT_MAX_SOCKETS)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (open >= (this.options.maxSocketsPerAddress ?? DEFAULT_MAX_SOCKETS_PER_ADDRESS)) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
      return;
    }
    this.sockets.set(address, open + 1);
    // 按底层 TCP socket 计数：升级失败也会关 socket，不留幽灵名额。
    socket.once('close', () => this.release(address));
    this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws, address));
  }

  close() {
    clearInterval(this.heartbeat);
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
  }

  // —— 排障/验收：中继进程内存里端到端载荷的最近留痕（只有密文）。 ——
  recordTrace(type, from, to, data) {
    this.trace.push({ type, from, to, data, at: Date.now() });
    if (this.trace.length > (this.options.traceLimit ?? TRACE_LIMIT)) this.trace.shift();
  }

  release(address) {
    const open = (this.sockets.get(address) ?? 1) - 1;
    if (open > 0) this.sockets.set(address, open);
    else this.sockets.delete(address);
  }

  accept(ws, address) {
    let peer;
    let windowStart = Date.now();
    let frames = 0;
    const deadline = setTimeout(() => ws.terminate(), 5000);
    ws.on('error', () => {}); // 错误以 close 收场；不让单条连接的异常冒泡到进程。
    ws.on('close', () => {
      clearTimeout(deadline);
      if (peer !== undefined && this.peers.get(peer.id) === peer) this.disconnect(peer.id, 'CONNECTION_FAILED');
    });
    ws.on('message', raw => {
      if (ws.readyState !== WebSocket.OPEN) return;
      let frame;
      try {
        const text = raw.toString();
        if (Date.now() - windowStart >= 1000) {
          windowStart = Date.now();
          frames = 0;
        }
        if (++frames > 512) throw new LinkError('RATE_LIMITED', '帧速超限');
        frame = decodeFrame(text, { maxControlFrameBytes: MAX_CONTROL_FRAME_BYTES, maxRelayFrameBytes: MAX_RELAY_FRAME_BYTES });
        if (peer === undefined) {
          peer = this.hello(ws, address, frame);
          clearTimeout(deadline);
          return;
        }
        if (this.peers.get(peer.id) !== peer) throw new LinkError('AUTH_INVALID', '连接已被新连接取代');
        this.handle(peer, frame);
      } catch (error) {
        this.fail(ws, peer, frame, error);
      }
    });
  }

  fail(ws, peer, frame, error) {
    const code = error instanceof LinkError ? error.code : 'INVALID_MESSAGE';
    const connectionId = frame?.payload?.connectionId;
    // 单条链路的故障不能拖垮该主机的其他手机：链路内错误只断这条链路。
    if (peer !== undefined && typeof connectionId === 'string' && code !== 'RATE_LIMITED') {
      const link = this.links.get(connectionId);
      if (link !== undefined && (link.host === peer.id || link.client === peer.id)) this.drop(link, code);
      else this.send(peer, createFrame('error', { code, message: error.message ?? code, connectionId, retryable: false }));
      return;
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(createFrame('error', { code, message: error.message ?? code, retryable: false })));
    if (peer !== undefined) this.disconnect(peer.id, code);
    else {
      ws.close(4001, code);
      setTimeout(() => ws.terminate(), 1000).unref();
    }
  }

  hello(ws, address, frame) {
    if (frame.type !== 'hello') throw new LinkError('AUTH_REQUIRED', '第一条帧必须是 hello');
    const p = frame.payload;
    if ((p.role !== 'host' && p.role !== 'client')
      || typeof p.deviceId !== 'string' || p.deviceId.length !== 22
      || typeof p.identityKey !== 'string'
      || typeof p.accessToken !== 'string' || p.accessToken.length < 32 || p.accessToken.length > 256
      || !Array.isArray(p.protocols)) {
      throw new LinkError('AUTH_INVALID', 'hello 字段无效');
    }
    if (deviceIdFor(p.identityKey) !== p.deviceId) throw new LinkError('AUTH_INVALID', '设备编号与身份公钥不配套');
    if (!p.protocols.includes(PROTOCOL_VERSION)) throw new LinkError('UNSUPPORTED_VERSION', '协议版本不受支持');
    if (this.store().get(p.deviceId) === undefined) this.registerNew(address);
    this.store().admit(p.deviceId, p.role, p.identityKey, p.accessToken);
    this.disconnect(p.deviceId, 'CONNECTION_REPLACED');
    const peer = { ws, id: p.deviceId, role: p.role, address, lastPong: Date.now(), nonce: undefined };
    this.peers.set(peer.id, peer);
    let pending;
    if (this.mailbox !== undefined) {
      pending = this.mailbox.get(peer.id);
      this.mailbox.delete(peer.id);
    }
    this.send(peer, createFrame('hello.ack', {
      protocol: PROTOCOL_VERSION,
      serverVersion: this.options.serverVersion,
      connectionSessionId: randomUUID(),
      heartbeatIntervalMs: HEARTBEAT_MS,
      maxControlFrameBytes: MAX_CONTROL_FRAME_BYTES,
      maxRelayFrameBytes: MAX_RELAY_FRAME_BYTES,
      ...(pending ? { push: pending } : {}),
    }));
    return peer;
  }

  store() {
    return this.options.store;
  }

  handle(peer, frame) {
    const p = frame.payload;
    if (frame.type === 'ping') {
      this.send(peer, createFrame('pong', { nonce: p.nonce }));
      return;
    }
    if (frame.type === 'pong') {
      if (peer.nonce !== undefined && p.nonce === peer.nonce) {
        peer.lastPong = Date.now();
        peer.nonce = undefined;
      }
      return;
    }
    if (frame.type === 'push') {
      this.deliverPush(peer, p);
      return;
    }
    if (frame.type === 'connect.request') {
      this.connectRequest(peer, p);
      return;
    }
    const link = typeof p.connectionId === 'string' ? this.links.get(p.connectionId) : undefined;
    if (link === undefined || (peer.id !== link.host && peer.id !== link.client)) {
      throw new LinkError('CONNECTION_NOT_FOUND', '链路不存在');
    }
    const otherId = peer.id === link.host ? link.client : link.host;
    const other = this.peers.get(otherId);
    if (other === undefined) throw new LinkError('CONNECTION_FAILED', '对端不在线');
    if (frame.type === 'connect.accepted') {
      if (peer.id !== link.host || link.stage !== 'pending') throw new LinkError('INVALID_MESSAGE', '阶段不符');
      link.stage = 'accepted';
      this.send(other, frame);
      return;
    }
    if (frame.type === 'connect.rejected') {
      if (peer.id !== link.host) throw new LinkError('INVALID_MESSAGE', '只有主机可以拒链');
      this.links.delete(link.id);
      this.send(other, frame);
      return;
    }
    if (p.targetDeviceId !== otherId) throw new LinkError('CONNECTION_NOT_FOUND', '收件方与链路不符');
    if (frame.type === 'secure.handshake') {
      const { step, data } = p;
      if (typeof data !== 'string' || data.length > 24_000) throw new LinkError('INVALID_MESSAGE', '握手密文无效');
      if (step === 1 && peer.id === link.client && link.stage === 'accepted') link.stage = 'handshake';
      else if (step === 2 && peer.id === link.host && link.stage === 'handshake') link.stage = 'ready';
      else throw new LinkError('INVALID_MESSAGE', '握手阶段不符');
      this.recordTrace('secure.handshake', peer.id, otherId, data);
    } else if (frame.type === 'relay') {
      const { counter, ciphertext } = p;
      if (link.stage !== 'ready') throw new LinkError('INVALID_MESSAGE', '链路未就绪');
      if (!Number.isSafeInteger(counter) || counter <= (link.counters.get(peer.id) ?? -1)) {
        throw new LinkError('INVALID_MESSAGE', '计数器必须严格递增');
      }
      if (typeof ciphertext !== 'string' || ciphertext.length === 0) throw new LinkError('INVALID_MESSAGE', '密文无效');
      link.counters.set(peer.id, counter);
      this.recordTrace('relay', peer.id, otherId, ciphertext);
    } else {
      throw new LinkError('INVALID_MESSAGE', '该阶段不允许此帧');
    }
    this.charge(peer, frame);
    this.send(other, frame);
  }

  connectRequest(peer, p) {
    if (peer.role !== 'client') throw new LinkError('INVALID_MESSAGE', '只有手机可以发起链路');
    const host = typeof p.hostDeviceId === 'string' ? this.peers.get(p.hostDeviceId) : undefined;
    if (host === undefined || host.role !== 'host') {
      this.send(peer, createFrame('error', { code: 'HOST_OFFLINE', message: '主机不在线', retryable: true }));
      return;
    }
    for (const old of this.links.values()) if (old.client === peer.id) this.drop(old, 'CONNECTION_REPLACED');
    if (this.links.size >= (this.options.maxLinks ?? 256)) throw new LinkError('RATE_LIMITED', '链路总数超限');
    const link = { id: randomUUID(), host: host.id, client: peer.id, stage: 'pending', created: Date.now(), counters: new Map() };
    this.links.set(link.id, link);
    this.send(host, createFrame('connect.incoming', {
      connectionId: link.id,
      clientDeviceId: peer.id,
      clientIdentityKey: this.store().get(peer.id)?.identityKey,
    }));
  }

  deliverPush(peer, p) {
    if (peer.role !== 'host') throw new LinkError('INVALID_MESSAGE', '只有主机可以发推送');
    const { to, envelope } = p;
    const size = typeof envelope === 'object' && envelope !== null ? Buffer.byteLength(JSON.stringify(envelope), 'utf8') : Infinity;
    if (typeof to !== 'string' || to.length !== 22
      || typeof envelope?.v !== 'number' || envelope.v !== 1
      || typeof envelope.h !== 'string' || envelope.h.length === 0 || envelope.h.length > 128
      || typeof envelope.p !== 'string' || envelope.p.length === 0 || !/^[A-Za-z0-9_-]+$/.test(envelope.p)
      || size > 2400) {
      throw new LinkError('INVALID_MESSAGE', '推送信封无效或超过 2400B');
    }
    const target = this.peers.get(to);
    if (target !== undefined && target.ws.readyState === WebSocket.OPEN) {
      this.send(target, createFrame('push', { from: peer.id, envelope }));
      return;
    }
    // 手机不在线（含 socket 正在关闭）：信封（密文）滞留单槽信箱，等它下次 hello 投递。新信封顶掉旧的。
    this.mailbox = this.mailbox ?? new Map();
    this.mailbox.set(to, envelope);
  }

  charge(peer, frame) {
    const now = Date.now();
    let window = this.traffic.get(peer.id);
    if (window === undefined || now - window.start >= HOUR_MS) {
      window = { start: now, bytes: 0 };
      this.traffic.set(peer.id, window);
    }
    window.bytes += Buffer.byteLength(JSON.stringify(frame), 'utf8');
    if (window.bytes > (this.options.maxBytesPerHour ?? DEFAULT_MAX_BYTES_PER_HOUR)) {
      throw new LinkError('RATE_LIMITED', '该设备每小时字节配额已用尽');
    }
  }

  registerNew(address) {
    const now = Date.now();
    let window = this.registrations.get(address);
    if (window === undefined || now - window.start >= HOUR_MS) {
      window = { start: now, count: 0 };
      this.registrations.set(address, window);
    }
    if (window.count >= (this.options.maxNewDevicesPerHour ?? DEFAULT_MAX_NEW_DEVICES_PER_HOUR)) {
      throw new LinkError('RATE_LIMITED', '该地址每小时新设备配额已用尽');
    }
    window.count += 1;
  }

  prune() {
    const now = Date.now();
    for (const [address, window] of this.registrations) if (now - window.start >= HOUR_MS) this.registrations.delete(address);
    for (const [deviceId, window] of this.traffic) if (now - window.start >= HOUR_MS) this.traffic.delete(deviceId);
    if (this.options.deviceTtlMs === undefined || now - this.lastPrune < HOUR_MS) return;
    this.lastPrune = now;
    this.options.store.prune(this.options.deviceTtlMs, now);
  }

  beat() {
    this.prune();
    for (const peer of this.peers.values()) {
      if (Date.now() - peer.lastPong > 3 * HEARTBEAT_MS) {
        this.disconnect(peer.id, 'CONNECTION_FAILED');
        continue;
      }
      peer.nonce = randomUUID();
      this.send(peer, createFrame('ping', { nonce: peer.nonce }));
    }
    for (const link of this.links.values()) {
      if (link.stage !== 'ready' && Date.now() - link.created > LINK_PENDING_TIMEOUT_MS) this.drop(link, 'CONNECTION_FAILED');
    }
  }

  send(peer, frame) {
    if (peer.ws.readyState !== WebSocket.OPEN) return;
    if (peer.ws.bufferedAmount > 4 * MAX_RELAY_FRAME_BYTES) {
      this.disconnect(peer.id, 'SLOW_CONSUMER');
      return;
    }
    peer.ws.send(JSON.stringify(frame));
  }

  drop(link, code) {
    if (!this.links.delete(link.id)) return;
    for (const id of [link.host, link.client]) {
      const peer = this.peers.get(id);
      if (peer !== undefined) this.send(peer, createFrame('error', { code, message: code, connectionId: link.id, retryable: true }));
    }
  }

  disconnect(id, code) {
    const peer = this.peers.get(id);
    this.peers.delete(id);
    for (const link of [...this.links.values()]) if (link.host === id || link.client === id) this.drop(link, code);
    if (peer !== undefined) {
      peer.ws.close(code === 'CONNECTION_REPLACED' ? 4003 : 4001, code);
      setTimeout(() => peer.ws.terminate(), 1000).unref();
    }
  }
}

function addressOf(req, trustProxy) {
  const forwarded = req.headers['x-forwarded-for'];
  if (trustProxy === true && typeof forwarded === 'string') {
    const last = forwarded.split(',').at(-1)?.trim();
    if (last) return last;
  }
  return req.socket.remoteAddress ?? 'unknown';
}
