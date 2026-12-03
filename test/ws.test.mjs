import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { accept, computeAccept } from '../src/crew/ws.mjs';

// ws.mjs 编解码回环：客户端方向用 Node 全局 WebSocket 连本机 ws.mjs 服务端
// （文本/二进制/关闭码），控制帧与分片用裸 socket 手搓掩码帧验证。

async function echoServer(t) {
  const server = createServer((req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket, head) => {
    const conn = accept({ req, socket, head, headers: { 'x-test': 'voice' } });
    if (!conn) return;
    conn.on('text', msg => conn.sendText('echo:' + msg));
    conn.on('binary', buf => conn.sendBinary(buf));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { url: 'ws://127.0.0.1:' + port, port };
}

const until = async (predicate, label, ms = 5000) => {
  const expiry = Date.now() + ms;
  do {
    const hit = predicate();
    if (hit) return hit;
    await sleep(10);
  } while (Date.now() < expiry);
  assert.fail('未观察到：' + label);
};

// 裸 socket 客户端：手写握手 + 掩码帧。
function maskFrame(opcode, payload, { fin = true } = {}) {
  const mask = randomBytes(4);
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  let header;
  if (body.length < 126) header = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | body.length]);
  else if (body.length < 65536) { header = Buffer.alloc(4); header[0] = (fin ? 0x80 : 0) | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(body.length, 2); }
  else { header = Buffer.alloc(10); header[0] = (fin ? 0x80 : 0) | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(body.length), 2); }
  return Buffer.concat([header, mask, body]);
}

async function rawClient(port) {
  const sock = connect(port, '127.0.0.1');
  await once(sock, 'connect');
  let acc = Buffer.alloc(0);
  sock.on('data', chunk => { acc = Buffer.concat([acc, chunk]); });
  const key = randomBytes(16).toString('base64');
  sock.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n');
  const head = await until(() => {
    const idx = acc.indexOf('\r\n\r\n');
    return idx >= 0 ? { text: acc.toString('utf8', 0, idx + 4), rest: acc.subarray(idx + 4) } : null;
  }, '裸 socket 未收到握手响应');
  assert.match(head.text, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.match(head.text, new RegExp('Sec-WebSocket-Accept: ' + computeAccept(key).replace(/[+]/g, '\\$&')));
  assert.match(head.text, /x-test: voice/);
  acc = Buffer.from(head.rest);
  const frames = [];
  const parse = () => {
    for (;;) {
      if (acc.length < 2) return;
      const fin = (acc[0] & 0x80) !== 0;
      const opcode = acc[0] & 0x0f;
      let len = acc[1] & 0x7f;
      let hlen = 2;
      if (len === 126) { if (acc.length < 4) return; len = acc.readUInt16BE(2); hlen = 4; }
      else if (len === 127) { if (acc.length < 10) return; len = Number(acc.readBigUInt64BE(2)); hlen = 10; }
      if (acc.length < hlen + len) return;
      frames.push({ fin, opcode, payload: Buffer.from(acc.subarray(hlen, hlen + len)) });
      acc = Buffer.from(acc.subarray(hlen + len));
    }
  };
  return { sock, frames, parse };
}

test('全局 WebSocket 文本回环（握手 Accept 正确）', async t => {
  const { url } = await echoServer(t);
  const ws = new WebSocket(url);
  const messages = [];
  const closed = new Promise(r => ws.addEventListener('close', r));
  ws.addEventListener('message', ev => { if (typeof ev.data === 'string') messages.push(ev.data); });
  await once(ws, 'open');
  ws.send('你好 CrewBot');
  ws.send('second');
  await until(() => messages.length === 2, '文本回声');
  assert.equal(messages[0], 'echo:你好 CrewBot');
  assert.equal(messages[1], 'echo:second');
  ws.close(1000);
  await closed;
});

test('全局 WebSocket 二进制回环', async t => {
  const { url } = await echoServer(t);
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const blobs = [];
  ws.addEventListener('message', ev => { if (typeof ev.data !== 'string') blobs.push(Buffer.from(new Uint8Array(ev.data))); });
  await once(ws, 'open');
  const pcm = Buffer.alloc(640);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(((i * 7919) % 30000) - 15000, i);
  ws.send(pcm);
  await until(() => blobs.length === 1, '二进制回声');
  assert.ok(blobs[0].equals(pcm));
  ws.close();
});

test('关闭码回传（客户端 close(3001) 原样回给客户端）', async t => {
  const { url } = await echoServer(t);
  const ws = new WebSocket(url);
  const closed = new Promise(r => ws.addEventListener('close', r));
  await once(ws, 'open');
  ws.close(3001, 'bye'); // 规范口径：close() 只收 1000 与 3000–4999
  const ev = await closed;
  assert.equal(ev.code, 3001);
});

test('裸 socket：分片文本消息重组后回声', async t => {
  const { port } = await echoServer(t);
  const raw = await rawClient(port);
  const whole = '分片-' + randomUUID();
  const body = Buffer.from(whole, 'utf8');
  const mid = 3;
  raw.sock.write(maskFrame(0x1, body.subarray(0, mid), { fin: false }));
  raw.sock.write(maskFrame(0x0, body.subarray(mid), { fin: true }));
  await until(() => { raw.parse(); return raw.frames.some(f => f.opcode === 0x1); }, '重组回声', 5000);
  raw.parse();
  const frame = raw.frames.find(f => f.opcode === 0x1);
  assert.equal(frame.payload.toString('utf8'), 'echo:' + whole);
  raw.sock.destroy();
});

test('裸 socket：ping 收到 pong（服务端帧不掩码）', async t => {
  const { port } = await echoServer(t);
  const raw = await rawClient(port);
  raw.sock.write(maskFrame(0x9, Buffer.from('hb')));
  await until(() => { raw.parse(); return raw.frames.some(f => f.opcode === 0xa); }, 'pong', 5000);
  const pong = raw.frames.find(f => f.opcode === 0xa);
  assert.equal(pong.payload.toString('utf8'), 'hb');
  raw.sock.destroy();
});

test('裸 socket：声明超长单帧按 1009 关闭', async t => {
  const { port } = await echoServer(t);
  const raw = await rawClient(port);
  const header = Buffer.alloc(10);
  header[0] = 0x81; header[1] = 0x7f; // 无掩码（服务端方向本就不掩码），127=64 位扩展长度
  header.writeBigUInt64BE(64n * 1024n * 1024n + 1n, 2); // 超过 8MiB 上限
  raw.sock.write(header);
  await until(() => { raw.parse(); return raw.frames.some(f => f.opcode === 0x8); }, 'close 1009', 5000);
  const close = raw.frames.find(f => f.opcode === 0x8);
  assert.equal(close.payload.readUInt16BE(0), 1009);
  raw.sock.destroy();
});

test('裸 socket：孤 continuation 帧按 1002 关闭', async t => {
  const { port } = await echoServer(t);
  const raw = await rawClient(port);
  raw.sock.write(maskFrame(0x0, Buffer.from('x')));
  await until(() => { raw.parse(); return raw.frames.some(f => f.opcode === 0x8); }, 'close 1002', 5000);
  const close = raw.frames.find(f => f.opcode === 0x8);
  assert.equal(close.payload.readUInt16BE(0), 1002);
  raw.sock.destroy();
});
