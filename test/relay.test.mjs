// W4 加密中继验收：配对→双向加密帧→中继只见密文→限值→断线重连→失效设备清理；
// 主机连接器白名单动词逐个走通、非白名单动词拒绝；pushSealed 契约与 2400B 信封。
// 手机侧由本文件用 relay/src 原语直接模拟——同时证明这些原语足以支撑手机端实现。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer as createHttpServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../src/server.mjs';
import { openRelayClient } from '../src/relay-client.mjs';
import { Gateway } from '../relay/server/gateway.mjs';
import { DeviceStore } from '../relay/server/store.mjs';
import { RELAY_PATH, createFrame, decodeFrame, encodeFrame, PROTOCOL_VERSION } from '../relay/src/protocol.mjs';
import { generateIdentity, deviceIdFor, randomToken } from '../relay/src/keys.mjs';
import { Handshake } from '../relay/src/secure.mjs';
import { parsePairingUri } from '../relay/src/pairing.mjs';
import { sealPush, openPushEnvelope, MAX_ENVELOPE_BYTES } from '../relay/src/push.mjs';
import { WebSocket } from '../relay/host-link.mjs';

const OWNER_TOKEN = 'synthetic-relay-owner-token-0123456789';
const b64 = bytes => Buffer.from(bytes).toString('base64url');
const unb64 = text => Uint8Array.from(Buffer.from(text, 'base64url'));
const sha256b64url = value => createHash('sha256').update(value, 'utf8').digest('base64url');

async function waitFor(fn, label, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('等待超时：' + label);
    await sleep(25);
  }
}

// —— 夹具 ——

async function relayFixture(t, gatewayOptions = {}, storeFile) {
  const store = new DeviceStore(storeFile);
  const gateway = new Gateway({ store, serverVersion: 'relay-test', ...gatewayOptions });
  const http = createHttpServer((req, res) => { res.writeHead(404).end(); });
  http.on('upgrade', (req, socket, head) => gateway.handleUpgrade(req, socket, head));
  await new Promise(ok => http.listen(0, '127.0.0.1', ok));
  const url = 'ws://127.0.0.1:' + http.address().port;
  t.after(() => { gateway.close(); http.close(); });
  return { store, gateway, url };
}

// 与 test/http.test.mjs、crew-work.test.mjs 同款的真服务夹具：审批走假 Responses 供应商。
async function appFixture(t, { approval = false } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'crewbot-relay-app-'));
  const received = [];
  let provider;
  const bots = [];
  if (approval) {
    provider = createHttpServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const callBody = JSON.parse(Buffer.concat(chunks));
      received.push(callBody);
      const output = callBody.previous_response_id
        ? [{ type: 'message', content: [{ type: 'output_text', text: '工具已执行完毕，交付见 report.txt。' }] }]
        : [{ type: 'function_call', call_id: 'call_write', name: 'create_file', arguments: JSON.stringify({ path: 'report.txt', content: '合成工作结果。' }) }];
      const response = { status: 'completed', id: 'resp_' + received.length, output, usage: { input_tokens: 1, output_tokens: 1 } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        .end('event: response.completed\ndata: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n');
    });
    await new Promise(ok => provider.listen(0, '127.0.0.1', ok));
    bots.push({
      id: 'chief', primary: true, name: 'Atlas', role: '规划者', backend: 'api', protocol: 'responses',
      model: 'mock', tools: ['create_file'], baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1', store: true, stream: true,
    });
  } else {
    bots.push({ id: 'chief', primary: true, name: '胖蹲', role: '总调度', backend: 'api', model: 'synthetic-chief', baseUrl: 'http://127.0.0.1:1/v1' });
  }
  const run = async ({ bot, text }) => '合成回执：' + bot.id + ' 收到 ' + text;
  const app = await startServer({ dataDir, token: OWNER_TOKEN, bots, host: '127.0.0.1', port: 0, run });
  t.after(async () => {
    await app.close();
    if (provider) await new Promise(ok => provider.close(ok));
    await rm(dataDir, { recursive: true, force: true });
  });
  const call = async (path, body) => {
    const response = await fetch(app.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + OWNER_TOKEN, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    const text = await response.text();
    return { status: response.status, body: response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text };
  };
  return { app, call, received, dataDir };
}

// 限值测试用的环回存根：动词要能走通，但不必起真主应用。
async function stubLoopback(t) {
  const http = createHttpServer((req, res) => {
    const path = new URL(req.url, 'http://stub').pathname;
    const json = value => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (path === '/api/state') return json({ rooms: [{ id: 'room-stub', kind: 'dm', name: '', members: ['chief'], updatedAt: 0 }] });
    if (/^\/api\/rooms\/[^/]+\/messages$/.test(path)) return json({ id: 'stub-task', state: 'queued' });
    if (/^\/api\/rooms\//.test(path)) return json({ id: 'room-stub', kind: 'dm', messages: [{ id: 'm1', text: '存根消息', author: 'user', time: 0 }] });
    if (/^\/api\/events/.test(path)) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(': seq 0\n\n');
      return;
    }
    return json({});
  });
  await new Promise(ok => http.listen(0, '127.0.0.1', ok));
  t.after(() => http.close());
  return 'http://127.0.0.1:' + http.address().port;
}

async function stackFixture(t, options = {}) {
  const app = await appFixture(t, options);
  const relay = await relayFixture(t, options.gateway);
  const hostData = await mkdtemp(join(tmpdir(), 'crewbot-relay-host-'));
  t.after(() => rm(hostData, { recursive: true, force: true }));
  const host = await openRelayClient({ dataDir: hostData, relayUrl: relay.url, url: app.app.url, token: OWNER_TOKEN, hostName: '测试主机' });
  t.after(() => host.close());
  await waitFor(() => host.status().connected, '主机连上中继');
  return { ...app, relay, host, hostData };
}

// 手机侧模拟：hello→connect.request→加密握手→rpc/push/event 全程走 relay/src 原语。
async function phoneConnect({ relayUrl, identity, accessToken, hostDeviceId, hostKey, pairingCode, name = '测试手机' }) {
  const phoneId = deviceIdFor(identity.publicKey);
  const ws = new WebSocket(relayUrl + RELAY_PATH);
  await new Promise((ok, fail) => {
    ws.once('open', ok);
    ws.once('error', fail);
  });
  const state = {
    connectionId: null, session: null, handshake: null,
    helloAck: null, events: [], pushEnvelopes: [], errors: [],
    rpcPending: new Map(), closeInfo: null,
  };
  let rpcSeq = 0;
  const readyPromise = new Promise((resolve, reject) => {
    state.resolveReady = () => resolve();
    state.rejectReady = reason => reject(reason);
  });
  const closePromise = new Promise(resolve => ws.on('close', (code, reason) => {
    state.closeInfo = { code, reason: String(reason ?? '') };
    resolve(state.closeInfo);
  }));
  const sendFrame = frame => { if (ws.readyState === WebSocket.OPEN) ws.send(encodeFrame(frame)); };
  const sendEncrypted = object => {
    const { counter, ciphertext } = state.session.encrypt(new TextEncoder().encode(JSON.stringify(object)));
    sendFrame(createFrame('relay', { connectionId: state.connectionId, targetDeviceId: hostDeviceId, counter, ciphertext: b64(ciphertext) }));
  };

  ws.on('message', raw => {
    let frame;
    try {
      frame = decodeFrame(raw.toString());
    } catch {
      return;
    }
    if (frame.type === 'hello.ack') {
      state.helloAck = frame.payload;
      sendFrame(createFrame('connect.request', { hostDeviceId }));
      return;
    }
    if (frame.type === 'connect.accepted') {
      state.connectionId = frame.payload.connectionId;
      const handshake = new Handshake({
        role: 'client', connectionId: state.connectionId, hostDeviceId, clientDeviceId: phoneId,
        localPriv: identity.privateKey, peerPub: hostKey,
      });
      state.handshake = handshake;
      const hello = new TextEncoder().encode(JSON.stringify({ name, ...(pairingCode ? { pairingCode } : {}) }));
      sendFrame(createFrame('secure.handshake', { connectionId: state.connectionId, targetDeviceId: hostDeviceId, step: 1, data: b64(handshake.write1(hello)) }));
      return;
    }
    if (frame.type === 'connect.rejected') {
      state.rejectReady(new Error('链路被拒：' + (frame.payload.message ?? frame.payload.code)));
      return;
    }
    if (frame.type === 'secure.handshake' && frame.payload.step === 2 && state.handshake) {
      const { session } = state.handshake.read2(unb64(frame.payload.data));
      state.session = session;
      state.resolveReady();
      return;
    }
    if (frame.type === 'relay' && state.session) {
      let message;
      try {
        message = JSON.parse(new TextDecoder().decode(state.session.decrypt(unb64(frame.payload.ciphertext), frame.payload.counter)));
      } catch {
        return;
      }
      if (message.type === 'event') state.events.push(message.event);
      if (message.type === 'rpc.response') {
        const pending = state.rpcPending.get(message.requestId);
        if (pending) {
          state.rpcPending.delete(message.requestId);
          pending(message);
        }
      }
      return;
    }
    if (frame.type === 'push') state.pushEnvelopes.push(frame.payload.envelope);
    if (frame.type === 'error') state.errors.push(frame.payload);
  });

  sendFrame(createFrame('hello', { role: 'client', deviceId: phoneId, identityKey: identity.publicKey, accessToken, protocols: [1] }));
  const outcome = await Promise.race([
    readyPromise.then(() => null),
    closePromise.then(c => new Error('链路在就绪前关闭：' + c.code + ' ' + c.reason)),
    sleep(6000).then(() => new Error('手机链路就绪超时')),
  ]);
  if (outcome !== null) {
    try { ws.close(); } catch {}
    throw outcome;
  }
  return {
    ws, phoneId, helloAck: state.helloAck, errors: state.errors, pushEnvelopes: state.pushEnvelopes, closed: closePromise,
    get closeInfo() { return state.closeInfo; },
    async rpc(method, params = {}) {
      const id = 'rpc-' + (++rpcSeq);
      return new Promise((resolve, reject) => {
        state.rpcPending.set(id, reply => reply.error ? reject(Object.assign(new Error(reply.error.message), { code: reply.error.code })) : resolve(reply.result));
        setTimeout(() => {
          if (state.rpcPending.delete(id)) reject(new Error('rpc 超时：' + method));
        }, 6000).unref?.();
        sendEncrypted({ type: 'rpc.request', payload: { id, method, params } });
      });
    },
    async waitForEvent(topic, before = 0, timeoutMs = 6000) {
      return waitFor(() => {
        const found = state.events.filter(e => e.topic === topic);
        return found.length > before ? found.at(-1) : null;
      }, '事件 ' + topic, timeoutMs);
    },
    async waitForPush(timeoutMs = 6000) {
      return waitFor(() => state.pushEnvelopes.at(-1) ?? null, '密封推送', timeoutMs);
    },
    close() {
      try { ws.close(1000, 'PHONE_BYE'); } catch {}
    },
  };
}

// —— 协议件单元 ——

test('中继协议件：设备编号推导、帧编解码与尺寸上限', () => {
  const a = generateIdentity();
  const b = generateIdentity();
  assert.equal(deviceIdFor(a.publicKey), deviceIdFor(a.publicKey), '同公钥同编号');
  assert.notEqual(deviceIdFor(a.publicKey), deviceIdFor(b.publicKey), '不同公钥不同编号');
  assert.equal(deviceIdFor(a.publicKey).length, 22, '编号为 base64url(16B)=22 字符');
  assert.throws(() => deviceIdFor('not-a-key'), /base64url|32 字节/);

  const frame = createFrame('hello', { role: 'host', deviceId: deviceIdFor(a.publicKey), identityKey: a.publicKey, accessToken: randomToken(32), protocols: [1] });
  const decoded = decodeFrame(encodeFrame(frame));
  assert.equal(decoded.type, 'hello');
  assert.equal(decoded.v, PROTOCOL_VERSION);
  assert.throws(() => encodeFrame({ ...frame, type: 'nope' }), /未知帧类型/);
  assert.throws(() => decodeFrame('{"v":2,"id":"x","type":"ping","timestamp":1,"payload":{}}'), /协议版本/);
  assert.throws(() => decodeFrame('{"v":1,"id":"x","type":"ping","timestamp":1}'), /缺少字段/);
  const big = createFrame('hello', { blob: 'x'.repeat(70 * 1024) });
  assert.throws(() => encodeFrame(big), /超出尺寸上限/, '控制帧不得超 64KiB');

  const host = generateIdentity();
  const phone = generateIdentity();
  const hsH = new Handshake({ role: 'host', connectionId: 'c1', hostDeviceId: deviceIdFor(host.publicKey), clientDeviceId: deviceIdFor(phone.publicKey), localPriv: host.privateKey, peerPub: phone.publicKey });
  const hsP = new Handshake({ role: 'client', connectionId: 'c1', hostDeviceId: deviceIdFor(host.publicKey), clientDeviceId: deviceIdFor(phone.publicKey), localPriv: phone.privateKey, peerPub: host.publicKey });
  assert.throws(() => hsH.write1(new TextEncoder().encode('x')), /握手顺序/, '主机不能先发 step1');
  const step1 = hsP.write1(new TextEncoder().encode('你好'));
  assert.deepEqual(Array.from(hsH.read1(step1)), Array.from(new TextEncoder().encode('你好')));
  const step2 = hsH.write2(new TextEncoder().encode('收到'));
  const { session: hostSession } = step2;
  const { session: phoneSession } = hsP.read2(step2.data);
  const sent = phoneSession.encrypt(new TextEncoder().encode('密文载荷'));
  assert.deepEqual(Array.from(hostSession.decrypt(sent.ciphertext, sent.counter)), Array.from(new TextEncoder().encode('密文载荷')));
  assert.throws(() => hostSession.decrypt(sent.ciphertext, sent.counter + 5), /计数器不连续/, '跳号拒绝');
  const other = new Handshake({ role: 'host', connectionId: '别的链路', hostDeviceId: deviceIdFor(host.publicKey), clientDeviceId: deviceIdFor(phone.publicKey), localPriv: host.privateKey, peerPub: phone.publicKey });
  assert.throws(() => other.read1(step1), /invalid tag|标签|tag/i, '跨链路重放被 prologue 绑定拒绝');
});

test('推送密封件：{v,h,p} 信封 ≤2400B、可拆封、篡改与超长拒绝', () => {
  const host = generateIdentity();
  const phone = generateIdentity();
  const notice = { seq: 3, kind: 'approval', title: '待审批', body: '工单 T-1 请求执行写文件', deepLink: 'crewbot://work/t1', time: 1700000000000 };
  const envelope = sealPush({ hostPrivateKey: host.privateKey, hostPublicKey: host.publicKey, recipientPublicKey: phone.publicKey, notice });
  assert.deepEqual(Object.keys(envelope).sort(), ['h', 'p', 'v']);
  const size = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
  assert.ok(size <= MAX_ENVELOPE_BYTES, '信封 ' + size + 'B ≤ 2400B');
  const opened = openPushEnvelope({ recipientPrivateKey: phone.privateKey, recipientPublicKey: phone.publicKey, hostPublicKey: host.publicKey }, envelope);
  assert.equal(opened.kind, 'approval');
  assert.equal(opened.title, '待审批');
  assert.equal(opened.deepLink, 'crewbot://work/t1');
  assert.throws(() => openPushEnvelope({ recipientPrivateKey: phone.privateKey, recipientPublicKey: phone.publicKey, hostPublicKey: host.publicKey }, { ...envelope, p: envelope.p.slice(0, -3) + 'AAA' }), /无效|invalid/i, '密文篡改必拒');
  assert.throws(() => sealPush({ hostPrivateKey: host.privateKey, hostPublicKey: host.publicKey, recipientPublicKey: phone.publicKey, notice: { kind: 'bogus', title: '', body: '', deepLink: '' } }), /通知类别无效/);
  assert.throws(() => sealPush({ hostPrivateKey: host.privateKey, hostPublicKey: host.publicKey, recipientPublicKey: phone.publicKey, notice: { kind: 'message', title: '', body: '超'.repeat(900), deepLink: '' } }), /通知字段无效/, '正文超字段上限必拒');
});

// —— 设备盘点 ——

test('DeviceStore：devices.json 落盘格式、令牌哈希与失效清理', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'crewbot-relay-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'devices.json');
  const store = new DeviceStore(file);
  const host = generateIdentity();
  const phone = generateIdentity();
  const hostToken = randomToken(32);
  const phoneToken = randomToken(32);
  store.admit(deviceIdFor(host.publicKey), 'host', host.publicKey, hostToken);
  store.admit(deviceIdFor(phone.publicKey), 'client', phone.publicKey, phoneToken);
  assert.throws(() => store.admit(deviceIdFor(phone.publicKey), 'client', phone.publicKey, randomToken(32)), e => e.code === 'AUTH_INVALID', '换令牌认领被拒');
  store.flush();
  const saved = JSON.parse(await readFile(file, 'utf8'));
  const record = saved[deviceIdFor(phone.publicKey)];
  assert.equal(record.role, 'client');
  assert.equal(record.identityKey, phone.publicKey);
  assert.equal(record.tokenHash, sha256b64url(phoneToken), 'tokenHash=sha256(令牌)');
  assert.equal(typeof record.firstSeen, 'number');
  assert.equal(typeof record.lastSeen, 'number');
  assert.ok(!JSON.stringify(saved).includes(phoneToken), '盘点里没有令牌明文');
  assert.equal(await new DeviceStore(file).get(deviceIdFor(host.publicKey)).tokenHash, sha256b64url(hostToken), '重启读回');

  const pruned = store.prune(1000, Date.now() + 60_000);
  assert.equal(pruned, 2, '失联超 TTL 的设备全部清理');
  store.flush();
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8'))), [], '清理后落盘为空');
});

// —— 配对、双向加密帧、白名单动词、中继只见密文、密封推送 ——

test('中继链路：配对→白名单动词逐个走通→密封推送→中继只见密文', async t => {
  const stack = await stackFixture(t, { approval: true });
  const { relay, host, call } = stack;
  const phoneIdentity = generateIdentity();

  // 配对：一次性码 → 手机持码进加密握手 → 中继全程看不到码。
  const offer = host.createPairing();
  assert.ok(offer.code.length >= 16);
  const parsed = parsePairingUri(offer.uri);
  assert.equal(parsed.code, offer.code);
  assert.equal(parsed.hostDeviceId, host.hostDeviceId);
  assert.equal(parsed.hostKey, JSON.parse(await readFile(join(stack.hostData, 'relay-host.json'), 'utf8')).publicKey, '配对码携带主机公钥');
  const phone = await phoneConnect({
    relayUrl: relay.url, identity: phoneIdentity, accessToken: randomToken(32),
    hostDeviceId: parsed.hostDeviceId, hostKey: parsed.hostKey, pairingCode: offer.code, name: '口袋机',
  });
  assert.equal(host.status().paired.length, 1, '主机侧已登记配对手机');
  assert.equal(host.status().paired[0].name, '口袋机');
  t.after(() => phone.close());

  // rooms.list：分页读。
  const rooms = await phone.rpc('rooms.list', { page: 1, pageSize: 10 });
  assert.ok(rooms.total >= 1);
  assert.ok(rooms.items.every(r => r.id && r.kind), '列表页是裁剪过的会话对象');
  const dmRoom = rooms.items.find(r => r.kind === 'dm');
  assert.ok(dmRoom, '有私聊会话');

  // rooms.messages：分页读（先空）。
  const empty = await phone.rpc('rooms.messages', { roomId: dmRoom.id, page: 1 });
  assert.deepEqual(empty.items, []);

  // messages.send：发消息。
  const secretText = '手机隧道密语-' + randomUUID().slice(0, 8);
  const sent = await phone.rpc('messages.send', { roomId: dmRoom.id, text: secretText, botId: 'chief', requestId: randomUUID() });
  assert.ok(sent.id, '返回工单视图');
  const page = await phone.rpc('rooms.messages', { roomId: dmRoom.id, page: 1 });
  assert.ok(page.items.some(m => m.text === secretText), '消息已回读');
  assert.ok(typeof sent.outboxId === 'string', '发送账已建行');

  // outbox.reconcile：回执。
  const acked = await phone.rpc('outbox.reconcile', { messageId: sent.outboxId, acked: true });
  assert.equal(acked.state, 'acked');
  const readBack = await phone.rpc('outbox.reconcile', { messageId: sent.outboxId, read: true });
  assert.equal(readBack.state, 'read', 'read 蕴含 acked，不降级');
  await assert.rejects(() => phone.rpc('outbox.reconcile', { messageId: sent.outboxId }), /acked|read/, '空回执拒绝');

  // 审批：真服务产生待批工单，手机经隧道批准。
  const ticket = await call('/api/work', { botId: 'chief', goal: '写合成报告', requestId: randomUUID() });
  assert.equal(ticket.status, 202);
  const pending = await waitFor(async () => {
    const view = await call('/api/work/' + ticket.body.id);
    return view.body.state === 'awaiting_approval' ? view.body.approval : null;
  }, '工单进入待批');
  const approved = await phone.rpc('approval.post', { taskId: ticket.body.id, approvalId: pending.approvalId, argHash: pending.argHash, allow: true });
  assert.ok(approved, '审批调用返回工单视图');
  await waitFor(async () => (await call('/api/work/' + ticket.body.id)).body.state === 'completed', '批准后任务完成');
  // 错 argHash 经隧道如实带回环错误。
  const ticket2 = await call('/api/work', { botId: 'chief', goal: '第二张合成工单', requestId: randomUUID() });
  const pending2 = await waitFor(async () => {
    const view = await call('/api/work/' + ticket2.body.id);
    return view.body.state === 'awaiting_approval' ? view.body.approval : null;
  }, '第二张工单待批');
  await assert.rejects(
    () => phone.rpc('approval.post', { taskId: ticket2.body.id, approvalId: pending2.approvalId, argHash: '0'.repeat(64), allow: true }),
    e => e.code === 'LOOPBACK_409',
    '授权不匹配如实回 409',
  );

  // events.stream：订阅后能收到实时事件（订阅动作用 since=0，此后触发一条新消息）。
  const subscribed = (await phone.rpc('events.stream', { since: 0 })).subscribed;
  assert.equal(subscribed, true);
  const sent2 = await phone.rpc('messages.send', { roomId: dmRoom.id, text: '触发事件-' + randomUUID().slice(0, 6), botId: 'chief', requestId: randomUUID() });
  assert.ok(sent2.id);
  const event = await phone.waitForEvent('message.created');
  assert.equal(event.payload.roomId, dmRoom.id, '实时事件经隧道送达');

  // 非白名单动词拒绝。
  await assert.rejects(() => phone.rpc('system.exec', { cmd: 'rm -rf /' }), e => e.code === 'VERB_NOT_ALLOWED');
  await assert.rejects(() => phone.rpc('files.read', { path: 'relay-host.json' }), e => e.code === 'VERB_NOT_ALLOWED');
  await assert.rejects(() => phone.rpc('credentials.export'), e => e.code === 'VERB_NOT_ALLOWED');

  // pushSealed：连接中密封推送直达手机，信封 ≤2400B 且可拆。
  const sealed = await host.pushSealed({ kind: 'approval', title: '待审批', body: '手机请审批第二张工单', deepLink: 'crewbot://work/' + ticket2.body.id });
  assert.equal(sealed, true);
  const envelope = await phone.waitForPush();
  const envelopeSize = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
  assert.ok(envelopeSize <= MAX_ENVELOPE_BYTES, '隧道信封 ' + envelopeSize + 'B ≤ 2400B');
  const notice = openPushEnvelope({ recipientPrivateKey: phoneIdentity.privateKey, recipientPublicKey: phoneIdentity.publicKey, hostPublicKey: parsed.hostKey }, envelope);
  assert.equal(notice.kind, 'approval');
  assert.match(notice.deepLink, /crewbot:\/\/work\//);

  // 中继进程内存只见密文：转发的端到端载荷没有明文痕迹。
  assert.ok(relay.gateway.trace.length >= 4, '中继留痕了转发密文');
  const plaintextMarkers = [secretText, offer.code, 'pairingCode', '口袋机', '待审批', '"method"'];
  for (const entry of relay.gateway.trace) {
    assert.match(entry.data, /^[A-Za-z0-9_-]+$/, entry.type + ' 载荷是 base64url 密文');
    for (const marker of plaintextMarkers) {
      assert.ok(!entry.data.includes(marker), '转发载荷不含明文：' + marker);
    }
  }
  const relayMemory = JSON.stringify({ trace: relay.gateway.trace, devices: [...relay.store.devices.entries()], mailbox: [...(relay.gateway.mailbox?.entries() ?? [])] });
  for (const marker of plaintextMarkers) {
    assert.ok(!relayMemory.includes(marker), '中继内存不含明文：' + marker);
  }
});

// —— pushSealed 契约：未连接如实 false；离线信箱滞留投递 ——

test('pushSealed：未连接即刻 false 不排队；手机离线信封滞留、重连即达', async t => {
  const deadData = await mkdtemp(join(tmpdir(), 'crewbot-relay-deadhost-'));
  t.after(() => rm(deadData, { recursive: true, force: true }));
  const lonely = await openRelayClient({ dataDir: deadData, relayUrl: 'ws://127.0.0.1:9', url: 'http://127.0.0.1:9', token: OWNER_TOKEN });
  t.after(() => lonely.close());
  const started = Date.now();
  assert.equal(await lonely.pushSealed({ kind: 'message', title: '离线', body: '不该排队', deepLink: '' }), false, '未连接如实 false');
  assert.ok(Date.now() - started < 1500, '即刻返回，不排队不重试');

  const stack = await stackFixture(t);
  const phoneIdentity = generateIdentity();
  const phoneToken = randomToken(32); // 重连须带同一令牌：中继首见即绑定
  const offer = stack.host.createPairing();
  const parsed = parsePairingUri(offer.uri);
  const phone = await phoneConnect({
    relayUrl: stack.relay.url, identity: phoneIdentity, accessToken: phoneToken,
    hostDeviceId: parsed.hostDeviceId, hostKey: parsed.hostKey, pairingCode: offer.code,
  });
  t.after(() => phone.close());

  // 手机离线：信封滞留中继信箱，重连随 hello.ack 投递；主机侧如实 true（已交中继）。
  const questionNotice = { kind: 'question', title: '提问', body: '这条要等手机回来', deepLink: 'crewbot://work/q1' };
  phone.close();
  await phone.closed;
  const queued = await stack.host.pushSealed({ ...questionNotice });
  assert.equal(queued, true, '主机连着中继即 true（交由中继信箱）');
  const again = await phoneConnect({
    relayUrl: stack.relay.url, identity: phoneIdentity, accessToken: phoneToken,
    hostDeviceId: parsed.hostDeviceId, hostKey: parsed.hostKey,
  });
  t.after(() => again.close());
  assert.ok(again.helloAck.push, 'hello.ack 捎带滞留信封');
  const late = openPushEnvelope({ recipientPrivateKey: phoneIdentity.privateKey, recipientPublicKey: phoneIdentity.publicKey, hostPublicKey: parsed.hostKey }, again.helloAck.push);
  assert.equal(late.kind, 'question');
  assert.equal(late.body, questionNotice.body);
});

// —— 限值 ——

test('限值：每设备每小时字节、新设备每小时配对数、同设备连接替换', async t => {
  const stubUrl = await stubLoopback(t);
  // (a) 每设备每小时字节上限：主机回复把配额打穿 → RATE_LIMITED。
  const tightRelay = await relayFixture(t, { maxBytesPerHour: 900 });
  const hostData = await mkdtemp(join(tmpdir(), 'crewbot-relay-limit-'));
  t.after(() => rm(hostData, { recursive: true, force: true }));
  const hostLogs = [];
  const host = await openRelayClient({ dataDir: hostData, relayUrl: tightRelay.url, url: stubUrl, token: OWNER_TOKEN, log: m => hostLogs.push(m) });
  t.after(() => host.close());
  await waitFor(() => host.status().connected, '主机连上 tight 中继');
  const identity = generateIdentity();
  const phoneToken = randomToken(32);
  const offer = host.createPairing();
  const parsed = parsePairingUri(offer.uri);
  const phone = await phoneConnect({
    relayUrl: tightRelay.url, identity, accessToken: phoneToken,
    hostDeviceId: parsed.hostDeviceId, hostKey: parsed.hostKey, pairingCode: offer.code,
  });
  t.after(() => phone.close());
  // 任一方向很快超 900B：一次 rooms.list 回复 ≈ 数百字节，打到限值出现即停。
  for (let i = 0; i < 6; i++) {
    if (phone.errors.some(e => e.code === 'RATE_LIMITED') || phone.closeInfo !== null) break;
    await phone.rpc('rooms.list', { page: 1, pageSize: 50 }).catch(() => {});
  }
  // 中继对超配额的一方断链：主机收到 RATE_LIMITED 错误帧（客户端记进日志），链路随之断开。
  const limitHit = await waitFor(() => {
    if (hostLogs.some(m => m.includes('RATE_LIMITED'))) return 'host-log';
    if (phone.errors.some(e => e.code === 'RATE_LIMITED')) return 'phone-frame';
    if (phone.closeInfo?.code === 4001) return 'phone-close';
    return null;
  }, '字节配额打穿后 RATE_LIMITED');
  assert.ok(limitHit, '限值触发');
  const linkDown = await waitFor(() => {
    if (phone.errors.some(e => e.code === 'CONNECTION_FAILED')) return 'link-error';
    if (phone.closeInfo !== null) return 'socket-closed';
    return null;
  }, '超配额后链路被断');
  assert.ok(linkDown, '链路已断');

  // (b) 新设备每小时配对数上限。
  const regRelay = await relayFixture(t, { maxNewDevicesPerHour: 2 });
  const hostData2 = await mkdtemp(join(tmpdir(), 'crewbot-relay-limit2-'));
  t.after(() => rm(hostData2, { recursive: true, force: true }));
  const host2 = await openRelayClient({ dataDir: hostData2, relayUrl: regRelay.url, url: stubUrl, token: OWNER_TOKEN });
  t.after(() => host2.close());
  await waitFor(() => host2.status().connected, '主机连上 reg 中继（新设备 #1）');
  const phoneAIdentity = generateIdentity();
  const phoneAToken = randomToken(32);
  const offer2 = host2.createPairing();
  const parsed2 = parsePairingUri(offer2.uri);
  const phoneA = await phoneConnect({
    relayUrl: regRelay.url, identity: phoneAIdentity, accessToken: phoneAToken,
    hostDeviceId: parsed2.hostDeviceId, hostKey: parsed2.hostKey, pairingCode: offer2.code,
  });
  t.after(() => phoneA.close());
  const outsider = generateIdentity(); // 全新设备 #3：应被配对数上限拦下
  const rawWs = new WebSocket(regRelay.url + RELAY_PATH);
  await new Promise(ok => rawWs.once('open', ok));
  const outsiderErrors = [];
  rawWs.on('message', raw => {
    try {
      const frame = decodeFrame(raw.toString());
      if (frame.type === 'error') outsiderErrors.push(frame.payload);
    } catch {}
  });
  rawWs.send(JSON.stringify(createFrame('hello', { role: 'client', deviceId: deviceIdFor(outsider.publicKey), identityKey: outsider.publicKey, accessToken: randomToken(32), protocols: [1] })));
  const outsiderClosed = new Promise(resolve => rawWs.on('close', (code, reason) => resolve({ code, reason: String(reason ?? '') })));
  const closed = await Promise.race([
    waitFor(async () => outsiderErrors.find(e => e.code === 'RATE_LIMITED') ?? null, '', 4000).catch(() => null),
    outsiderClosed,
  ]);
  assert.ok(closed, '新设备配对数超限被拒');
  const stillWorking = await phoneA.rpc('rooms.list', { page: 1, pageSize: 5 });
  assert.ok(stillWorking.total >= 0, '已配对手机不受影响');

  // (c) 同设备连接替换：旧连接收到 4003 CONNECTION_REPLACED。
  const phoneA2 = await phoneConnect({
    relayUrl: regRelay.url, identity: phoneAIdentity, accessToken: phoneAToken,
    hostDeviceId: parsed2.hostDeviceId, hostKey: parsed2.hostKey,
  });
  t.after(() => phoneA2.close());
  const replaced = await waitFor(async () => phoneA.closeInfo?.code === 4003 ? phoneA.closeInfo : null, '旧连接被替换');
  assert.equal(replaced.code, 4003);
  assert.ok(await phoneA2.rpc('rooms.list', { page: 1, pageSize: 5 }), '新连接可用');
});

// —— 断线重连 ——

test('断线重连：主机被断后自动重连，手机重连后隧道继续可用', async t => {
  const stack = await stackFixture(t);
  const phoneIdentity = generateIdentity();
  const phoneToken = randomToken(32);
  const offer = stack.host.createPairing();
  const parsed = parsePairingUri(offer.uri);
  const phone = await phoneConnect({
    relayUrl: stack.relay.url, identity: phoneIdentity, accessToken: phoneToken,
    hostDeviceId: parsed.hostDeviceId, hostKey: parsed.hostKey, pairingCode: offer.code,
  });
  t.after(() => phone.close());
  assert.ok(await phone.rpc('rooms.list', { page: 1, pageSize: 5 }), '断线前隧道可用');

  // 从中继侧掐断主机 socket（模拟主机断网/中继重启）。
  stack.relay.gateway.disconnect(stack.host.hostDeviceId, 'CONNECTION_FAILED');
  await waitFor(async () => stack.host.status().connected === false ? true : null, '主机掉线被观察');
  await waitFor(async () => stack.host.status().connected === true ? true : null, '主机自动重连');
  assert.equal(stack.host.status().paired.length, 1, '配对表跨重连保持');

  // 手机旧链路已断，重连（已配对，无需新码）后隧道继续。
  phone.close();
  await phone.closed;
  const phone2 = await phoneConnect({
    relayUrl: stack.relay.url, identity: phoneIdentity, accessToken: phoneToken,
    hostDeviceId: parsed.hostDeviceId, hostKey: parsed.hostKey,
  });
  t.after(() => phone2.close());
  const rooms = await phone2.rpc('rooms.list', { page: 1, pageSize: 5 });
  assert.ok(rooms.total >= 1, '重连后白名单动词继续走通');
});

// —— 失效设备清理 ——

test('失效设备：撤销后无法再建链；错误令牌 hello 被拒；主机不在线如实报', async t => {
  const stack = await stackFixture(t);
  const phoneIdentity = generateIdentity();
  const phoneToken = randomToken(32);
  const offer = stack.host.createPairing();
  const parsed = parsePairingUri(offer.uri);
  const phone = await phoneConnect({
    relayUrl: stack.relay.url, identity: phoneIdentity, accessToken: phoneToken,
    hostDeviceId: parsed.hostDeviceId, hostKey: parsed.hostKey, pairingCode: offer.code,
  });
  assert.ok(await phone.rpc('rooms.list', { page: 1, pageSize: 5 }), '配对后可用');
  phone.close();
  await phone.closed;

  // 撤销配对：再连（无开放配对码）→ connect.rejected。
  assert.equal(await stack.host.revokeDevice(deviceIdFor(phoneIdentity.publicKey)), true);
  await assert.rejects(
    () => phoneConnect({
      relayUrl: stack.relay.url, identity: phoneIdentity, accessToken: phoneToken,
      hostDeviceId: parsed.hostDeviceId, hostKey: parsed.hostKey,
    }),
    /设备未配对且配对码未开放/,
  );

  // 中继侧令牌不符：同一设备身份换令牌 hello → AUTH_INVALID。
  const wrongTokenWs = new WebSocket(stack.relay.url + RELAY_PATH);
  await new Promise(ok => wrongTokenWs.once('open', ok));
  const authErrors = [];
  wrongTokenWs.on('message', raw => {
    try {
      const frame = decodeFrame(raw.toString());
      if (frame.type === 'error') authErrors.push(frame.payload);
    } catch {}
  });
  wrongTokenWs.send(JSON.stringify(createFrame('hello', { role: 'client', deviceId: deviceIdFor(phoneIdentity.publicKey), identityKey: phoneIdentity.publicKey, accessToken: randomToken(32), protocols: [1] })));
  const wrongTokenClosed = new Promise(resolve => wrongTokenWs.on('close', code => resolve(code)));
  await Promise.race([
    waitFor(async () => authErrors.find(e => e.code === 'AUTH_INVALID') ?? null, '', 4000).catch(() => null),
    wrongTokenClosed,
  ]).then(result => assert.ok(result, '错误令牌被拒'));

  // 主机不在线：connect.request 如实报 HOST_OFFLINE。
  const stack2 = await stackFixture(t);
  const lonelyPhone = generateIdentity();
  const rawPhone = new WebSocket(stack2.relay.url + RELAY_PATH);
  await new Promise(ok => rawPhone.once('open', ok));
  const offlineErrors = [];
  rawPhone.on('message', raw => {
    try {
      const frame = decodeFrame(raw.toString());
      if (frame.type === 'error') offlineErrors.push(frame.payload);
    } catch {}
  });
  rawPhone.send(JSON.stringify(createFrame('hello', { role: 'client', deviceId: deviceIdFor(lonelyPhone.publicKey), identityKey: lonelyPhone.publicKey, accessToken: randomToken(32), protocols: [1] })));
  await waitFor(async () => offlineErrors.length === 0 ? null : true, 'hello 处理', 4000).catch(() => {});
  rawPhone.send(JSON.stringify(createFrame('connect.request', { hostDeviceId: 'z'.repeat(22) })));
  const offline = await waitFor(async () => offlineErrors.find(e => e.code === 'HOST_OFFLINE') ?? null, 'HOST_OFFLINE 如实报');
  assert.equal(offline.retryable, true);
  rawPhone.close();
});
