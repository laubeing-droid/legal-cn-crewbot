import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

// RFC6455 服务端最小实现（零依赖）：握手 Accept、掩码帧解析（text/binary/ping/pong/close）、
// 服务端帧发送、分片重组、控制帧约束。只覆盖 CrewBot 语音通道需要的子集：
// 客户端帧必须可解（掩码位有则解，无则按原样容忍——浏览器与 Node 全局客户端都会掩码）；
// 服务端帧一律不掩码。消息总长上限 8 MiB，超出按 1009 关闭（外边界防御）。

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 8 * 1024 * 1024;

export const computeAccept = key => createHash('sha1').update(key + GUID).digest('base64');

// 完成握手并返回连接包装；握手不合法时按 HTTP 400 回掉并返回 null。
export function accept({ req, socket, head, headers = {} }) {
  const key = req.headers['sec-websocket-key'];
  if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !key || req.headers['sec-websocket-version'] !== '13') {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Accept: ' + computeAccept(key)];
  for (const [k, v] of Object.entries(headers)) lines.push(k + ': ' + v);
  socket.write(lines.join('\r\n') + '\r\n\r\n');
  return new WsConn(socket, head);
}

const OPCODE = { cont: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa };

export class WsConn extends EventEmitter {
  constructor(socket, head) {
    super();
    this.socket = socket;
    this._buf = head && head.length ? Buffer.from(head) : null;
    this._message = null; // {opcode, chunks, size}
    this._closed = false; // 本端已发 close 或 socket 已死
    this._peerClosed = false;
    this._closeCode = null;
    socket.on('data', chunk => this._feed(chunk));
    socket.on('error', () => this._die(1006, 'socket error'));
    // 对端半关（FIN）：本端已发起关闭则直接拆链，否则按异常断开收尾。
    // 不处理会让升级后的 socket 半开挂着，http server.close 永远等不到连接归零。
    socket.on('end', () => { if (this._closed) this.socket.destroy(); else this._die(1006, 'peer half-closed'); });
    socket.on('close', () => this._die(1006, 'socket closed'));
    socket.setNoDelay(true);
  }
  sendText(text) { this._sendFrame(OPCODE.text, Buffer.from(String(text), 'utf8')); }
  sendBinary(buf) { this._sendFrame(OPCODE.binary, buf); }
  ping(data = Buffer.alloc(0)) {
    if (data.length > 125) throw new Error('ping 载荷超 125 字节');
    this._sendFrame(OPCODE.ping, data);
  }
  // 主动关闭：发 close 帧后 end；5 秒内对端不回 close 则强拆。
  close(code = 1000, reason = '') {
    if (this._closed) return;
    this._sendFrame(OPCODE.close, closePayload(code, reason));
    this._closed = true;
    this._closeCode ??= code; // 本端主动关闭：对端若只回 FIN 不回 close 帧，也按本端语义报码
    this.socket.end();
    const killer = setTimeout(() => this.socket.destroy(), 5000);
    killer.unref();
    this.socket.once('close', () => clearTimeout(killer));
  }
  _die(code, why) {
    if (this._peerClosed && this._closeCode !== null) return this._finish();
    this._closeCode = code;
    this._finish(why);
  }
  _finish(why) {
    if (this._finished) return;
    this._finished = true;
    this._closed = true;
    try { this.socket.destroy(); } catch {}
    this.emit('close', this._closeCode ?? 1006, why ?? '');
  }
  _sendFrame(opcode, payload) {
    if (this._closed || this.socket.destroyed) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([header, payload]));
    return true;
  }
  _feed(chunk) {
    this._buf = this._buf ? Buffer.concat([this._buf, chunk]) : Buffer.from(chunk);
    for (;;) {
      let frame;
      try { frame = this._readFrame(); } catch (e) { this._protocolError('帧解析失败：' + (e?.message ?? e)); return; }
      if (!frame) break;
      if (frame.oversize) { this._oversize(); return; }
      if (!this._handleFrame(frame)) return;
    }
  }
  _readFrame() {
    const buf = this._buf;
    if (!buf || buf.length < 2) return null;
    const fin = (buf[0] & 0x80) !== 0;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let len = buf[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) return null;
      len = buf.readUInt16BE(2); offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) return null;
      len = Number(buf.readBigUInt64BE(2)); offset = 10;
    }
    if (len > MAX_MESSAGE) return { oversize: true };
    const maskAt = offset;
    if (masked) offset += 4;
    if (buf.length < offset + len) return null;
    let payload = Buffer.from(buf.subarray(offset, offset + len));
    if (masked) {
      const key = buf.subarray(maskAt, maskAt + 4);
      for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
    }
    this._buf = buf.length === offset + len ? null : Buffer.from(buf.subarray(offset + len));
    return { fin, opcode, payload };
  }
  // 返回 false 表示连接已终止，停止解析。
  _handleFrame({ fin, opcode, payload }) {
    if (opcode >= 0x8) { // 控制帧：必须 FIN 且 ≤125 字节，不允许分片
      if (!fin || payload.length > 125) return this._protocolError('控制帧格式违规');
      if (opcode === OPCODE.close) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        if (!this._closed) { this._sendFrame(OPCODE.close, closePayload(Number.isFinite(code) && code !== 1005 ? code : 1000, '')); this._closed = true; this.socket.end(); }
        this._peerClosed = true;
        this._closeCode = Number.isFinite(code) ? code : 1005;
        this._finish();
        return false;
      }
      if (opcode === OPCODE.ping) { this._sendFrame(OPCODE.pong, payload); this.emit('ping', payload); return true; }
      if (opcode === OPCODE.pong) { this.emit('pong', payload); return true; }
      return this._protocolError('未知控制帧');
    }
    if (opcode === OPCODE.cont) {
      if (!this._message) return this._protocolError('unexpected continuation');
      this._message.chunks.push(payload);
      this._message.size += payload.length;
      if (this._message.size > MAX_MESSAGE) return this._oversize();
      if (fin) return this._emitMessage(), true;
      return true;
    }
    if (opcode !== OPCODE.text && opcode !== OPCODE.binary) return this._protocolError('未知数据帧');
    if (this._message) return this._protocolError('分片期间出现新数据帧');
    if (!fin) {
      this._message = { opcode, chunks: [payload], size: payload.length };
      return true;
    }
    this._emitOne(opcode, payload);
    return true;
  }
  _emitMessage() {
    const { opcode, chunks } = this._message;
    this._message = null;
    this._emitOne(opcode, chunks.length === 1 ? chunks[0] : Buffer.concat(chunks));
  }
  _emitOne(opcode, payload) {
    if (opcode === OPCODE.text) this.emit('text', payload.toString('utf8'));
    else this.emit('binary', payload);
  }
  _oversize() { this.close(1009, 'message too large'); this._finish('oversize'); return false; }
  _protocolError(why) { this.close(1002, why.slice(0, 100)); this._finish(why); return false; }
}

function closePayload(code, reason) {
  const body = Buffer.from(String(reason).slice(0, 123), 'utf8');
  const out = Buffer.alloc(2 + body.length);
  out.writeUInt16BE(code & 0xffff, 0);
  body.copy(out, 2);
  return out;
}
