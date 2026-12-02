// CrewBot 加密中继：设备盘点（DeviceStore）。
// 存储格式这一设计点参照 DS-Bot link/ 的 store.ts（Apache-2.0）：
// devices.json 只存 deviceId → { role, identityKey, tokenHash=sha256(base64url), firstSeen, lastSeen }，
// 落盘走 .tmp 原子改名、文件权限 0600，令牌哈希用 timingSafeEqual 比对。
// 中继不存任何账号、会话或消息内容。
import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

export class LinkError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}

const MAX_DEVICES = 100_000;
const SAVE_DEBOUNCE_MS = 1000;

export class DeviceStore {
  constructor(file, { now = Date.now } = {}) {
    this.file = file;
    this.now = now;
    this.devices = new Map();
    this.saveTimer = undefined;
    if (file === undefined) return;
    let saved;
    try {
      saved = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return;
    }
    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) throw new Error('设备盘点文件形状无效');
    for (const [id, record] of Object.entries(saved)) {
      if (typeof id !== 'string' || typeof record?.identityKey !== 'string' || typeof record?.tokenHash !== 'string') {
        throw new Error('设备记录无效：' + id);
      }
      this.devices.set(id, { role: record.role === 'host' ? 'host' : 'client', identityKey: record.identityKey, tokenHash: record.tokenHash, firstSeen: record.firstSeen, lastSeen: record.lastSeen });
    }
  }

  get(deviceId) {
    return this.devices.get(deviceId);
  }

  /** 清理超过 maxAgeMs 没有露面的失效设备；被清设备下次 hello 可重新认领编号。 */
  prune(maxAgeMs, now = this.now()) {
    let removed = 0;
    for (const [id, record] of this.devices) {
      if (now - record.lastSeen > maxAgeMs) {
        this.devices.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.scheduleSave();
    return removed;
  }

  /** 首见即认领编号与令牌；再见须带来同一令牌，否则 AUTH_INVALID。 */
  admit(deviceId, role, identityKey, accessToken) {
    const tokenHash = sha256b64url(accessToken);
    const known = this.devices.get(deviceId);
    if (known) {
      if (known.role !== role || !sameText(known.identityKey, identityKey) || !sameHash(known.tokenHash, tokenHash)) {
        throw new LinkError('AUTH_INVALID', '设备编号已被其他身份或令牌认领');
      }
      known.lastSeen = this.now();
      this.scheduleSave();
      return known;
    }
    if (this.devices.size >= MAX_DEVICES) throw new LinkError('SERVER_FULL', '设备盘点已满');
    const record = { role, identityKey, tokenHash, firstSeen: this.now(), lastSeen: this.now() };
    this.devices.set(deviceId, record);
    this.scheduleSave();
    return record;
  }

  flush() {
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    if (this.file === undefined) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = this.file + '.tmp-' + Date.now();
    const payload = JSON.stringify(Object.fromEntries(this.devices), null, 2) + '\n';
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeAll(fd, payload);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(tmp, this.file);
    } catch (error) {
      unlinkSync(tmp);
      throw error;
    }
  }

  close() {
    this.flush();
  }

  scheduleSave() {
    if (this.file === undefined || this.saveTimer !== undefined) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      try {
        this.flush();
      } catch (error) {
        // 盘点落盘失败不能拖垮转发；下次改动会再试。
        console.error('[relay] 设备盘点落盘失败：' + error.message);
      }
    }, SAVE_DEBOUNCE_MS);
    this.saveTimer.unref();
  }
}

function writeAll(fd, text) {
  const bytes = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < bytes.byteLength) offset += writeSync(fd, bytes, offset);
}

function sha256b64url(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('base64url');
}

function sameText(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function sameHash(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
