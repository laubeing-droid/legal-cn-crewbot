// CrewBot 加密中继：控制帧协议。设计要点（帧类型、尺寸上限的分级思路）参照 DS-Bot link/
// 的 frames.ts（Apache-2.0）；帧集合与实现为本项目自写，未拷其代码。
//
// 帧是 JSON 文本：{ v, id, type, timestamp, payload }。中继只看控制帧的外壳，
// secure.handshake 的 data 与 relay 帧的 ciphertext 都是端到端密文，中继读不了。

export const PROTOCOL_VERSION = 1;
export const RELAY_PATH = '/v1/relay';

export const MAX_CONTROL_FRAME_BYTES = 64 * 1024;
export const MAX_RELAY_FRAME_BYTES = 256 * 1024;
// 单条端到端明文上限（加密前）。隧道载荷是分页后的 JSON，不必更大。
export const MAX_SECURE_MESSAGE_BYTES = 512 * 1024;

export const FRAME_TYPES = [
  'hello',            // 连上中继的第一帧：身份、角色、访问令牌
  'hello.ack',        // 中继确认；捎带待投递的密封推送
  'connect.request',  // 手机 → 中继：请求连到某主机
  'connect.incoming', // 中继 → 主机：有一台手机要连入
  'connect.accepted', // 主机 → 中继 → 手机：接受该链路
  'connect.rejected', // 主机 → 中继 → 手机：拒绝该链路（含配对失败）
  'secure.handshake', // 双方经中继交换握手密文（step 1/2）
  'relay',            // 链路就绪后的端到端密文（计数器单调，防重放）
  'push',             // 主机 → 中继：给某设备的密封推送信封（中继不读内容）
  'ping', 'pong',     // 中继心跳；pong 必须带回 nonce
  'error',
];

const ENVELOPE_KEYS = ['v', 'id', 'type', 'timestamp', 'payload'];

export function createFrame(type, payload, id) {
  if (!FRAME_TYPES.includes(type)) throw new Error('未知帧类型：' + type);
  return { v: PROTOCOL_VERSION, id: id ?? randomId(), type, timestamp: Date.now(), payload };
}

export function frameBytes(frame, limits = {}) {
  const text = JSON.stringify(frame);
  const bytes = Buffer.byteLength(text, 'utf8');
  const cap = frame.type === 'relay' || frame.type === 'push'
    ? Math.min(limits.maxRelayFrameBytes ?? MAX_RELAY_FRAME_BYTES, MAX_RELAY_FRAME_BYTES)
    : Math.min(limits.maxControlFrameBytes ?? MAX_CONTROL_FRAME_BYTES, MAX_CONTROL_FRAME_BYTES);
  if (bytes > cap) throw new Error(`${frame.type} 帧超出尺寸上限（${bytes}>${cap}）`);
  return { text, bytes };
}

export function encodeFrame(frame, limits = {}) {
  assertEnvelope(frame);
  if (!FRAME_TYPES.includes(frame.type)) throw new Error('未知帧类型：' + frame.type);
  return frameBytes(frame, limits).text;
}

export function decodeFrame(text, limits = {}) {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_RELAY_FRAME_BYTES) throw new Error('帧超出中继尺寸上限');
  let value;
  try { value = JSON.parse(text); } catch { throw new Error('帧不是合法 JSON'); }
  assertEnvelope(value);
  if (!FRAME_TYPES.includes(value.type)) throw new Error('未知帧类型：' + value.type);
  const cap = value.type === 'relay' || value.type === 'push'
    ? Math.min(limits.maxRelayFrameBytes ?? MAX_RELAY_FRAME_BYTES, MAX_RELAY_FRAME_BYTES)
    : Math.min(limits.maxControlFrameBytes ?? MAX_CONTROL_FRAME_BYTES, MAX_CONTROL_FRAME_BYTES);
  if (bytes > cap) throw new Error(`${value.type} 帧超出尺寸上限（${bytes}>${cap}）`);
  return value;
}

function assertEnvelope(frame) {
  if (typeof frame !== 'object' || frame === null || Array.isArray(frame)) throw new Error('帧形状无效');
  if (frame.v !== PROTOCOL_VERSION) throw new Error('协议版本不符');
  for (const key of ENVELOPE_KEYS) if (!(key in frame)) throw new Error('帧缺少字段：' + key);
  if (typeof frame.id !== 'string' || frame.id.length === 0 || frame.id.length > 128) throw new Error('帧 id 无效');
  if (typeof frame.timestamp !== 'number' || !Number.isFinite(frame.timestamp)) throw new Error('帧时间戳无效');
  if (typeof frame.payload !== 'object' || frame.payload === null || Array.isArray(frame.payload)) throw new Error('帧载荷无效');
}

function randomId() {
  return globalThis.crypto.randomUUID();
}
