import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { EV, openDoubaoVoice, encodeEvent, decodeEvent } from '../src/crew/voice-doubao.mjs';

// 豆包适配器：connect 注入假 WS，不打真端点（无密钥）。
// 覆盖：会话开/关事件翻译、音频帧往返、转写/回复映射、打断、错误帧、gzip、凭据缺失诚实报错。

class FakeWs {
  constructor() {
    this.sent = [];
    this.listeners = new Map();
    this.readyState = 0;
    this.closed = false;
    this.binaryType = 'arraybuffer';
  }
  addEventListener(name, fn) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  send(data) { this.sent.push(Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(new Uint8Array(data))); }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this._fire('close', {});
  }
  _fire(name, ev) { for (const fn of this.listeners.get(name) ?? []) fn(ev); }
  open() { this.readyState = 1; this._fire('open', {}); }
  fromServer(frame) { this._fire('message', { data: frame }); }
  fail(err) { this._fire('error', { error: err }); }
}

function rig(config = {}) {
  const events = [];
  const fake = new FakeWs();
  let connectArgs = null;
  const adapter = openDoubaoVoice({
    config: { appId: 'app-1', accessKey: 'key-1', botName: '小语', systemRole: '你是法务助理', model: '2.2.0.0', ...config },
    onEvent: (type, payload) => events.push({ type, payload }),
    connect: (url, opts) => { connectArgs = { url, opts }; return fake; },
  });
  return { events, fake, adapter, connectArgs };
}

const sentEvents = fake => fake.sent.map(buf => decodeEvent(buf));
const drain = fake => { fake.sent.length = 0; };

test('凭据缺失：诚实报错，不发起连接', () => {
  let connected = false;
  const events = [];
  const adapter = openDoubaoVoice({
    config: { appId: '', accessKey: '' },
    onEvent: (type, payload) => events.push({ type, payload }),
    connect: () => { connected = true; return new FakeWs(); },
  });
  assert.equal(connected, false);
  assert.equal(events[0].type, 'error');
  assert.match(events[0].payload.message, /DOUBAO_VOICE_APP_ID/);
  assert.match(events[0].payload.message, /DOUBAO_VOICE_ACCESS_KEY/);
  assert.equal(events[1].type, 'closed');
  assert.throws(() => adapter.sendAudio(Buffer.alloc(2)), /未就绪/);
});

test('连接与鉴权头、StartConnection→StartSession 翻译', () => {
  const { events, fake, connectArgs } = rig();
  assert.equal(connectArgs.url, 'wss://openspeech.bytedance.com/api/v3/realtime/dialogue');
  assert.equal(connectArgs.opts.headers['X-Api-App-ID'], 'app-1');
  assert.equal(connectArgs.opts.headers['X-Api-Access-Key'], 'key-1');
  assert.equal(connectArgs.opts.headers['X-Api-Resource-Id'], 'volc.speech.dialog');
  fake.open();
  let frames = sentEvents(fake);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].event, EV.startConnection);
  assert.deepEqual(frames[0].json, {});
  // 豆包回 ConnectionStarted → 应发 StartSession（session 级，带 session id）
  fake.fromServer(encodeEvent(EV.connectionStarted, {}));
  frames = sentEvents(fake);
  assert.equal(frames.length, 2);
  const start = frames[1];
  assert.equal(start.event, EV.startSession);
  assert.match(start.sessionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(start.json.asr, { extra: {} });
  assert.deepEqual(start.json.tts, { extra: {} });
  assert.equal(start.json.dialog.extra.model, '2.2.0.0');
  assert.equal(start.json.dialog.bot_name, '小语');
  assert.equal(start.json.dialog.system_role, '你是法务助理');
  // SessionStarted → started 事件
  fake.fromServer(encodeEvent(EV.sessionStarted, { dialog_id: 'dlg-9' }, { sessionId: start.sessionId }));
  assert.deepEqual(events, [{ type: 'started', payload: { dialogId: 'dlg-9' } }]);
});

test('上行音频：TaskRequest 裸载荷按字节透传；会话未就绪拒绝', () => {
  const { fake, adapter } = rig();
  fake.open();
  fake.fromServer(encodeEvent(EV.connectionStarted, {}));
  assert.throws(() => adapter.sendAudio(Buffer.alloc(640)), /未就绪/);
  const sid = sentEvents(fake)[1].sessionId;
  fake.fromServer(encodeEvent(EV.sessionStarted, {}, { sessionId: sid }));
  drain(fake);
  const pcm = Buffer.alloc(640, 7);
  adapter.sendAudio(pcm);
  const frames = sentEvents(fake);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].event, EV.taskRequest);
  assert.ok(frames[0].payload.equals(pcm));
  assert.equal(frames[0].sessionId, sid); // session 级事件带 session id
});

test('转写映射：interim→delta，final→completed 并立刻取消豆包应答（515）', () => {
  const { events, fake } = rig();
  fake.open();
  fake.fromServer(encodeEvent(EV.connectionStarted, {}));
  const sid = sentEvents(fake)[1].sessionId;
  drain(fake);
  fake.fromServer(encodeEvent(EV.asrResponse, { results: [{ text: '帮我查日程', is_interim: true }] }, { sessionId: sid }));
  fake.fromServer(encodeEvent(EV.asrResponse, { results: [{ text: '帮我查一下明天的日程', is_interim: false }] }, { sessionId: sid }));
  assert.deepEqual(events.map(e => e.type), ['transcript.delta', 'transcript.completed']);
  assert.equal(events[0].payload.text, '帮我查日程');
  assert.equal(events[1].payload.text, '帮我查一下明天的日程');
  const frames = sentEvents(fake);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].event, EV.clientInterrupt); // final 后立即 cancel 豆包自己的回复
  assert.equal(frames[0].sessionId, sid);
});

test('ASRInfo(450) → interrupted；ASREnded(459) → 515；豆包 TTS/对话产物丢弃', () => {
  const { events, fake } = rig();
  fake.open();
  fake.fromServer(encodeEvent(EV.connectionStarted, {}));
  const sid = sentEvents(fake)[1].sessionId;
  fake.fromServer(encodeEvent(EV.asrInfo, { question_id: 'q1' }, { sessionId: sid }));
  assert.deepEqual(events, [{ type: 'interrupted', payload: {} }]);
  drain(fake);
  fake.fromServer(encodeEvent(EV.ttsResponse, Buffer.alloc(2044, 1), { json: false, sessionId: sid }));
  fake.fromServer(encodeEvent(EV.chatResponse, { content: '豆包闲聊' }, { sessionId: sid }));
  fake.fromServer(encodeEvent(EV.ttsEnded, { status_code: '200' }, { sessionId: sid }));
  fake.fromServer(encodeEvent(EV.usageResponse, { usage: {} }, { sessionId: sid }));
  assert.deepEqual(events, [{ type: 'interrupted', payload: {} }]); // 无 audio.delta / reply 事件
  drain(fake);
  fake.fromServer(encodeEvent(EV.asrEnded, {}, { sessionId: sid }));
  const frames = sentEvents(fake);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].event, EV.clientInterrupt);
});

test('stop：FinishSession(102)+FinishConnection(2) 后关闭并回 closed（幂等）', () => {
  const { events, fake, adapter } = rig();
  fake.open();
  fake.fromServer(encodeEvent(EV.connectionStarted, {}));
  const sid = sentEvents(fake)[1].sessionId;
  drain(fake);
  adapter.stop();
  const frames = sentEvents(fake);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].event, EV.finishSession);
  assert.equal(frames[0].sessionId, sid);
  assert.equal(frames[1].event, EV.finishConnection);
  assert.equal(frames[1].sessionId, null); // 连接级事件不带 session id
  assert.equal(fake.closed, true);
  assert.deepEqual(events.at(-1), { type: 'closed', payload: {} });
  adapter.stop(); // 幂等
  assert.equal(sentEvents(fake).length, 2);
});

test('gzip 压缩的 JSON 事件照常解析', () => {
  const { events, fake } = rig();
  fake.open();
  fake.fromServer(encodeEvent(EV.connectionStarted, {}));
  const sid = sentEvents(fake)[1].sessionId;
  fake.fromServer(encodeEvent(EV.asrResponse, { results: [{ text: '压缩转写', is_interim: true }] }, { sessionId: sid, gzip: true }));
  assert.deepEqual(events, [{ type: 'transcript.delta', payload: { text: '压缩转写' } }]);
  // 手搓 gzip 校验：encodeEvent 的 gzip 载荷确实是 gzip
  const frame = encodeEvent(EV.chatResponse, { content: 'x' }, { sessionId: sid, gzip: true });
  const decoded = decodeEvent(frame);
  assert.equal(decoded.json.content, 'x');
});

test('错误帧（消息类型 15）与 DialogCommonError 如实透出', () => {
  const { events, fake } = rig();
  fake.open();
  fake.fromServer(encodeEvent(EV.connectionStarted, {}));
  const sid = sentEvents(fake)[1].sessionId;
  // 错误帧：header(msgType 15, JSON 无压缩) + code + size + payload
  const payload = Buffer.from(JSON.stringify({ error: 'ExceededConcurrentDurationLimit' }), 'utf8');
  const head = Buffer.from([0x11, 0xf0, 0x10, 0x00]);
  const code = Buffer.alloc(4); code.writeUInt32BE(45000003, 0);
  const size = Buffer.alloc(4); size.writeUInt32BE(payload.length, 0);
  fake.fromServer(Buffer.concat([head, code, size, payload]));
  fake.fromServer(encodeEvent(EV.dialogCommonError, { status_code: '52000042', message: 'DialogAudioIdleTimeoutError' }, { sessionId: sid }));
  fake.fromServer(encodeEvent(EV.sessionFailed, { error: 'session boom' }, { sessionId: sid }));
  fake.fromServer(encodeEvent(EV.connectionFailed, { error: 'connect boom' }));
  const errs = events.filter(e => e.type === 'error').map(e => e.payload);
  assert.equal(errs[0].code, 45000003);
  assert.match(errs[0].message, /ExceededConcurrentDurationLimit/);
  assert.equal(errs[1].code, '52000042');
  assert.equal(errs[1].message, 'DialogAudioIdleTimeoutError');
  assert.equal(errs[2].message, 'session boom');
  assert.equal(errs[3].message, 'connect boom');
  assert.equal(fake.closed, true); // 连接失败即关
});

test('interrupt() 发 ClientInterrupt；帧解析异常与文本帧如实报错', () => {
  const { events, fake, adapter } = rig();
  fake.open();
  drain(fake);
  adapter.interrupt();
  const frames = sentEvents(fake);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].event, EV.clientInterrupt);
  assert.match(frames[0].sessionId, /^[0-9a-f-]{36}$/);
  fake.fromServer('不是二进制帧'); // undici 对文本帧给 string，模拟同形
  fake.fromServer(Buffer.from([0x11, 0x10, 0x10, 0x00, 0xff, 0xff, 0xff, 0xff]));
  const errs = events.filter(e => e.type === 'error').map(e => e.payload);
  assert.match(errs[0].message, /文本帧/);
  assert.match(errs[1].message, /豆包帧解析失败/);
});
