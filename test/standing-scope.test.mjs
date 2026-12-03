import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openLedger } from '../src/ledger.mjs';
import { openCrew } from '../src/crew/runtime.mjs';
import { useTool } from '../src/crew/workspace.mjs';

// Lau 重设计：常设授权（按动作/按命令授权行、scope 哈希、TTL 对常设的适用）整体推倒，
// 换成岗位级总开关 bot.auto_run——ON＝该岗位所有登记动作免审批直接执行
// （含 run_command/webhook_post/delete_file/mcp_call/webhook_post 全部）；
// 边界只剩两条：工具白名单仍生效、结果不明仍冻结等人查实。OFF＝逐次审批。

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
const autoBot = { id: 'chief', name: '自动岗', backend: 'synthetic', auto_run: true, tools: ['create_file', 'delete_file', 'run_command', 'webhook_post'] };

test('自动运行：写/删/命令/外发全部免审批直接完成，白名单外仍 policy_denied，关掉回到逐次审批', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-scope-'));
  const apps = [];
  t.after(async () => { for (const a of apps) await a.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  await mkdir(join(dir, 'ws'), { recursive: true });
  let seq = 0;
  const call = (name, args) => ({ id: 'c' + (++seq), name, args });
  let next = () => ({ call: call('create_file', { path: 'a.txt', content: '种子文件' }) });
  const c = openCrew({
    dbPath, root: join(dir, 'ws'), bots: [autoBot],
    model: async ({ items }) => items.some(i => i.kind === 'result') ? { text: '执行完成' } : next(),
    // run_command/webhook_post 的真实执行器在 server 层分发，测试用假执行器；文件类走真 useTool。
    tool: async params => params.call.name === 'run_command'
      ? { command: params.call.args.command, exitCode: 0, stdout: 'ok', truncated: false }
      : params.call.name === 'webhook_post'
        ? { url: params.call.args.url, delivered: true }
        : useTool(params),
  });
  apps.push(c);

  // ① 自动运行 ON：删除、命令、外发逐单免审批直接完成（文件先建一个作删除对象）。
  await state(c, (await c.submit({ botId: 'chief', goal: '建种子文件', requestId: 'auto-1' })).id, 'completed');
  next = () => ({ call: call('delete_file', { path: 'a.txt' }) });
  const del = await state(c, (await c.submit({ botId: 'chief', goal: '删掉它', requestId: 'auto-2' })).id, 'completed');
  assert.equal(del.verification.state, 'trash_receipt', '删除动作在自动运行下直接执行并留回收站回执');
  next = () => ({ call: call('run_command', { command: 'echo hi' }) });
  const cmd = await state(c, (await c.submit({ botId: 'chief', goal: '跑命令', requestId: 'auto-3' })).id, 'completed');
  assert.ok(c.events(cmd.id).some(e => e.event === 'tool.result' && e.payload.verification === 'dispatch_receipt'), '命令在自动运行下直接执行并留发起回执');
  next = () => ({ call: call('webhook_post', { url: 'https://example.test/hook', body: '{"ok":true}' }) });
  const hook = await state(c, (await c.submit({ botId: 'chief', goal: '外发一条', requestId: 'auto-4' })).id, 'completed');
  assert.ok(c.events(hook.id).some(e => e.event === 'tool.result' && e.payload.verification === 'dispatch_receipt'), '外发在自动运行下直接执行并留发起回执');
  for (const id of ['auto-1', 'auto-2', 'auto-3', 'auto-4']) {
    const j = c.recent().find(x => x.requestId === id);
    const events = c.events(j.id);
    assert.ok(!events.some(e => e.event === 'approval.required'), id + ' 免审批：无 approval.required');
    assert.ok(events.some(e => e.event === 'tool.call' && e.payload.autoRun === true), id + ' 的 tool.call 留痕 autoRun:true');
  }
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(raw.prepare('SELECT count(*) n FROM approvals').get().n, 0, '自动运行不产生审批行');
    assert.equal(raw.prepare('SELECT count(*) n FROM standing_grants').get().n, 0, '常设授权机制已拆：无任何授权行');
  } finally { raw.close(); }

  // ② 边界一：工具白名单仍生效——未勾选的工具即使 auto_run ON 也照旧不可用。
  next = () => ({ call: call('mcp_call', { server: 'srv', tool: 'tool1' }) });
  const denied = await state(c, (await c.submit({ botId: 'chief', goal: '白名单外动作', requestId: 'auto-5' })).id, 'blocked');
  assert.equal(denied.blockReason, 'policy_denied', '白名单外动作仍 policy_denied');

  // ③ 关掉自动运行：回到逐次审批（显式打开、随时撤销）。
  c.replaceRoster([{ ...autoBot, auto_run: false }]);
  next = () => ({ call: call('create_file', { path: 'b.txt', content: '逐次' }) });
  const off = c.submit({ botId: 'chief', goal: '关掉后写文件', requestId: 'auto-6' });
  await state(c, off.id, 'awaiting_approval');
  assert.ok(c.events(off.id).some(e => e.event === 'approval.required'), 'auto_run 关闭后回到逐次审批');
});

test('自动运行下结果不明仍冻结：写入发起后抛错 → blocked(mutation_uncertain)，不得自动重放', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'auto-freeze-'));
  const apps = [];
  t.after(async () => { for (const a of apps) await a.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  await mkdir(join(dir, 'ws'), { recursive: true });
  let seq = 0;
  const c = openCrew({
    dbPath, root: join(dir, 'ws'), bots: [autoBot],
    model: async ({ items }) => items.some(i => i.kind === 'result')
      ? { text: '执行完成' }
      : { call: { id: 'f' + (++seq), name: 'create_file', args: { path: 'u.txt', content: '结果不明' } } },
    tool: async options => { await useTool(options); throw new Error('crashed after write'); },
  });
  apps.push(c);
  const j = c.submit({ botId: 'chief', goal: '冻结验收', requestId: 'auto-frozen-1' });
  const blocked = await state(c, j.id, 'blocked');
  assert.equal(blocked.blockReason, 'mutation_uncertain', 'auto_run 不豁免结果不明冻结');
  const events = c.events(j.id).map(e => e.event);
  assert.ok(events.includes('tool.uncertain'), '工具发起但结果不明落账');
  assert.ok(!events.includes('approval.frozen'), '自动运行无审批行，也就无批准可冻结');
  assert.throws(() => c.resume(j.id, { confirm: true }), { status: 409 }, '结果不明不得自动重放');
});
