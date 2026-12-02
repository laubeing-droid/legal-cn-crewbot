// CrewBot 主应用的出站中继连接器（主机侧）。
// 主动 WSS 连中继；把白名单动词（会话/消息分页读、消息发、审批、事件流、outbox 回执）
// 经端到端加密隧道暴露给配对手机。环回监听不变：本文件只作为 HTTP 客户端访问
// 主应用自己的 /api/*，不新增任何本地监听。
//
// 导出契约（同波通知与断线收口工人在 server.mjs 按此对接）：
//   pushSealed({kind:'approval'|'question'|'message', title, body, deepLink}) → Promise<boolean>
//   未连接即刻 resolve(false)，不排队不重试；密封信封 {v,h,p} ≤2400B。
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { WebSocket } from '../relay/host-link.mjs';
import { generateIdentity, deviceIdFor, randomToken } from '../relay/src/keys.mjs';
import { createFrame, decodeFrame, encodeFrame, MAX_SECURE_MESSAGE_BYTES } from '../relay/src/protocol.mjs';
import { Handshake } from '../relay/src/secure.mjs';
import { HostPairing, pairingUri } from '../relay/src/pairing.mjs';
import { sealPush } from '../relay/src/push.mjs';

const STATE_FILE = 'relay-host.json';
const FRAME_LIMITS = { maxControlFrameBytes: 64 * 1024, maxRelayFrameBytes: 256 * 1024 };
// 白名单：隧道里只放行这些动词；其余一律 VERB_NOT_ALLOWED。
const VERB_PATHS = {
  'rooms.list': { method: 'GET', path: () => '/api/state' },
  'rooms.messages': { method: 'GET', path: p => '/api/rooms/' + encodeURIComponent(String(p.roomId ?? '')) },
  'messages.send': { method: 'POST', path: p => '/api/rooms/' + encodeURIComponent(String(p.roomId ?? '')) + '/messages' },
  'approval.post': { method: 'POST', path: p => '/api/work/' + encodeURIComponent(String(p.taskId ?? '')) + (p.action === 'revoke' ? '/approval/revoke' : '/approval') },
  'outbox.reconcile': { method: 'POST', path: p => '/api/outbox/' + encodeURIComponent(String(p.messageId ?? '')) },
};

export async function openRelayClient({
  dataDir, relayUrl, relayPath = '/v1/relay', url, token, hostName = 'CrewBot 主机',
  reconnectDelayMs = 1000, maxReconnectDelayMs = 8000, log = () => {},
}) {
  if (typeof dataDir !== 'string' || !dataDir) throw new Error('需要数据目录');
  if (!/^wss?:\/\//.test(relayUrl)) throw new Error('中继地址须为 ws(s)://');
  if (typeof url !== 'string' || !url) throw new Error('需要主应用环回地址');
  if (typeof token !== 'string' || !token) throw new Error('需要主应用控制口令');

  const statePath = join(dataDir, STATE_FILE);
  const state = await loadState(statePath);
  const pairing = new HostPairing({ devices: state.devices });
  let pushSeq = 0;
  let ws = null;
  let wsState = 'closed';           // closed | connecting | open
  let generation = 0;               // 每次物理连接一代；旧代的消息处理器全部作废
  const links = new Map();          // connectionId → 链路状态
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  let desiredClose = false;

  const persist = async () => {
    const payload = JSON.stringify({
      ...state,
      devices: pairing.list(),
    }, null, 2) + '\n';
    await atomicWrite0600(statePath, payload);
  };

  function connect() {
    if (desiredClose) return;
    generation += 1;
    const gen = generation;
    wsState = 'connecting';
    const socket = new WebSocket(relayUrl + relayPath);
    ws = socket;
    socket.on('open', () => {
      if (gen !== generation || desiredClose) return;
      wsState = 'open';
      send(socket, createFrame('hello', {
        role: 'host', deviceId: state.deviceId, identityKey: state.publicKey,
        accessToken: state.accessToken, protocols: [1],
      }));
    });
    socket.on('message', raw => {
      if (gen !== generation) return;
      let frame;
      try {
        frame = decodeFrame(raw.toString(), FRAME_LIMITS);
      } catch (error) {
        log('帧解码失败：' + error.message);
        return;
      }
      try {
        handleFrame(gen, socket, frame);
      } catch (error) {
        log('帧处理失败：' + error.message);
      }
    });
    socket.on('error', () => {}); // 统一由 close 收场
    socket.on('close', () => {
      if (gen !== generation) return;
      wsState = 'closed';
      ws = null;
      teardownLinks();
      if (!desiredClose) {
        const delay = Math.min(maxReconnectDelayMs, reconnectDelayMs * 2 ** reconnectAttempts);
        reconnectAttempts += 1;
        reconnectTimer = setTimeout(connect, delay);
        reconnectTimer.unref?.();
      }
    });
  }

  function teardownLinks() {
    for (const link of links.values()) {
      link.abort?.abort();
      link.session = undefined;
      link.handshake = undefined;
    }
    links.clear();
  }

  function handleFrame(gen, socket, frame) {
    if (frame.type === 'ping') {
      send(socket, createFrame('pong', { nonce: frame.payload.nonce }));
      return;
    }
    if (frame.type === 'error') {
      const { code, message, connectionId } = frame.payload;
      if (typeof connectionId === 'string' && links.has(connectionId)) {
        links.delete(connectionId);
        log('链路被断开：' + code + ' ' + (message ?? ''));
        return;
      }
      log('中继报错：' + code + ' ' + (message ?? ''));
      return;
    }
    if (frame.type === 'connect.incoming') {
      void acceptIncoming(socket, frame.payload);
      return;
    }
    if (frame.type === 'secure.handshake' || frame.type === 'relay') {
      void feedLink(socket, frame);
      return;
    }
    if (frame.type === 'hello.ack') {
      reconnectAttempts = 0;
      return;
    }
  }

  // 手机请求接入：核对编号↔公钥，接受链路，等加密握手。
  async function acceptIncoming(socket, payload) {
    const { connectionId, clientDeviceId, clientIdentityKey } = payload;
    if (typeof connectionId !== 'string' || typeof clientDeviceId !== 'string' || typeof clientIdentityKey !== 'string') return;
    if (deviceIdFor(clientIdentityKey) !== clientDeviceId) {
      send(socket, createFrame('connect.rejected', { connectionId, message: '设备编号与公钥不配套' }));
      return;
    }
    const handshake = new Handshake({
      role: 'host',
      connectionId,
      hostDeviceId: state.deviceId,
      clientDeviceId,
      localPriv: state.privateKey,
      peerPub: clientIdentityKey,
    });
    links.set(connectionId, { connectionId, handshake, clientDeviceId, clientIdentityKey, abort: new AbortController() });
    send(socket, createFrame('connect.accepted', { connectionId }));
  }

  async function feedLink(socket, frame) {
    const { connectionId, targetDeviceId, step, data, counter, ciphertext } = frame.payload;
    const link = typeof connectionId === 'string' ? links.get(connectionId) : undefined;
    if (!link || targetDeviceId !== state.deviceId) return;
    try {
      if (frame.type === 'secure.handshake' && step === 1) {
        const helloBytes = link.handshake.read1(fromB64Url(data));
        const hello = JSON.parse(new TextDecoder().decode(helloBytes));
        const device = pairing.authorize(link.clientDeviceId, link.clientIdentityKey, hello);
        await persist();
        const { data: step2, session } = link.handshake.write2(new TextEncoder().encode(JSON.stringify({ hostName })));
        link.session = session;
        send(socket, createFrame('secure.handshake', { connectionId, targetDeviceId: link.clientDeviceId, step: 2, data: toB64Url(step2) }));
        log('链路就绪：' + device.deviceId);
        return;
      }
      if (frame.type === 'relay' && link.session) {
        const plaintext = link.session.decrypt(fromB64Url(ciphertext), counter);
        if (plaintext.byteLength > MAX_SECURE_MESSAGE_BYTES) throw new Error('隧道明文超限');
        const message = JSON.parse(new TextDecoder().decode(plaintext));
        await serveMessage(socket, link, message);
      }
    } catch (error) {
      links.delete(connectionId);
      link.abort?.abort();
      send(socket, createFrame('connect.rejected', { connectionId, message: '安全握手或会话失败：' + error.message }));
    }
  }

  function sendRelay(socket, link, object) {
    if (!link.session) return;
    const bytes = new TextEncoder().encode(JSON.stringify(object));
    const { counter, ciphertext } = link.session.encrypt(bytes);
    send(socket, createFrame('relay', { connectionId: link.connectionId, targetDeviceId: link.clientDeviceId, counter, ciphertext: toB64Url(ciphertext) }));
  }

  // 白名单分派；事件订阅是隧道内长活，不是一次 HTTP。
  async function serveMessage(socket, link, message) {
    if (message.type === 'rpc.request') {
      const { id, method, params } = message.payload ?? {};
      let reply;
      if (typeof method !== 'string') {
        reply = { error: { code: 'INVALID_MESSAGE', message: '动词缺失' } };
      } else if (method === 'events.stream') {
        try {
          reply = { result: await startEventStream(link, params) };
        } catch (error) {
          reply = { error: { code: error.code ?? 'VERB_FAILED', message: error.message } };
        }
      } else {
        try {
          reply = { result: await callLoopback(method, params ?? {}) };
        } catch (error) {
          reply = { error: { code: error.code ?? 'VERB_FAILED', message: error.message } };
        }
      }
      sendRelay(socket, link, { type: 'rpc.response', requestId: id, ...reply });
      return;
    }
    if (message.type === 'events.unsubscribe') {
      link.abort?.abort();
      return;
    }
    sendRelay(socket, link, { type: 'rpc.response', requestId: message.payload?.id, error: { code: 'INVALID_MESSAGE', message: '未知消息类型：' + message.type } });
  }

  async function callLoopback(method, params) {
    const verb = VERB_PATHS[method];
    if (verb === undefined) {
      const denied = new Error('动词不在白名单：' + method);
      denied.code = 'VERB_NOT_ALLOWED';
      throw denied;
    }
    const target = new URL(verb.path(params), url);
    const response = await fetch(target, {
      method: verb.method,
      headers: {
        authorization: 'Bearer ' + token,
        ...(verb.method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      body: verb.method === 'POST' ? JSON.stringify(postBody(method, params)) : undefined,
      signal: AbortSignal.timeout(10_000),
      redirect: 'manual',
    });
    const raw = await response.text();
    let body;
    try { body = JSON.parse(raw); } catch { body = { raw }; }
    if (!response.ok) {
      const failed = new Error(body?.error ?? ('环回调用失败：HTTP ' + response.status));
      failed.code = 'LOOPBACK_' + response.status;
      throw failed;
    }
    if (method === 'rooms.list') return slicePage(body.rooms, params, redactRoom);
    if (method === 'rooms.messages') return slicePage(body.messages, params);
    return body;
  }

  // 分页：第 1 页最新，页内按时间正序；隧道载荷有硬上限，pageSize 不得放大。
  function slicePage(items, params, map = x => x) {
    const list = Array.isArray(items) ? items : [];
    const pageSize = clampInt(params?.pageSize, 1, 50, 20);
    const page = clampInt(params?.page, 1, 10_000, 1);
    const total = list.length;
    const start = Math.max(0, total - page * pageSize);
    return { total, page, pageSize, items: list.slice(start, start + pageSize).map(map) };
  }

  // 会话对象里含 tasks/messages 大块；只保留手机列表页需要的字段。
  function redactRoom(room) {
    return {
      id: room.id, kind: room.kind, name: room.name, members: room.members,
      updatedAt: room.updatedAt,
      botIds: room.members?.filter(m => m !== 'user'),
    };
  }

  function postBody(method, params) {
    if (method === 'messages.send') return { text: params.text, ...(params.botId ? { botId: params.botId } : {}), ...(params.requestId ? { requestId: params.requestId } : {}) };
    if (method === 'approval.post') {
      if (params.action === 'revoke') return { approvalId: params.approvalId };
      return { approvalId: params.approvalId, argHash: params.argHash, allow: params.allow === true, ...(params.reason ? { reason: params.reason } : {}) };
    }
    if (method === 'outbox.reconcile') {
      if (params.read === true) return { read: true };
      if (params.acked === true) return { acked: true };
      const bad = new Error('回执须明确 {acked:true} 或 {read:true}');
      bad.code = 'INVALID_PARAMS';
      throw bad;
    }
    return params;
  }

  // 事件流：接主应用 SSE（/api/events?since=N），逐条加密转发给订阅的手机。
  async function startEventStream(link, params) {
    link.abort?.abort();
    const abort = new AbortController();
    link.abort = abort;
    const since = clampInt(params?.since, 0, Number.MAX_SAFE_INTEGER, 0);
    void pumpEvents(link, abort, since);
    return { subscribed: true, since };
  }

  async function pumpEvents(link, abort, since) {
    const gen = generation;
    try {
      const response = await fetch(new URL('/api/events?since=' + since, url), {
        headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
        signal: abort.signal,
      });
      if (!response.ok || !response.body) throw new Error('事件流不可用：HTTP ' + response.status);
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        if (gen !== generation || abort.signal.aborted) return;
        buffer += decoder.decode(chunk, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const event = parseSseBlock(block);
          if (event) forwardEvent(link, event);
        }
      }
    } catch (error) {
      if (abort.signal.aborted) return;
      log('事件流中断：' + error.message);
    }
  }

  function forwardEvent(link, event) {
    const socket = ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    sendRelay(socket, link, { type: 'event', event });
  }

  // 契约：pushSealed——未连接即刻 false；有配对手机且密封成功才 true。
  async function pushSealed({ kind, title, body, deepLink }) {
    const phones = pairing.list().sort((a, b) => (b.pairedAt ?? 0) - (a.pairedAt ?? 0));
    if (phones.length === 0) return false;
    if (ws === null || wsState !== 'open' || ws.readyState !== WebSocket.OPEN) return false;
    const envelope = sealPush({
      hostPrivateKey: state.privateKey,
      hostPublicKey: state.publicKey,
      recipientPublicKey: phones[0].identityKey,
      notice: { seq: ++pushSeq, kind, title: title ?? '', body: body ?? '', deepLink: deepLink ?? '', time: Date.now() },
    });
    send(ws, createFrame('push', { to: phones[0].deviceId, envelope }));
    return true;
  }

  function createPairing() {
    const { code, expiresAt } = pairing.openPairing();
    const offer = { server: relayUrl + relayPath, hostDeviceId: state.deviceId, hostKey: state.publicKey, code, name: hostName };
    return { code, expiresAt, uri: pairingUri(offer) };
  }

  async function revokeDevice(deviceId) {
    const removed = pairing.revoke(deviceId);
    if (removed) await persist();
    return removed;
  }

  const client = {
    hostDeviceId: state.deviceId,
    status: () => ({
      connected: wsState === 'open',
      relayUrl,
      hostDeviceId: state.deviceId,
      links: [...links.keys()],
      paired: pairing.list().map(d => ({ deviceId: d.deviceId, name: d.name, pairedAt: d.pairedAt })),
    }),
    createPairing,
    revokeDevice,
    pushSealed,
    close: () => {
      desiredClose = true;
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      teardownLinks();
      if (ws !== null) {
        try { ws.close(1000, 'HOST_SHUTDOWN'); } catch {}
        ws = null;
      }
      wsState = 'closed';
    },
  };
  // 首次生成身份即刻落盘：中继在 hello 时就按令牌认领，晚了会被下次重启换号顶掉。
  await persist();
  connect();
  return client;
}

// —— 连接器内部小件 ——

function send(socket, frame) {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(encodeFrame(frame, FRAME_LIMITS));
}

async function loadState(statePath) {
  let raw;
  try {
    raw = await readFile(statePath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (raw !== undefined) {
    const state = JSON.parse(raw);
    if (typeof state.deviceId !== 'string' || typeof state.privateKey !== 'string'
      || typeof state.publicKey !== 'string' || typeof state.accessToken !== 'string'
      || deviceIdFor(state.publicKey) !== state.deviceId) {
      throw new Error('中继主机状态文件无效：' + statePath);
    }
    return state;
  }
  const identity = generateIdentity();
  const state = {
    deviceId: deviceIdFor(identity.publicKey),
    privateKey: identity.privateKey,
    publicKey: identity.publicKey,
    accessToken: randomToken(32),
    devices: [],
  };
  return state;
}

async function atomicWrite0600(path, text) {
  const tmp = path + '.tmp-' + Date.now();
  const file = await open(tmp, 'wx', 0o600);
  try {
    await file.writeFile(text, 'utf8');
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(tmp, path);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

function parseSseBlock(block) {
  let seq;
  let topic;
  let data = '';
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('id:')) seq = Number(line.slice(3));
    else if (line.startsWith('event:')) topic = line.slice(6);
    else if (line.startsWith('data:')) data += line.slice(5);
  }
  if (!Number.isSafeInteger(seq) || typeof topic !== 'string') return null;
  let payload;
  try { payload = JSON.parse(data); } catch { payload = {}; }
  return { seq, topic, payload };
}

function clampInt(value, min, max, fallback) {
  if (!Number.isSafeInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function toB64Url(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

function fromB64Url(text) {
  return Uint8Array.from(Buffer.from(String(text), 'base64url'));
}
