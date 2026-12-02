// CrewBot 加密中继：身份密钥与设备编号。
// 设计要点参照 DS-Bot link/（Apache-2.0）的密钥/编号方案；本实现全部自写，未拷其代码。
import { x25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';

const B64URL_RE = /^[A-Za-z0-9_-]+$/;

export function toBase64Url(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

export function fromBase64Url(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 === 1 || !B64URL_RE.test(value)) {
    throw new Error('base64url 字符串无效');
  }
  return Uint8Array.from(Buffer.from(value, 'base64url'));
}

// X25519 身份密钥对；base64url 字符串形态，便于落盘与在帧里传递。
export function generateIdentity() {
  const privateKey = x25519.utils.randomPrivateKey();
  return { privateKey: toBase64Url(privateKey), publicKey: toBase64Url(x25519.getPublicKey(privateKey)) };
}

export function identityPublicFromPrivate(privateKeyB64) {
  const priv = requireKeyBytes(privateKeyB64);
  return toBase64Url(x25519.getPublicKey(priv));
}

// 设备编号由身份公钥推导：base64url(sha256(pub)[:16])。中继据此核对「编号与密钥同源」。
export function deviceIdFor(publicKeyB64) {
  const pub = requireKeyBytes(publicKeyB64);
  return toBase64Url(sha256(pub).slice(0, 16));
}

export function randomToken(bytes = 32) {
  return toBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(bytes)));
}

export function x25519SharedSecret(privateKeyB64, peerPublicKeyB64) {
  return x25519.getSharedSecret(requireKeyBytes(privateKeyB64), requireKeyBytes(peerPublicKeyB64));
}

function requireKeyBytes(value) {
  const bytes = typeof value === 'string' ? fromBase64Url(value) : value;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== 32) throw new Error('X25519 密钥须为 32 字节');
  return bytes;
}
