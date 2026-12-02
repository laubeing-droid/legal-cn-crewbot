// CrewBot 加密中继：密封推送信封。手机离线时，审批/提问等紧急通知以密封信封
// 形态滞留中继待投递；中继与任何推送通道都读不了内容。
// 设计要点（es||ss 双 ECDH + HKDF-SHA256 + ChaCha20-Poly1305、信封 {v,h,p}、
// 尺寸硬上限）参照 DS-Bot link/ 的 push.ts（Apache-2.0）；实现自写，未拷其代码。
import { x25519 } from '@noble/curves/ed25519';
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { deviceIdFor, fromBase64Url } from './keys.mjs';

export const PUSH_ENVELOPE_VERSION = 1;
// 整封信封（序列化后的 JSON 字节）上限。推送通道普遍按 2–4KB 设限。
export const MAX_ENVELOPE_BYTES = 2400;
const SEAL_VERSION = 1;
const KEY_BYTES = 32;
const HEADER_BYTES = 1 + KEY_BYTES; // 版本 || 临时公钥
const TAG_BYTES = 16;
const NONCE_BYTES = 12;
const MIN_SEALED_BYTES = HEADER_BYTES + NONCE_BYTES + TAG_BYTES;
const KINDS = ['approval', 'question', 'message'];
// 密封正文预算：以「序列化信封 ≤2400B」倒推，留出 JSON 外壳与 base64 膨胀的余量。
const MAX_PLAINTEXT_BYTES = 1536;

/** 密封一条通知。信封 {v:1, h:主机编号, p:base64url(版本||临时公钥||nonce||密文)}。 */
export function sealPush({ hostPrivateKey, hostPublicKey, recipientPublicKey, notice, rng }) {
  const hostPriv = key32(hostPrivateKey);
  const hostPub = key32(hostPublicKey);
  if (!Buffer.from(x25519.getPublicKey(hostPriv)).equals(Buffer.from(hostPub))) throw new Error('主机密钥对不配套');
  const recipientPub = key32(recipientPublicKey);
  const hostDeviceId = deviceIdFor(hostPublicKey);
  const ephPriv = rng?.ephemeral?.() ?? globalThis.crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  const ephPub = x25519.getPublicKey(ephPriv);
  const es = x25519.getSharedSecret(ephPriv, recipientPub);
  const ss = x25519.getSharedSecret(hostPriv, recipientPub);
  const header = new Uint8Array(HEADER_BYTES);
  header[0] = SEAL_VERSION;
  header.set(ephPub, 1);
  const { key, nonce, aad } = deriveSealKeys({ es, ss, header, ephPub, hostPub, hostDeviceId });
  const plaintext = new TextEncoder().encode(JSON.stringify(checkNotice(notice)));
  if (plaintext.byteLength > MAX_PLAINTEXT_BYTES) throw new Error('通知正文超出密封上限（' + plaintext.byteLength + '>' + MAX_PLAINTEXT_BYTES + '）');
  const ciphertext = chacha20poly1305(key, nonce, aad).encrypt(plaintext);
  const sealed = new Uint8Array(HEADER_BYTES + ciphertext.byteLength);
  sealed.set(header, 0);
  sealed.set(ciphertext, HEADER_BYTES);
  const envelope = { v: PUSH_ENVELOPE_VERSION, h: hostDeviceId, p: Buffer.from(sealed).toString('base64url') };
  const size = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
  if (size > MAX_ENVELOPE_BYTES) throw new Error('密封信封超出尺寸上限（' + size + '>' + MAX_ENVELOPE_BYTES + '）');
  return envelope;
}

/** 用手机自己的密钥对 + 已配对主机的公钥拆封。 */
export function openPushEnvelope({ recipientPrivateKey, recipientPublicKey, hostPublicKey }, envelope) {
  if (!isEnvelopeShape(envelope)) throw new Error('推送信封形状无效');
  if (envelope.h !== deviceIdFor(hostPublicKey)) throw new Error('信封主机编号与本机记录的主机不符');
  const sealed = fromBase64Url(envelope.p);
  if (sealed.byteLength < MIN_SEALED_BYTES || sealed[0] !== SEAL_VERSION) throw new Error('密封字节无效');
  const header = sealed.subarray(0, HEADER_BYTES);
  const ephPub = sealed.subarray(1, HEADER_BYTES);
  const ciphertext = sealed.subarray(HEADER_BYTES);
  const recipientPriv = key32(recipientPrivateKey);
  const hostPub = key32(hostPublicKey);
  const es = x25519.getSharedSecret(recipientPriv, ephPub);
  const ss = x25519.getSharedSecret(recipientPriv, hostPub);
  const { key, nonce, aad } = deriveSealKeys({ es, ss, header, ephPub, hostPub, hostDeviceId: envelope.h });
  const plaintext = chacha20poly1305(key, nonce, aad).decrypt(ciphertext);
  const notice = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext));
  checkNotice(notice);
  return notice;
}

/** 供接收端做宽松形状检查（拆封前的第一道闸）。 */
export function isEnvelopeShape(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && value.v === PUSH_ENVELOPE_VERSION
    && typeof value.h === 'string' && value.h.length >= 16 && value.h.length <= 128
    && typeof value.p === 'string' && value.p.length >= MIN_SEALED_BYTES
    && value.p.length <= Math.ceil(MAX_ENVELOPE_BYTES / 3) * 4
    && /^[A-Za-z0-9_-]+$/.test(value.p);
}

function checkNotice(notice) {
  if (typeof notice !== 'object' || notice === null || Array.isArray(notice)) throw new Error('通知形状无效');
  if (!KINDS.includes(notice.kind)) throw new Error('通知类别无效：' + notice.kind);
  const title = notice.title ?? '';
  const body = notice.body ?? '';
  const deepLink = notice.deepLink ?? '';
  for (const [value, max] of [[title, 120], [body, 800], [deepLink, 300]]) {
    if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > max) throw new Error('通知字段无效');
  }
  const clean = { kind: notice.kind, title, body, deepLink, time: Number.isFinite(notice.time) ? notice.time : Date.now() };
  if (notice.seq !== undefined) {
    if (!Number.isSafeInteger(notice.seq) || notice.seq < 0) throw new Error('通知序号无效');
    clean.seq = notice.seq;
  }
  return clean;
}

function deriveSealKeys({ es, ss, header, ephPub, hostPub, hostDeviceId }) {
  const salt = concat(ephPub, hostPub);
  const info = concat(new TextEncoder().encode('crewbot-push-v1:'), new TextEncoder().encode(hostDeviceId));
  const material = hkdf(sha256, concat(es, ss), salt, info, NONCE_BYTES + KEY_BYTES);
  return {
    key: material.slice(0, KEY_BYTES),
    nonce: material.slice(KEY_BYTES),
    aad: concat(header, new TextEncoder().encode(hostDeviceId)),
  };
}

function key32(value) {
  const bytes = value instanceof Uint8Array ? value : fromBase64Url(value);
  if (bytes.byteLength !== KEY_BYTES) throw new Error('X25519 密钥须为 32 字节');
  return bytes;
}

function concat(left, right) {
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left, 0);
  out.set(right, left.byteLength);
  return out;
}
