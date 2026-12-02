import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { openLedger } from '../src/ledger.mjs';
import { openCrew } from '../src/crew/runtime.mjs';
import { useTool } from '../src/crew/workspace.mjs';
import { startServer } from '../src/server.mjs';

const ownerToken = 'synthetic-local-owner-token-0123456789abcdef';
const chief = { id: 'chief', name: '审批岗', backend: 'synthetic', tools: ['create_file'] };
const call = (id, name, args) => ({ id, name, args });
const until = async (predicate, label = '未达到预期状态', ms = 10000) => {
  const expiry = Date.now() + ms;
  do {
    const hit = await predicate();
    if (hit) return hit;
    await sleep(20);
  } while (Date.now() < expiry);
  assert.fail('未观察到：' + label);
};
const state = (c, id, value) => until(() => { const r = c.get(id); return r?.state === value && r; });

async function runtimeFixture(t, over = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'approval-reason-'));
  const apps = [];
  t.after(async () => { for (const a of apps) await a.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  await mkdir(join(dir, 'ws'), { recursive: true });
  let seq = 0;
  const boot = o => {
    const c = openCrew({
      dbPath, root: join(dir, 'ws'), bots: [chief],
      model: async ({ items }) => items.some(i => i.kind === 'result')
        ? { text: '写入完成' }
        : { call: call('w' + (++seq), 'create_file', { path: 'r' + (++seq) + '.txt', content: '审批闸交付' }) },
      tool: useTool, ...over,
    });
    apps.push(c);
    return c;
  };
  return { dbPath, boot };
}

test('拒绝原因落账：任务 error 与 approval.denied 事件都带本人原话', async t => {
  const { boot } = await runtimeFixture(t);
  const c = boot();
  const reason = '这份文件涉及未决诉讼，先不要写盘';
  const j = c.submit({ botId: 'chief', goal: '要写盘的任务', requestId: 'reason-1' });
  const awaiting = await state(c, j.id, 'awaiting_approval');
  const denied = c.approve(j.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: false, reason });
  assert.equal(denied.state, 'failed');
  assert.ok(denied.error.includes('本人拒绝这份输入'), '落账保留拒绝语义');
  assert.ok(denied.error.includes(reason), '落账文案带原因原话');
  const events = c.events(j.id).filter(e => e.event === 'approval.denied');
  assert.equal(events.length, 1);
  assert.ok(events[0].payload.reason.includes(reason), '审批事件带原因');
  // 原因超 600 字：入口即拒（400），审批仍待决。
  assert.throws(() => c.approve(j.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: false, reason: '甲'.repeat(601) }), { status: 400 });
  // 空白原因视同无原因：文案保持默认句。
  const j2 = c.submit({ botId: 'chief', goal: '第二个任务', requestId: 'reason-2' });
  const awaiting2 = await state(c, j2.id, 'awaiting_approval');
  const blank = c.approve(j2.id, { approvalId: awaiting2.approval.approvalId, argHash: awaiting2.approval.argHash, allow: false, reason: '   ' });
  assert.equal(blank.error, '本人拒绝这份输入。');
});

test('常设授权 API：增即生效、撤即回到逐次审批；HTTP 审批带 reason 落账', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'standing-api-'));
  let seq = 0;
  const crewModel = async ({ items }) => items.some(i => i.kind === 'result')
    ? { text: '写入完成' }
    : { call: call('w' + (++seq), 'create_file', { path: 'g' + seq + '.txt', content: '常设授权交付' }) };
  const server = await startServer({
    dataDir, token: ownerToken, host: '127.0.0.1', port: 0, synthetic: true, crewModel,
    bots: [{ id: 'chief', primary: true, name: '审批岗', role: '总调度', backend: 'synthetic', tools: ['create_file'] }],
  });
  t.after(async () => { await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const request = async (path, { body, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const response = await fetch(new URL(path, server.url), {
      method,
      headers: {
        authorization: 'Bearer ' + ownerToken,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
      redirect: 'manual',
    });
    const raw = await response.text();
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, body: type.includes('application/json') ? JSON.parse(raw) : raw };
  };
  const getTask = async id => (await request('/api/work/' + encodeURIComponent(id))).body;
  // 增：显式打开常设授权。
  const made = await request('/api/standing-grants', { body: { botId: 'chief', actionClass: 'create_file' } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const grantId = made.body.id;
  // 增即生效：新单免审批直接完成。
  const first = await request('/api/work', { body: { botId: 'chief', goal: '常设首单', requestId: randomUUID() } });
  assert.equal(first.status, 202);
  const done = await until(async () => {
    const task = await getTask(first.body.id);
    return task?.state === 'completed' && task;
  }, '常设首单免审批完成');
  assert.equal(done.approval, null, '未进入待审');
  assert.equal(done.verification.state, 'artifact_verified');
  // 撤：即时回到逐次审批。
  const removed = await request('/api/standing-grants/' + grantId, { method: 'DELETE' });
  assert.equal(removed.status, 200);
  const second = await request('/api/work', { body: { botId: 'chief', goal: '撤销后一单', requestId: randomUUID() } });
  const secondId = second.body.id;
  const awaiting = await until(async () => {
    const task = await getTask(secondId);
    return task?.state === 'awaiting_approval' && task;
  }, '撤销后回到逐次审批');
  // 入口校验：非常设类动作拒绝；未知岗位拒绝；撤销不存在的授权 404。
  assert.equal((await request('/api/standing-grants', { body: { botId: 'chief', actionClass: 'run_command' } })).status, 400);
  assert.equal((await request('/api/standing-grants', { body: { botId: 'ghost', actionClass: 'create_file' } })).status, 400);
  assert.equal((await request('/api/standing-grants/' + randomUUID(), { method: 'DELETE' })).status, 404);
  // HTTP 审批带 reason：拒绝后落账文案带原因。
  const denied = await request('/api/work/' + encodeURIComponent(secondId) + '/approval',
    { body: { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: false, reason: '网页审批：不同意这次写入' } });
  assert.ok(denied.status >= 200 && denied.status < 300, JSON.stringify(denied.body));
  const failed = await getTask(secondId);
  assert.equal(failed.state, 'failed');
  assert.ok(failed.error.includes('网页审批：不同意这次写入'), 'HTTP 拒绝原因落账');
});
