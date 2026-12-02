import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from '../src/server.mjs';

const ownerToken = 'metrics-local-owner-token-0123456789abcdef';
const bots = [
  { id: 'chief', primary: true, name: '胖蹲', backend: 'api' },
  { id: 'math', name: '数学', backend: 'api' },
];

test('GET /api/metrics：按 Bot 聚合用量/耗时/失败/blocked/卡步与聊天计数，且与明细一致', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-metrics-'));
  const server = await startServer({ dataDir, token: ownerToken, bots, host: '127.0.0.1', port: 0, run: async () => '合成回执' });
  let db = null;
  t.after(async () => { try { db?.close(); } catch {} await server.close(); await rm(dataDir, { recursive: true, force: true }); });

  // 明细注入：绕过运行时直接落已知 crew_events / tickets 行，作为聚合口径的基准明细。
  db = new DatabaseSync(join(dataDir, 'pangdun.sqlite'), { timeout: 5000 });
  db.exec('PRAGMA busy_timeout=5000;');
  const stamp = new Date().toISOString();
  const putTicket = db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,room_id,goal,state,block_reason,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`);
  putTicket.run('w-chief-1', 'req-w1', 'work', 'chief', null, '盘点合同目录', 'completed', null, stamp, stamp);
  putTicket.run('w-chief-2', 'req-w2', 'work', 'chief', null, '起草函件', 'failed', null, stamp, stamp);
  putTicket.run('w-chief-3', 'req-w3', 'work', 'chief', null, '改写存档', 'blocked', 'mutation_uncertain', stamp, stamp);
  putTicket.run('w-math-1', 'req-m1', 'work', 'math', null, '核对数字', 'blocked', 'approval_missing', stamp, stamp);
  putTicket.run('c-chief-1', 'req-c1', 'chat', 'chief', 'dm:chief', '问一下', 'completed', null, stamp, stamp);
  putTicket.run('c-chief-2', 'req-c2', 'chat', 'chief', 'dm:chief', '再问', 'queued', null, stamp, stamp);
  putTicket.run('c-math-1', 'req-m3', 'chat', 'math', 'dm:math', '算一笔', 'failed', null, stamp, stamp);
  const putEvent = db.prepare('INSERT INTO crew_events(seq,task_id,bot_id,time,event,payload,prev,hash) VALUES(?,?,?,?,?,?,?,?)');
  const ev = (seq, taskId, botId, event, payload) => putEvent.run(seq, taskId, botId, stamp, event, JSON.stringify(payload), '0'.repeat(64), 'hash-' + seq);
  ev(1, 'w-chief-1', 'chief', 'model.responded', { usage: { input: 100, output: 40 } });
  ev(2, 'w-chief-1', 'chief', 'model.responded', { usage: { input: 60, output: 20 } });
  ev(3, 'w-chief-1', 'chief', 'tool.result', { elapsedMs: 100 });
  ev(4, 'w-chief-1', 'chief', 'tool.result', { elapsedMs: 300 });
  ev(5, 'w-chief-2', 'chief', 'task.failed', {});
  ev(6, 'w-math-1', 'math', 'model.responded', { usage: { input: 10, output: 5 } });
  ev(7, 'w-math-1', 'math', 'tool.result', { elapsedMs: 200 });
  ev(8, 'w-math-1', 'math', 'task.blocked', { reason: 'approval_missing' });

  const response = await fetch(new URL('/api/metrics', server.url), { headers: { authorization: 'Bearer ' + ownerToken } });
  assert.equal(response.status, 200);
  const data = await response.json();

  // 与明细一致：从明细行独立重算期望值，再与 API 聚合对账。
  const expect = {};
  for (const row of db.prepare('SELECT bot_id,event,payload FROM crew_events').all()) {
    const payload = JSON.parse(row.payload);
    const b = expect[row.bot_id] ??= { input: 0, output: 0, elapsed: [], failures: 0, blocked: 0 };
    if (row.event === 'model.responded' && payload.usage) { b.input += payload.usage.input; b.output += payload.usage.output; }
    if (row.event === 'tool.result' && Number.isFinite(payload.elapsedMs)) b.elapsed.push(payload.elapsedMs);
    if (row.event === 'task.failed') b.failures++;
    if (row.event === 'task.blocked') b.blocked++;
  }
  const byBot = Object.fromEntries(data.bots.map(b => [b.botId, b]));
  assert.deepEqual(new Set(data.bots.map(b => b.botId)), new Set(['chief', 'math']), '聚合按事件与工单涉及的全部 Bot');
  for (const [botId, exp] of Object.entries(expect)) {
    const got = byBot[botId];
    assert.equal(got.tokens.input, exp.input, botId + ' token 输入合计');
    assert.equal(got.tokens.output, exp.output, botId + ' token 输出合计');
    assert.equal(got.elapsedMs.toolResults, exp.elapsed.length, botId + ' 工具回执条数');
    assert.equal(got.elapsedMs.max, Math.max(...exp.elapsed), botId + ' 最大 elapsedMs');
    assert.equal(got.elapsedMs.avg, exp.elapsed.reduce((a, b) => a + b, 0) / exp.elapsed.length, botId + ' 平均 elapsedMs');
    assert.equal(got.failures, exp.failures, botId + ' 失败计数');
    assert.equal(got.blocked, exp.blocked, botId + ' blocked 计数');
  }
  // 当前卡步清单来自工单现势（state='blocked'），带等待原因。
  assert.deepEqual(byBot.chief.stuck.map(s => s.taskId), ['w-chief-3']);
  assert.equal(byBot.chief.stuck[0].blockReason, 'mutation_uncertain');
  assert.deepEqual(byBot.math.stuck.map(s => s.taskId), ['w-math-1']);
  // 聊天任务计数（独立于 crew_events）。
  assert.deepEqual(data.chat, { total: 3, byState: { completed: 1, queued: 1, failed: 1 } });
  // 无口令不得读观测面。
  const anon = await fetch(new URL('/api/metrics', server.url));
  assert.equal(anon.status, 401);
});

test('GET /api/metrics：空账与无事件 Bot 也给出零值结构，只读不写', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-metrics-empty-'));
  const server = await startServer({ dataDir, token: ownerToken, bots: [bots[0]], host: '127.0.0.1', port: 0, run: async () => '合成回执' });
  let db = null;
  t.after(async () => { try { db?.close(); } catch {} await server.close(); await rm(dataDir, { recursive: true, force: true }); });

  const response = await fetch(new URL('/api/metrics', server.url), { headers: { authorization: 'Bearer ' + ownerToken } });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(data, { bots: [], chat: { total: 0, byState: {} } });

  // 只读 SQL：聚合路由前后账面零变化。
  db = new DatabaseSync(join(dataDir, 'pangdun.sqlite'), { timeout: 5000 });
  db.exec('PRAGMA busy_timeout=5000;');
  assert.equal(db.prepare('SELECT count(*) n FROM crew_events').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM app_events').get().n, 0);
  await fetch(new URL('/api/metrics', server.url), { headers: { authorization: 'Bearer ' + ownerToken } });
  assert.equal(db.prepare('SELECT count(*) n FROM crew_events').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM app_events').get().n, 0);
});
