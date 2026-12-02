// CrewBot 加密中继：一次性配对码流程（主机侧）。
// 设计要点（单一开放配对码、限时、错 5 次即关、配对码只在加密握手明文里出现、
// 主机信任设备表）参照 DS-Bot link/ 的 pairing.ts（Apache-2.0）；实现自写，未拷其代码。
import { timingSafeEqual } from 'node:crypto';
import { deviceIdFor, randomToken } from './keys.mjs';

const PAIRING_SCHEME = 'crewbot:';
const MAX_NAME_CHARS = 64;
const MAX_CODE_CHARS = 128;
const MAX_MISSES = 5;
const DEFAULT_TTL_MS = 5 * 60_000;

// 主机给手机扫码用的配对码内容（URI）。手机拿它得到中继地址、主机编号与身份公钥、
// 一次性码；码本身随后只出现在端到端加密的握手明文里，中继读不到。
export function pairingUri({ server, hostDeviceId, hostKey, code, name }) {
  if (!/^wss?:\/\//.test(server)) throw new Error('配对码里的中继地址须为 ws(s)://');
  if (deviceIdFor(hostKey) !== hostDeviceId) throw new Error('主机编号与公钥不配套');
  const query = new URLSearchParams({ v: '1', server, host: hostDeviceId, key: hostKey, code, name: name.slice(0, MAX_NAME_CHARS) });
  return `${PAIRING_SCHEME}//pair?${query}`;
}

export function parsePairingUri(uri) {
  let url;
  try { url = new URL(uri); } catch { throw new Error('配对码不是合法 URI'); }
  if (url.protocol !== PAIRING_SCHEME || url.host !== 'pair' || url.searchParams.get('v') !== '1') {
    throw new Error('不是 CrewBot 的配对码');
  }
  const field = name => {
    const value = url.searchParams.get(name);
    if (!value) throw new Error('配对码缺少字段：' + name);
    return value;
  };
  const server = field('server');
  if (!/^wss?:\/\//.test(server)) throw new Error('配对码里的中继地址无效');
  const hostKey = field('key');
  const hostDeviceId = field('host');
  if (deviceIdFor(hostKey) !== hostDeviceId) throw new Error('配对码的主机编号与公钥不配套');
  return { server, hostDeviceId, hostKey, code: field('code'), name: (url.searchParams.get('name') ?? '').slice(0, MAX_NAME_CHARS) };
}

export function checkHandshakeHello(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('握手明文形状无效');
  const hello = {};
  if (value.name !== undefined) {
    if (typeof value.name !== 'string' || value.name.length === 0 || value.name.length > MAX_NAME_CHARS) throw new Error('设备名无效');
    hello.name = value.name;
  }
  if (value.pairingCode !== undefined) {
    if (typeof value.pairingCode !== 'string' || value.pairingCode.length === 0 || value.pairingCode.length > MAX_CODE_CHARS) {
      throw new Error('配对码无效');
    }
    hello.pairingCode = value.pairingCode;
  }
  return hello;
}

/**
 * 主机的信任设备表与那枚可开放的一次性配对码。
 * 已配对设备凭「编号+身份公钥」通过；新设备必须持开放中的配对码，且码只在加密
 * 握手明文里比对（constant-time），中继全程看不到。
 */
export class HostPairing {
  constructor({ devices = [], now = Date.now } = {}) {
    this.devices = new Map();
    for (const device of devices) {
      if (typeof device?.deviceId !== 'string' || typeof device?.identityKey !== 'string') throw new Error('设备记录无效');
      this.devices.set(device.deviceId, { ...device });
    }
    this.pairing = undefined;
    this.now = now;
  }

  list() {
    return [...this.devices.values()].map(d => ({ ...d }));
  }

  find(deviceId) {
    const device = this.devices.get(deviceId);
    return device ? { ...device } : undefined;
  }

  openPairing(ttlMs = DEFAULT_TTL_MS) {
    this.pairing = { code: randomToken(18), expiresAt: this.now() + ttlMs, misses: 0 };
    return { code: this.pairing.code, expiresAt: this.pairing.expiresAt };
  }

  closePairing() {
    this.pairing = undefined;
  }

  pairingOpen() {
    if (this.pairing && this.now() >= this.pairing.expiresAt) this.pairing = undefined;
    return this.pairing !== undefined;
  }

  revoke(deviceId) {
    return this.devices.delete(deviceId);
  }

  /** 握手明文核验：已配对则只核对公钥；新设备须持开放中的码；码错 5 次关闭。 */
  authorize(deviceId, identityKey, hello) {
    const known = this.devices.get(deviceId);
    if (known) {
      if (!sameText(known.identityKey, identityKey)) throw new Error('身份公钥与已配对记录不符');
      return known;
    }
    if (!hello.pairingCode || !this.pairingOpen()) throw new Error('设备未配对且配对码未开放');
    const pairing = this.pairing;
    if (!sameText(hello.pairingCode, pairing.code)) {
      pairing.misses += 1;
      if (pairing.misses >= MAX_MISSES) this.pairing = undefined;
      throw new Error('配对码不匹配');
    }
    this.pairing = undefined;
    const device = { deviceId, identityKey, name: hello.name ?? '', pairedAt: this.now() };
    this.devices.set(deviceId, device);
    return device;
  }
}

function sameText(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
