import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../src/server.mjs';
import { openLedger } from '../src/ledger.mjs';

const ownerToken = 'outbox-ledger-local-owner-token-0123456789abcdef';
const until = async (predicate, label, ms = 10000) => {
  const expiry = Date.now() + ms;
  do {
    const hit = await predicate();
    if (hit) return hit;
    await sleep(20);
  } while (Date.now() < expiry);
  assert.fail('未观察到：' + label);
};
const ok = res => assert.ok(res.status >= 200 && res.status < 300, JSON.stringify(res.body ?? res.raw));

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-outbox-'));
  const server = await startServer({
    dataDir, token: ownerToken, host: '127.0.0.1', port: 0, synthetic: true,
    bots: [
      { id: 'chief', primary: true, name: '胖蹲', role: '总调度', backend: 'synthetic' },
      { id: 'scribe', name: '文书', role: '写作', backend: 'synthetic' },
    ],
  });
  t.after(async () => { await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const request = async (path, { body, token = ownerToken, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const response = await fetch(new URL(path, server.url), {
      method,
      headers: {
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
      redirect: 'manual',
    });
    const raw = await response.text();
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, raw, body: type.includes('application/json') ? JSON.parse(raw) : raw };
  };
  // 直接查账（不问进程自己说）：outbox 行现势。
  const outboxRows = async () => {
    const db = new DatabaseSync(join(dataDir, 'pangdun.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT rowid AS seq, * FROM message_outbox ORDER BY rowid').all(); }
    finally { db.close(); }
  };
  const connect = (path, token = ownerToken) => {
    const controller = new AbortController();
    const frames = [];
    const ready = (async () => {
      const res = await fetch(new URL(path, server.url), { headers: token ? { authorization: 'Bearer ' + token } : {}, signal: controller.signal });
      if (!res.ok) return res;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const handle = block => {
        let frame = null;
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          const m = /^(\w+):(.*)$/.exec(line);
          if (!m) continue;
          frame ??= {};
          frame[m[1]] = m[2];
        }
        if (frame && frame.event !== undefined) frames.push({ seq: Number(frame.id), topic: frame.event, payload: JSON.parse(frame.data) });
      };
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let index;
            while ((index = buffer.indexOf('\n\n')) >= 0) { handle(buffer.slice(0, index)); buffer = buffer.slice(index + 2); }
          }
          if (buffer) handle(buffer);
        } catch (e) { if (!controller.signal.aborted) throw e; }
      })();
      return res;
    })();
    const waitForFrame = async (predicate, label, ms = 12000) => until(() => frames.find(predicate), label, ms);
    return { ready, frames, waitForFrame, close: () => controller.abort() };
  };
  const dmOf = async botId => {
    const state = await request('/api/state');
    ok(state);
    return state.body.rooms.find(room => room.kind === 'dm' && room.members[0] === botId).id;
  };
  return { request, connect, dmOf, outboxRows, dataDir };
}

test('B6 四步状态机迁移完整：新库四态齐备、非法态拒收', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pangdun-outbox-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = await openLedger({ dataDir: dir });
  const db = new DatabaseSync(dbPath);
  try {
    // W1 建表即含四态 CHECK；升级/迁移不缩水：queued/sent/acked/read 全部可落。
    for (const state of ['queued', 'sent', 'acked', 'read']) {
      db.prepare(`INSERT INTO message_outbox(id,room_id,from_bot,body_hash,nonce,task_id,state,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)`)
        .run('probe-' + state, 'dm:x', 'user', 'ab'.repeat(32), 'n-' + state, null, state, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
    }
    const states = db.prepare('SELECT state FROM message_outbox ORDER BY rowid').all().map(r => r.state);
    assert.deepEqual(states, ['queued', 'sent', 'acked', 'read'], '四态齐备且有序');
    assert.throws(() => db.prepare(`INSERT INTO message_outbox(id,room_id,from_bot,body_hash,nonce,task_id,state,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .run('probe-bad', 'dm:x', 'user', 'ab'.repeat(32), 'n-bad', null, 'preparing', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
      /CHECK/, '四态之外的 state 拒收');
    // 重复建账（老库升级再开）不破坏既有行。
    await openLedger({ dataDir: dir });
    assert.equal(db.prepare('SELECT count(*) n FROM message_outbox').get().n, 4, '重开账本不重不删');
  } finally { db.close(); }
});

test('B6 发送四步账：提交落 queued、202 置 sent、回声 acked、展开 read；同编号重发不新增行', async t => {
  const f = await fixture(t);
  const stream = f.connect('/api/events');
  await stream.ready;
  const roomId = await f.dmOf('chief');
  const requestId = 'probe-' + randomUUID();
  const sent = await f.request('/api/rooms/' + encodeURIComponent(roomId) + '/messages', { body: { text: '四步账验收', requestId } });
  ok(sent);
  assert.equal(sent.status, 202);
  assert.ok(sent.body.outboxId, '202 返回发送账编号');
  const outboxId = sent.body.outboxId;
  // 第二步在 202 返回时置 sent（直接查账）。
  let row = (await f.outboxRows()).find(r => r.id === outboxId);
  assert.equal(row.state, 'sent', '202 返回即 sent');
  assert.equal(row.from_bot, 'user');
  assert.equal(row.task_id, sent.body.id);
  // 事件流：queued → sent 两帧齐备，先于助手回执。
  await stream.waitForFrame(x => x.topic === 'outbox.updated' && x.payload.id === outboxId && x.payload.state === 'queued', 'outbox queued 帧');
  await stream.waitForFrame(x => x.topic === 'outbox.updated' && x.payload.id === outboxId && x.payload.state === 'sent', 'outbox sent 帧');
  // 第三步：SSE 回声（自己那条 user 消息经事件流回来）→ 手机回执 acked。
  const echo = await stream.waitForFrame(x => x.topic === 'message.created' && x.payload.role === 'user' && x.payload.taskId === sent.body.id, 'user 回声帧');
  assert.equal(echo.payload.text, '四步账验收');
  const acked = await f.request('/api/outbox/' + encodeURIComponent(outboxId), { body: { acked: true } });
  ok(acked);
  assert.equal(acked.body.state, 'acked');
  // 第四步：会话展开 → read；read 蕴含 acked 不降级。
  const read = await f.request('/api/outbox/' + encodeURIComponent(outboxId), { body: { read: true } });
  ok(read);
  assert.equal(read.body.state, 'read');
  await stream.waitForFrame(x => x.topic === 'outbox.updated' && x.payload.id === outboxId && x.payload.state === 'read', 'outbox read 帧');
  const downgrade = await f.request('/api/outbox/' + encodeURIComponent(outboxId), { body: { acked: true } });
  assert.equal(downgrade.body.state, 'read', '已读不降级为已签收');
  // 同编号重发：不新增行、不换账号、不降状态。
  const again = await f.request('/api/rooms/' + encodeURIComponent(roomId) + '/messages', { body: { text: '四步账验收', requestId } });
  ok(again);
  assert.equal(again.status, 202);
  assert.equal(again.body.id, sent.body.id, '同编号返回原工单');
  assert.equal(again.body.outboxId, outboxId, '同编号返回原发送账行');
  const rows = await f.outboxRows();
  assert.equal(rows.filter(r => r.from_bot === 'user').length, 1, '用户发送账只有一行');
  assert.equal(rows.find(r => r.id === outboxId).state, 'read', '重发不降状态');
  stream.close();
});

test('B6 GET /api/outbox?room=&since=：按 rowid 游标补缺、参数校验', async t => {
  const f = await fixture(t);
  const dmChief = await f.dmOf('chief');
  const dmScribe = await f.dmOf('scribe');
  const first = await f.request('/api/rooms/' + encodeURIComponent(dmChief) + '/messages', { body: { text: '游标一', requestId: 'probe-' + randomUUID() } });
  ok(first);
  const second = await f.request('/api/rooms/' + encodeURIComponent(dmChief) + '/messages', { body: { text: '游标二', requestId: 'probe-' + randomUUID() } });
  ok(second);
  await f.request('/api/rooms/' + encodeURIComponent(dmScribe) + '/messages', { body: { text: '别会话', requestId: 'probe-' + randomUUID() } });
  const all = await f.request('/api/outbox?room=' + encodeURIComponent(dmChief));
  ok(all);
  assert.ok(Array.isArray(all.body.rows) && all.body.rows.length >= 2, '列出本会话发送账');
  const seqs = all.body.rows.map(r => r.seq);
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs, 'rowid 游标严格递增');
  for (const r of all.body.rows) {
    assert.equal(r.roomId, dmChief, '只含本会话行');
    for (const key of ['seq', 'id', 'roomId', 'fromBot', 'taskId', 'state', 'createdAt', 'updatedAt']) assert.ok(key in r, '行字段齐备：' + key);
  }
  assert.ok(all.body.rows.some(r => r.fromBot === 'user'), '用户发送即落账');
  assert.ok(all.body.rows.every(r => r.roomId === dmChief), '只含本会话行');
  const since = await f.request('/api/outbox?room=' + encodeURIComponent(dmChief) + '&since=' + seqs[0]);
  ok(since);
  assert.equal(since.body.rows[0].seq, seqs[1], 'since 之后从下一行补缺');
  assert.equal((await f.request('/api/outbox')).status, 400, '缺 room 拒绝');
  assert.equal((await f.request('/api/outbox?room=group%3A不存在')).status, 404, '未知会话 404');
  assert.equal((await f.request('/api/outbox?room=' + encodeURIComponent(dmChief) + '&since=abc')).status, 400, 'since 非整数拒绝');
});

test('B6 客户端四步账落点（静态断言）：四态持久化、未送达、同编号重发、超时阈值', async () => {
  const app = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  for (const marker of ['prepared', 'queued', 'sent', 'delivered', 'unsent', '未送达', '重发']) {
    assert.ok(app.includes(marker), 'app.js 含四步账标记：' + marker);
  }
  assert.match(app, /pangdun-pending/, '四步账落 localStorage（沿用 D2 键名）');
  assert.match(app, /pangdun-read-cursor/, '已读游标落 localStorage');
  assert.match(app, /30000/, '30 秒未 sent 标未送达阈值');
  assert.match(app, /previous\.requestId|previous \? previous\.requestId/, '重发沿用同一请求编号');
  assert.match(app, /\/api\/outbox\?room=/, '断线回来按游标补缺对账');
  const css = await readFile(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /dot-unsent/, '未送达红点样式');
  assert.match(css, /dot-sent/, '已发出状态点样式');
  // B4 手机窄屏：会话内审批卡、交办（点名/转交）、产物下载可达；「哪台电脑」等字段不折断。
  assert.match(css, /@media\(max-width:685px\)\{[\s\S]*?\.approval-card[\s\S]*?\.routing[\s\S]*?\.artifact-links[\s\S]*?\}/, '窄屏块覆盖审批卡/交办/产物下载');
  assert.match(css, /\.work-key-value\{grid-template-columns:4\.6rem minmax\(0,1fr\)/, '字段表两列收窄、值列可断行');
  const index = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(index, /id="pending"/, '本地未落账气泡容器');
});
