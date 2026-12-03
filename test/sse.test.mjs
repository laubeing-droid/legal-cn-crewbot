import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { hostname } from 'node:os';
import { startServer } from '../src/server.mjs';
import { openLedger } from '../src/ledger.mjs';
import { openEvents } from '../src/events.mjs';
import { openCrew } from '../src/crew/runtime.mjs';

const ownerToken = 'synthetic-local-owner-token-0123456789abcdef';
const pieces = ['甲'.repeat(2200), '乙'.repeat(2200), '丙'.repeat(2200), '合成流式回执完成'];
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
  // 本机合成上游：请求 stream:true 时回 SSE 增量，否则回普通 JSON。
  const upstream = createServer((req, res) => {
    let raw = '';
    req.on('data', part => { raw += part; });
    req.on('end', () => {
      const sent = JSON.parse(raw);
      if (sent.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        let i = 0;
        let timer;
        const push = () => {
          if (i < pieces.length) {
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: pieces[i++] } }] }) + '\n\n');
            timer = setTimeout(push, 15);
          } else {
            res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
            res.write('data: [DONE]\n\n');
            res.end();
          }
        };
        timer = setTimeout(push, 15);
        res.on('close', () => clearTimeout(timer));
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '合成非流式回执' } }] }));
      }
    });
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)); });
  const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1';
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-sse-'));
  let workSeq = 0;
  const crewModel = async ({ items }) => {
    if (items.some(i => i.kind === 'result')) return { text: '工作回执完成' };
    workSeq += 1;
    return { call: { id: 'w' + workSeq, name: 'create_file', args: { path: '产物-' + workSeq + '.txt', content: '产物内容：验收交付\n' } } };
  };
  const server = await startServer({
    dataDir, token: ownerToken, host: '127.0.0.1', port: 0, synthetic: true, crewModel,
    bots: [
      { id: 'chief', primary: true, name: '胖蹲', role: '总调度', backend: 'synthetic', notify: true, tools: ['create_file'] },
      { id: 'scribe', name: '文书', role: '写作', backend: 'api', model: 'synthetic-scribe', baseUrl: upstreamUrl, stream: true },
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
    return { status: response.status, headers: response.headers, raw, body: type.includes('application/json') ? JSON.parse(raw) : raw };
  };
  // SSE 客户端：解析 id/event/data 帧；注释行单独收集（`: seq N`、`: ping`）。
  const connect = (path, token = ownerToken) => {
    const controller = new AbortController();
    const frames = [];
    const comments = [];
    const ready = (async () => {
      const res = await fetch(new URL(path, server.url), {
        headers: token ? { authorization: 'Bearer ' + token } : {},
        signal: controller.signal,
      });
      if (!res.ok) return res;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const handle = block => {
        let frame = null;
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) { comments.push(line.slice(1).trim()); continue; }
          const m = /^(\w+):(.*)$/.exec(line);
          if (!m) continue;
          frame ??= {};
          frame[m[1]] = m[2];
        }
        if (frame && frame.event !== undefined) {
          frames.push({ seq: Number(frame.id), topic: frame.event, payload: JSON.parse(frame.data) });
        }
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
        } catch (e) {
          if (!controller.signal.aborted) throw e;
        }
      })();
      return res;
    })();
    const waitForFrame = async (predicate, label, ms = 12000) => until(() => frames.find(predicate), label, ms);
    return { ready, frames, comments, waitForFrame, close: () => controller.abort() };
  };
  const dmOf = async botId => {
    const state = await request('/api/state');
    ok(state);
    return state.body.rooms.find(room => room.kind === 'dm' && room.members[0] === botId).id;
  };
  const submitWork = async goal => {
    const made = await request('/api/work', { body: { botId: 'chief', goal, requestId: randomUUID() } });
    ok(made);
    return made.body;
  };
  return { request, connect, url: () => server.url, dmOf, submitWork };
}

test('SSE：Bearer 鉴权、since 校验、连接即推最新 seq；state 下发 hostname 与 notify', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(new URL('/api/events', f.url()))).status, 401, '无口令不得连接');
  assert.equal((await fetch(new URL('/api/events', f.url()), { headers: { authorization: 'Bearer bad-token-aaaaaaaaaaaa' } })).status, 401);
  assert.equal((await f.request('/api/events?since=abc')).status, 400);
  const stream = f.connect('/api/events');
  const res = await stream.ready;
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  await until(() => stream.comments.some(c => /^seq \d+$/.test(c)), '连接即推最新 seq 注释行');
  const state = await f.request('/api/state');
  ok(state);
  assert.equal(state.body.hostname, hostname(), 'state 下发本机 hostname');
  assert.equal(state.body.bots.find(b => b.id === 'chief').notify, true, '配置了 notify 的岗位下发 true');
  assert.equal(state.body.bots.find(b => b.id === 'scribe').notify, false, '未配置 notify 的岗位默认 false');
  await assert.rejects(() => startServer({
    dataDir: 'unused', token: ownerToken,
    bots: [{ id: 'chief', name: '胖蹲', backend: 'api', notify: 'yes' }],
  }), /notify/, 'notify 只能是布尔值');
  stream.close();
});

test('SSE：消息/流式增量/出箱事件按序推送，seq 严格连续', async t => {
  const f = await fixture(t);
  const stream = f.connect('/api/events');
  await stream.ready;
  const roomId = await f.dmOf('scribe');
  const sent = await f.request('/api/rooms/' + encodeURIComponent(roomId) + '/messages', { body: { text: '写一段验收稿', requestId: randomUUID() } });
  ok(sent);
  const taskId = sent.body.id;
  const assistant = await stream.waitForFrame(x => x.topic === 'message.created' && x.payload.role === 'assistant' && x.payload.taskId === taskId, '助手回执 message.created');
  const topics = new Set(stream.frames.map(x => x.topic));
  for (const topic of ['task.state', 'task.phase', 'task.delta', 'message.created', 'outbox.updated']) {
    assert.ok(topics.has(topic), '此流缺事件 topic：' + topic);
  }
  const deltas = stream.frames.filter(x => x.topic === 'task.delta' && x.payload.taskId === taskId).map(x => x.payload.delta);
  assert.ok(deltas.length >= 2, '流式增量应为多段，实际 ' + deltas.length + ' 段');
  assert.equal(deltas.join(''), assistant.payload.text, '增量拼接等于最终消息');
  const phases = stream.frames.filter(x => x.topic === 'task.phase' && x.payload.taskId === taskId).map(x => x.payload.phase);
  assert.ok(phases.includes('generating') && phases.includes('completed'), 'phase 生成中→完成：' + JSON.stringify(phases));
  const outbox = stream.frames.find(x => x.topic === 'outbox.updated');
  assert.equal(outbox.payload.taskId, taskId);
  assert.equal(outbox.payload.state, 'queued');
  // outbox 回执端点：{acked:true}/{read:true}，read 不降级，未知 id 404，空回执 400。
  const acked = await f.request('/api/outbox/' + encodeURIComponent(outbox.payload.id), { body: { acked: true } });
  ok(acked);
  assert.equal(acked.body.state, 'acked');
  await stream.waitForFrame(x => x.topic === 'outbox.updated' && x.payload.id === outbox.payload.id && x.payload.state === 'acked', 'outbox acked 事件');
  const read = await f.request('/api/outbox/' + encodeURIComponent(outbox.payload.id), { body: { read: true } });
  ok(read);
  assert.equal(read.body.state, 'read');
  await stream.waitForFrame(x => x.topic === 'outbox.updated' && x.payload.id === outbox.payload.id && x.payload.state === 'read', 'outbox read 事件');
  const downgrade = await f.request('/api/outbox/' + encodeURIComponent(outbox.payload.id), { body: { acked: true } });
  assert.equal(downgrade.body.state, 'read', '已读不被降级为已签收');
  assert.equal((await f.request('/api/outbox/' + encodeURIComponent(randomUUID()), { body: { acked: true } })).status, 404);
  assert.equal((await f.request('/api/outbox/' + encodeURIComponent(outbox.payload.id), { body: {} })).status, 400);
  const user = stream.frames.find(x => x.topic === 'message.created' && x.payload.role === 'user');
  assert.equal(user.payload.taskId, taskId);
  let prev = stream.frames[0].seq - 1;
  for (const frame of stream.frames) {
    assert.equal(frame.seq, prev + 1, 'seq 必须严格连续递增');
    prev = frame.seq;
  }
  stream.close();
});

test('SSE：审批请求与决定入流；常设授权走 API 增撤', async t => {
  const f = await fixture(t);
  const stream = f.connect('/api/events');
  await stream.ready;
  const job = await f.submitWork('写产物');
  const awaiting = await until(async () => {
    const task = await f.request('/api/work/' + encodeURIComponent(job.id));
    return task.body?.state === 'awaiting_approval' && task.body;
  }, '任务停在待审');
  const required = await stream.waitForFrame(x => x.topic === 'approval.required' && x.payload.taskId === job.id, 'approval.required 事件');
  assert.equal(required.payload.approvalId, awaiting.approval.approvalId);
  assert.equal(required.payload.name, 'create_file');
  const decidedHttp = await f.request('/api/work/' + encodeURIComponent(job.id) + '/approval', {
    body: { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true },
  });
  ok(decidedHttp);
  await until(async () => {
    const task = await f.request('/api/work/' + encodeURIComponent(job.id));
    return task.body?.state === 'completed' && task.body;
  }, '批准后任务完成');
  const decided = await stream.waitForFrame(x => x.topic === 'approval.decided' && x.payload.taskId === job.id, 'approval.decided 事件');
  assert.equal(decided.payload.allow, true);
  assert.equal(decided.payload.approvalId, awaiting.approval.approvalId);
  // 自动运行开关：开 → 免审批完成；关 → 回到逐次审批。
  const rosterOn = await f.request('/api/bots');
  const saved = await f.request('/api/bots', { body: { revision: rosterOn.body.revision, bot: { id: 'chief', auto_run: true }, requestId: 'sse-auto-on' } });
  ok(saved);
  const second = await f.submitWork('自动运行首单');
  const done = await until(async () => {
    const task = await f.request('/api/work/' + encodeURIComponent(second.id));
    return task.body?.state === 'completed' && task.body;
  }, '自动运行首单免审批完成');
  assert.equal(done.approval, null, '未进入待审');
  assert.equal(done.verification.state, 'artifact_verified');
  const rosterOff = await f.request('/api/bots');
  const closed = await f.request('/api/bots', { body: { revision: rosterOff.body.revision, bot: { id: 'chief', auto_run: false }, requestId: 'sse-auto-off' } });
  ok(closed);
  const third = await f.submitWork('关闭后一单');
  await until(async () => {
    const task = await f.request('/api/work/' + encodeURIComponent(third.id));
    return task.body?.state === 'awaiting_approval' && task.body;
  }, '关闭后回到逐次审批');
  stream.close();
});

test('SSE：群内 @所有人 点名全员（别名 @所有人/@all/@everyone）', async t => {
  const f = await fixture(t);
  const group = await f.request('/api/groups', { body: { name: '全员验收群', members: ['chief', 'scribe'] } });
  ok(group);
  for (const alias of ['@所有人', '@all', '@everyone']) {
    const sent = await f.request('/api/rooms/' + encodeURIComponent(group.body.id) + '/messages',
      { body: { text: alias + '：各自报一声', requestId: randomUUID() } });
    ok(sent);
    assert.deepEqual(sent.body.tasks.map(x => x.botId), ['chief', 'scribe'], alias + ' 点名全员');
  }
  const quoted = await f.request('/api/rooms/' + encodeURIComponent(group.body.id) + '/messages',
    { body: { text: '引用 @所有人：不当成触发', requestId: randomUUID() } });
  assert.equal(quoted.status, 202);
  assert.equal(quoted.body.tasks, undefined, '非开头的 @所有人 不当全员点名，走默认接话单任务');
  assert.ok(quoted.body.id, '默认接话只落一个任务');
});

test('SSE：15s 心跳注释行', async t => {
  const f = await fixture(t);
  const stream = f.connect('/api/events');
  await stream.ready;
  const start = Date.now();
  await until(() => stream.comments.includes('ping'), '15s 心跳注释', 20000);
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 13000 && elapsed < 20000, '心跳约 15s 一次，实际 ' + elapsed + 'ms');
  stream.close();
});

test('SSE：断线后按 since 补缺不丢事件', async t => {
  const f = await fixture(t);
  const first = f.connect('/api/events');
  await first.ready;
  await f.submitWork('断线前一件');
  await first.waitForFrame(x => x.topic === 'task.state' && x.payload.state === 'running', '首批事件推进');
  const lastSeen = first.frames.at(-1).seq;
  first.close();
  const missed = [];
  for (const goal of ['断线中二件', '断线中三件', '断线中四件']) {
    const job = await f.submitWork(goal);
    missed.push(job.id);
  }
  const second = f.connect('/api/events?since=' + lastSeen);
  await second.ready;
  await until(() => missed.every(id => second.frames.some(x => x.topic === 'task.state' && x.payload.taskId === id && x.payload.state === 'queued')),
    '断线期间的 queued 事件全部补发');
  assert.equal(second.frames[0].seq, lastSeen + 1, '补发从 since+1 开始，无缺口');
  let prev = second.frames[0].seq;
  for (const frame of second.frames) {
    assert.equal(frame.seq, prev, '补发与实时流衔接连续');
    prev += 1;
  }
  second.close();
});

test('事件总线：例程触发与协作终态（topic 完整性补齐）', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pangdun-bus-'));
  const dbPath = await openLedger({ dataDir: dir });
  await mkdir(join(dir, 'ws'), { recursive: true });
  const bus = openEvents({ dbPath });
  const seen = [];
  bus.subscribe(ev => seen.push(ev));
  const crew = openCrew({
    dbPath, root: join(dir, 'ws'), bots: [{ id: 'chief', name: '胖蹲', backend: 'synthetic' }],
    model: async () => ({ text: '完成' }), emit: bus.emit,
  });
  t.after(async () => { crew.close(); bus.close(); await rm(dir, { recursive: true, force: true }); });
  const job = crew.submit({ botId: 'chief', goal: '例行差事', requestId: 'routine:abc:123' });
  await until(() => seen.some(x => x.topic === 'routine.fired' && x.payload.routineId === 'abc' && x.payload.taskId === job.id), 'routine.fired 事件');
  const raw = new DatabaseSync(dbPath);
  try {
    raw.prepare("INSERT INTO crew_team(id,request,room,membership,plan,state,step,jobs,final,created) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run('team-x', 'team:team-x:0', 'group:x', 'a\u001fb', '[]', 'completed', 1, '[]',
        JSON.stringify({ status: 'completed', reason: '验收终态' }), new Date().toISOString());
  } finally { raw.close(); }
  const finalEvent = await until(() => seen.find(x => x.topic === 'team.final' && x.payload.teamId === 'team-x'), 'team.final 轮询补发', 4000);
  assert.equal(finalEvent.payload.state, 'completed');
  assert.equal(finalEvent.payload.roomId, 'group:x');
  // 保留最近 1 万条：超限删旧。
  for (let i = 0; i < 10050; i++) bus.emit('task.state', { n: i });
  const probe = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const count = probe.prepare('SELECT count(*) n FROM app_events').get().n;
    assert.ok(count <= 10000, '事件表至多保留 1 万条，实际 ' + count);
  } finally { probe.close(); }
});
