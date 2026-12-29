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

test('自动运行：仅新建文件自动执行，删除/命令/外发逐次批准，白名单外仍 policy_denied，关掉回到逐次审批', async t => {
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

  const seed=c.submit({botId:'chief',goal:'建种子文件',requestId:'auto-1'});
  await state(c,seed.id,'completed');
  assert.ok(c.events(seed.id).some(e=>e.event==='tool.call'&&e.payload.autoRun));
  for(const [name,args] of [['delete_file',{path:'a.txt'}],['run_command',{command:'echo hi'}],
      ['webhook_post',{url:'https://example.test/hook',body:'{}'}]]){
    next=()=>({call:call(name,args)});
    const j=c.submit({botId:'chief',goal:name,requestId:'auto-'+name});
    const review=await state(c,j.id,'awaiting_approval');
    assert.ok(!c.events(j.id).some(e=>e.event==='tool.call'));
    c.approve(j.id,{...review.approval,allow:true});
    const done=await state(c,j.id,'completed');
    if(name==='delete_file')assert.equal(done.verification.state,'trash_receipt');
    else assert.ok(c.events(j.id).some(e=>e.event==='tool.result'&&e.payload.verification==='dispatch_receipt'));
    assert.equal(c.events(j.id).filter(e=>e.event==='tool.call').length,1);
  }
  const raw=new DatabaseSync(dbPath,{readOnly:true});
  try {
    assert.equal(raw.prepare('SELECT count(*) n FROM approvals WHERE used_at IS NOT NULL').get().n,3);
    assert.equal(raw.prepare('SELECT count(*) n FROM standing_grants').get().n,0);
  } finally {raw.close();}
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
