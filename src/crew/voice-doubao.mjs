import { gunzipSync, gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';

// 豆包端到端实时语音大模型 API（v3 二进制协议，数字事件 ID）适配器。
// CrewBot 只把它当"耳朵"用：流式 ASR（451）+ 原生打断信号（450）；豆包自己的
// 对话回复（550/559）与合成音频（352）一律丢弃——大脑与手脚是主 Agent 岗位。
// 协议口径：docs.volcengine.com《端到端实时语音大模型 API 接入文档》——
// 4 字节帧头（版本|头大小 / 消息类型|flags / 序列化|压缩 / 保留）+ 可选字段
// （code / sequence / event / connect id / session id）+ payload size + payload。

export const DOUBAO_DIALOGUE_ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/realtime/dialogue';
// 官方文档给定的固定公共 Key 与资源 ID。
const APP_KEY_PUBLIC = 'PlgvMymc7f3tQnJ6';
const RESOURCE_ID = 'volc.speech.dialog';

export const EV = Object.freeze({
  startConnection: 1, finishConnection: 2,
  startSession: 100, finishSession: 102, taskRequest: 200,
  clientInterrupt: 515,
  connectionStarted: 50, connectionFailed: 51, connectionFinished: 52,
  sessionStarted: 150, sessionFinished: 152, sessionFailed: 153,
  usageResponse: 154, configUpdated: 251,
  ttsSentenceStart: 350, ttsSentenceEnd: 351, ttsResponse: 352, ttsEnded: 359,
  asrInfo: 450, asrResponse: 451, asrEnded: 459,
  chatResponse: 550, chatEnded: 559, dialogCommonError: 599,
});
// 连接类事件（客户端 1/2 与服务端 50/51/52）：帧里不携带 session id；其余事件按 session 级解析。
const CONNECT_EVENTS = new Set([EV.startConnection, EV.finishConnection, EV.connectionStarted, EV.connectionFailed, EV.connectionFinished]);
// 本架构明确丢弃的豆包侧产物（其对话与 TTS 音频不落地不播报）。
const DISCARD_EVENTS = new Set([
  EV.ttsSentenceStart, EV.ttsSentenceEnd, EV.ttsResponse, EV.ttsEnded,
  EV.chatResponse, EV.chatEnded, EV.usageResponse, EV.sessionFinished,
  EV.configUpdated, EV.connectionFinished,
]);

const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32BE(value, 0); return b; };

// 编一条上行 X 协议帧。json:true 为全客户端请求（JSON 载荷），false 为音频请求（裸载荷）。
// flags 固定 0b0100（携带事件 ID）；session 级事件携带 session id（UUID 字符串）。
export function encodeEvent(event, payload, { json = true, sessionId, gzip = false } = {}) {
  let body = json ? Buffer.from(JSON.stringify(payload ?? {}), 'utf8') : payload;
  if (gzip) body = gzipSync(body); // 压缩标志位与载荷实际压缩必须一致
  const byte1 = ((json ? 1 : 2) << 4) | 0b0100;
  const byte2 = ((json ? 0b0001 : 0b0000) << 4) | (gzip ? 0b0001 : 0b0000);
  const parts = [Buffer.from([0x11, byte1, byte2, 0x00]), u32(event)];
  if (sessionId) {
    const sid = Buffer.from(String(sessionId), 'utf8');
    parts.push(u32(sid.length), sid);
  }
  parts.push(u32(body.length), body);
  return Buffer.concat(parts);
}

// 解一条下行 X 协议帧。错误帧（消息类型 0b1111）形如 header+code+size+payload。
export function decodeEvent(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) throw new Error('帧过短');
  const version = buf[0] >> 4, headSize = (buf[0] & 0x0f) * 4;
  if (version !== 1) throw new Error('未知协议版本 ' + version);
  const msgType = buf[1] >> 4, flags = buf[1] & 0x0f;
  const serialization = buf[2] >> 4, compression = buf[2] & 0x0f;
  const take = size => {
    const raw = compression === 1 ? gunzipSync(buf.subarray(offset, offset + size)) : Buffer.from(buf.subarray(offset, offset + size));
    return { raw, json: serialization === 1 ? JSON.parse(raw.toString('utf8')) : null };
  };
  let offset = headSize;
  if (msgType === 15) {
    const code = buf.readUInt32BE(offset); offset += 4;
    const size = buf.readUInt32BE(offset); offset += 4;
    const { raw, json } = take(size);
    return { msgType, event: null, code, payload: raw, json: json ?? { error: raw.toString('utf8') } };
  }
  let event = null;
  if ((flags & 0b0001) !== 0 || flags === 0b0011) offset += 4; // sequence
  if ((flags & 0b0100) !== 0) { event = buf.readUInt32BE(offset); offset += 4; }
  let sessionId = null;
  const hasSid = !CONNECT_EVENTS.has(event);
  if (event !== null && hasSid) {
    const sidSize = buf.readUInt32BE(offset); offset += 4;
    if (sidSize > 255 || offset + sidSize + 4 > buf.length) throw new Error('session id 长度非法');
    sessionId = buf.toString('utf8', offset, offset + sidSize);
    offset += sidSize;
  }
  const size = buf.readUInt32BE(offset); offset += 4;
  if (offset + size > buf.length) throw new Error('payload 长度越界');
  const { raw, json } = take(size);
  return { msgType, event, sessionId, payload: raw, json };
}

const defaultConnect = (url, opts) => new WebSocket(url, opts);

// 打开一路豆包 ASR 会话。onEvent(type, payload) 收 CrewBot 侧事件：
// started / transcript.delta / transcript.completed / interrupted / error / closed。
// connect 可注入（测试用假服务端）；凭据缺失时如实报错，不发起连接。
export function openDoubaoVoice({ config, onEvent, connect = defaultConnect, endpoint } = {}) {
  if (typeof onEvent !== 'function') throw new TypeError('onEvent 必填');
  endpoint ??= config?.endpoint;
  const { appId, accessKey } = config ?? {};
  if (!appId || !accessKey) {
    onEvent('error', { message: '豆包语音凭据未配置：需要环境变量 DOUBAO_VOICE_APP_ID 与 DOUBAO_VOICE_ACCESS_KEY' });
    onEvent('closed', {});
    return { sendAudio() { throw new Error('豆包语音会话未就绪'); }, interrupt() {}, stop() {} };
  }
  const sessionId = randomUUID();
  let open = false, started = false, finished = false, pending = false;
  const sendEvent = (event, payload, withSid) => {
    ws.send(encodeEvent(event, payload, { json: true, sessionId: withSid ? sessionId : undefined }));
  };
  const sessionPayload = () => ({
    asr: { extra: {} },
    tts: { extra: {} },
    dialog: {
      ...(config.botName ? { bot_name: String(config.botName).slice(0, 20) } : {}),
      ...(config.systemRole ? { system_role: String(config.systemRole).slice(0, 4000) } : {}),
      extra: { model: config.model ?? '2.2.0.0' },
    },
  });
  const route = frame => {
    if (frame.msgType === 15) return onEvent('error', { code: frame.code, message: String(frame.json?.error ?? '豆包错误帧') });
    switch (frame.event) {
      case EV.connectionStarted:
        return void sendEvent(EV.startSession, sessionPayload(), true);
      case EV.connectionFailed:
        onEvent('error', { message: String(frame.json?.error ?? '豆包连接失败') });
        return void ws.close();
      case EV.sessionStarted:
        started = true;
        return onEvent('started', { dialogId: frame.json?.dialog_id ?? null });
      case EV.sessionFailed:
        return onEvent('error', { message: String(frame.json?.error ?? '豆包会话失败') });
      case EV.asrInfo: // 识别到首字 → 通知客户端停掉当前播放，让位给用户
        pending=true;
        return onEvent('interrupted', {});
      case EV.asrResponse:
        for (const r of frame.json?.results ?? []) {
          if (typeof r?.text !== 'string') continue;
          pending=!!r.is_interim;
          onEvent(r.is_interim ? 'transcript.delta' : 'transcript.completed', { text: r.text });
          if (!r.is_interim) sendEvent(EV.clientInterrupt, {}, true); // final 后立刻取消豆包自己的应答生成
        }
        return;
      case EV.asrEnded: // 用户说完 → 同样取消豆包应答（音频我们本来就丢弃）
        pending=false;
        return void sendEvent(EV.clientInterrupt, {}, true);
      case EV.dialogCommonError:
        onEvent('error', { code: frame.json?.status_code, message: String(frame.json?.message ?? '豆包通话错误') });
        return;
      default:
        if (DISCARD_EVENTS.has(frame.event)) return; // 豆包对话/TTS 产物：丢弃不转发
        return; // 未知事件：容忍，协议允许服务端多返字段
    }
  };
  const ws = connect(endpoint ?? DOUBAO_DIALOGUE_ENDPOINT, { headers: {
    'X-Api-App-ID': String(appId),
    'X-Api-Access-Key': String(accessKey),
    'X-Api-Resource-Id': RESOURCE_ID,
    'X-Api-App-Key': APP_KEY_PUBLIC,
    'X-Api-Connect-Id': randomUUID(),
  } });
  ws.binaryType = 'arraybuffer';
  ws.addEventListener('open', () => { open = true; sendEvent(EV.startConnection, {}, false); });
  ws.addEventListener('message', ev => {
    if (typeof ev.data === 'string') return onEvent('error', { message: '豆包返回了文本帧（预期二进制 X 协议帧）' });
    const buf = Buffer.isBuffer(ev.data) ? ev.data : Buffer.from(new Uint8Array(ev.data));
    let frame;
    try { frame = decodeEvent(buf); } catch (e) { return onEvent('error', { message: '豆包帧解析失败：' + (e?.message ?? e) }); }
    route(frame);
  });
  ws.addEventListener('error', ev => onEvent('error', { message: String(ev?.error?.message ?? ev?.message ?? '连接豆包失败') }));
  ws.addEventListener('close', () => { open = false; onEvent('closed', {}); });
  return {
    get pending(){return pending;},
    sendAudio(pcm) {
      if (!Buffer.isBuffer(pcm)) throw new TypeError('上行音频须为 Buffer（PCM 16k 单声道 int16 小端）');
      if (!started) throw new Error('豆包语音会话未就绪');
      ws.send(encodeEvent(EV.taskRequest, pcm, { json: false, sessionId }));
    },
    interrupt() { if (open && !finished) sendEvent(EV.clientInterrupt, {}, true); },
    stop() {
      if (finished) { try { ws.close(); } catch {} return; }
      finished = true;
      if (open) {
        sendEvent(EV.finishSession, {}, true);
        sendEvent(EV.finishConnection, {}, false);
      }
      try { ws.close(); } catch {}
    },
  };
}
