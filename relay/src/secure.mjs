// CrewBot 加密中继：握手加密与端到端会话。
// 设计要点（临时×对方静态 + 静态×静态的双 ECDH 隐式认证、prologue 绑定链路三元组、
// 方向分离的传输密钥与单调计数器）参照 DS-Bot link/ 的 Noise-IK 思路（Apache-2.0）；
// 本实现用 @noble 原语自写，未拷其代码。
//
// 握手两步：手机（发起方）先发 step1，主机回 step2。
//   step1 = epk_c || AEAD(k_c2h, 手机握手明文)          k_c2h 来自 es1||ss
//   step2 = epk_h || AEAD(k_h2c, 主机握手明文)          k_h2c 来自 es1||ss
// 其中 es1 = X25519(手机临时, 主机静态)、ss = X25519(手机静态, 主机静态)。
// AEAD 解得开即证明对方持有其静态私钥（隐式相互认证）；中继只见 epk 与密文。
// 传输密钥再混入 ee = X25519(手机临时, 主机临时) 与双方密文的转写哈希，逐会话独立。
//
// 两侧在握手前都已知道对方身份公钥：手机从配对码/已配对记录拿到主机公钥；
// 主机从中继 connect.incoming 拿到手机公钥（公钥本就公开，设备编号即由公钥推导）。
import { x25519 } from '@noble/curves/ed25519';
import { chacha20poly1305 } from '@noble/ciphers/chacha';
import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { fromBase64Url } from './keys.mjs';
import { MAX_SECURE_MESSAGE_BYTES } from './protocol.mjs';

const NONCE_BYTES = 12;
const EPK_BYTES = 32;
const TAG_BYTES = 16;
const STEP_MIN_BYTES = EPK_BYTES + NONCE_BYTES + TAG_BYTES;
const PROLOGUE_PREFIX = 'crewbot-relay-v1';
const HS_INFO = 'cb-relay-hs-v1';
const TK_INFO = 'cb-relay-tk-v1';
const DIR_CLIENT_TO_HOST = 0x01;
const DIR_HOST_TO_CLIENT = 0x02;

// 把握手绑定到「这条链路上的这两个设备」，防跨链路/跨设备重放。
export function prologueFor(connectionId, hostDeviceId, clientDeviceId) {
  for (const [value, name] of [[connectionId, 'connectionId'], [hostDeviceId, 'hostDeviceId'], [clientDeviceId, 'clientDeviceId']]) {
    if (typeof value !== 'string' || value.length === 0 || value.length > 128 || value.includes('\0')) {
      throw new Error(name + ' 不能用作握手绑定');
    }
  }
  return new TextEncoder().encode(`${PROLOGUE_PREFIX}\0conn=${connectionId}\0host=${hostDeviceId}\0client=${clientDeviceId}`);
}

/**
 * role='client'：write1(握手明文) → step1 密文；read2(step2 密文) → { payload, session }
 * role='host' ：read1(step1 密文) → 握手明文；write2(应答明文) → { data, session }
 * rng 仅测试注入：{ ephemeral(): Uint8Array, nonce(): Uint8Array }。
 */
export class Handshake {
  constructor({ role, connectionId, hostDeviceId, clientDeviceId, localPriv, peerPub, rng }) {
    if (role !== 'client' && role !== 'host') throw new Error('握手角色无效');
    this.role = role;
    this.connectionId = connectionId;
    this.hostDeviceId = hostDeviceId;
    this.clientDeviceId = clientDeviceId;
    this.prologue = prologueFor(connectionId, hostDeviceId, clientDeviceId);
    this.localPriv = priv32(localPriv);
    this.peerPub = priv32(peerPub);
    this.ephPriv = rng?.ephemeral?.() ?? x25519.utils.randomPrivateKey();
    this.ephPub = x25519.getPublicKey(this.ephPriv);
    this.rng = rng?.nonce?.() ?? globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    this.stage = 0;
  }

  // 手机侧第一步：把 hello 明文加密进 step1。
  write1(payload) {
    if (this.role !== 'client' || this.stage !== 0) throw new Error('握手顺序错误');
    const es1 = x25519.getSharedSecret(this.ephPriv, this.peerPub);
    const ss = x25519.getSharedSecret(this.localPriv, this.peerPub);
    const key = hkdf(sha256, concat(es1, ss), sha256(this.prologue), new TextEncoder().encode(HS_INFO + ':c2h'), 32);
    const nonce = this.rng;
    const aad = concat(this.prologue, this.ephPub);
    this.step1Bytes = concat(this.ephPub, concat(nonce, chacha20poly1305(key, nonce, aad).encrypt(checkPlain(payload))));
    this.stage = 1;
    return Uint8Array.from(this.step1Bytes);
  }

  // 主机侧：读 step1，得手机 hello 明文。
  read1(step1) {
    if (this.role !== 'host' || this.stage !== 0) throw new Error('握手顺序错误');
    const { peerEph, ciphertext } = parseStep(step1);
    this.peerEph = peerEph;
    this.peerStep = step1.slice();
    const es1 = x25519.getSharedSecret(this.localPriv, peerEph);
    const ss = x25519.getSharedSecret(this.localPriv, this.peerPub);
    const key = hkdf(sha256, concat(es1, ss), sha256(this.prologue), new TextEncoder().encode(HS_INFO + ':c2h'), 32);
    const payload = chacha20poly1305(key, ciphertext.subarray(0, NONCE_BYTES), concat(this.prologue, peerEph))
      .decrypt(ciphertext.subarray(NONCE_BYTES));
    this.stage = 1;
    return payload;
  }

  // 主机侧第二步：应答明文加密进 step2，并就地产出会话。
  write2(payload) {
    if (this.role !== 'host' || this.stage !== 1) throw new Error('握手顺序错误');
    const es1 = x25519.getSharedSecret(this.localPriv, this.peerEph);
    const ss = x25519.getSharedSecret(this.localPriv, this.peerPub);
    const key = hkdf(sha256, concat(es1, ss), sha256(this.prologue), new TextEncoder().encode(HS_INFO + ':h2c'), 32);
    const nonce = this.rng;
    const aad = concat(this.prologue, this.ephPub);
    const data = concat(this.ephPub, concat(nonce, chacha20poly1305(key, nonce, aad).encrypt(checkPlain(payload))));
    const session = this.transportKeys({ es1, ss, ee: x25519.getSharedSecret(this.ephPriv, this.peerEph), peerStep: this.peerStep, ownStep: data });
    this.stage = 2;
    return { data, session };
  }

  // 手机侧第二步：读 step2，验主机身份，产出会话。
  read2(step2) {
    if (this.role !== 'client' || this.stage !== 1) throw new Error('握手顺序错误');
    const { peerEph, ciphertext } = parseStep(step2);
    const es1 = x25519.getSharedSecret(this.ephPriv, this.peerPub);
    const ss = x25519.getSharedSecret(this.localPriv, this.peerPub);
    const key = hkdf(sha256, concat(es1, ss), sha256(this.prologue), new TextEncoder().encode(HS_INFO + ':h2c'), 32);
    const payload = chacha20poly1305(key, ciphertext.subarray(0, NONCE_BYTES), concat(this.prologue, peerEph))
      .decrypt(ciphertext.subarray(NONCE_BYTES));
    const session = this.transportKeys({ es1, ss, ee: x25519.getSharedSecret(this.ephPriv, peerEph), peerStep: step2, ownStep: this.step1Bytes });
    this.stage = 2;
    return { payload, session };
  }

  transportKeys({ es1, ss, ee, peerStep, ownStep }) {
    const c2hStep = this.role === 'client' ? ownStep : peerStep;
    const h2cStep = this.role === 'client' ? peerStep : ownStep;
    const transcript = sha256(concat(c2hStep, h2cStep));
    const keys = hkdf(sha256, concat(es1, concat(ss, ee)), transcript, new TextEncoder().encode(TK_INFO), 64);
    const c2hKey = keys.slice(0, 32);
    const h2cKey = keys.slice(32, 64);
    return new LinkSession({
      sendKey: this.role === 'client' ? c2hKey : h2cKey,
      recvKey: this.role === 'client' ? h2cKey : c2hKey,
      sendDir: this.role === 'client' ? DIR_CLIENT_TO_HOST : DIR_HOST_TO_CLIENT,
      recvDir: this.role === 'client' ? DIR_HOST_TO_CLIENT : DIR_CLIENT_TO_HOST,
    });
  }
}

/** 端到端会话：方向分离密钥 + 严格递增计数器（无缺口、不复用），AEAD 失败即会话作废。 */
export class LinkSession {
  constructor({ sendKey, recvKey, sendDir, recvDir }) {
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendDir = sendDir;
    this.recvDir = recvDir;
    this.sendCounter = 0;
    this.recvCounter = 0;
  }

  encrypt(plaintext) {
    const counter = ++this.sendCounter;
    const nonce = nonceFor(this.sendDir, counter);
    const ciphertext = chacha20poly1305(this.sendKey, nonce).encrypt(checkPlain(plaintext));
    return { counter, ciphertext };
  }

  decrypt(ciphertext, counter) {
    if (!Number.isSafeInteger(counter) || counter !== this.recvCounter + 1) throw new Error('会话计数器不连续，疑似重放');
    const nonce = nonceFor(this.recvDir, counter);
    const plaintext = chacha20poly1305(this.recvKey, nonce).decrypt(ciphertext);
    this.recvCounter = counter;
    return plaintext;
  }
}

function nonceFor(dir, counter) {
  const nonce = new Uint8Array(NONCE_BYTES);
  nonce[0] = dir;
  new DataView(nonce.buffer).setBigUint64(4, BigInt(counter));
  return nonce;
}

function parseStep(step) {
  if (!(step instanceof Uint8Array) || step.byteLength < STEP_MIN_BYTES) throw new Error('握手密文形状无效');
  return { peerEph: step.slice(0, EPK_BYTES), ciphertext: step.slice(EPK_BYTES) };
}

function checkPlain(payload) {
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > MAX_SECURE_MESSAGE_BYTES) {
    throw new Error('加密载荷须为 1–' + MAX_SECURE_MESSAGE_BYTES + ' 字节');
  }
  return payload;
}

function priv32(value) {
  const bytes = value instanceof Uint8Array ? value : fromBase64Url(value);
  if (bytes.byteLength !== 32) throw new Error('X25519 私钥须为 32 字节');
  return bytes;
}

function concat(left, right) {
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left, 0);
  out.set(right, left.byteLength);
  return out;
}
