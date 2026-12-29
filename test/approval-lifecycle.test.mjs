import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { openLedger } from '../src/ledger.mjs';
import { openCrew } from '../src/crew/runtime.mjs';
import { useTool } from '../src/crew/workspace.mjs';

const chief = { id: 'chief', name: '审批岗', backend: 'synthetic', tools: ['read_file', 'create_file', 'run_command'] };
const bots = [chief];
const call = (id, name, args) => ({ id, name, args });
const until = async (predicate, label = '未达到预期状态') => {
  for (let i = 0; i < 300; i++) { const x = predicate(); if (x) return x; await sleep(5); }
  throw new Error(label);
};
const state = (c, id, value) => until(() => { const r = c.get(id); return r?.state === value && r; });

async function fixture(t, over = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'approval-life-'));
  const apps = [];
  t.after(async () => { for (const a of apps) await a.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  await mkdir(join(dir, 'ws'));
  const boot = o => { const c = openCrew({
    dbPath, root: join(dir, 'ws'), bots,
    model: async ({ items }) => items.some(i => i.kind === 'result') ? { text: '写入完成' } : { call: call('w' + Math.random().toString(36).slice(2, 6), 'create_file', { path: 'r' + Math.random().toString(36).slice(2, 6) + '.txt', content: '审批闸交付' }) },
    tool: useTool, ...over,
  }); apps.push(c); return c; };
  return { dir, dbPath, boot };
}

test('批准过期：过期后不能批准、执行闸命中即 blocked(approval_expired)', async t => {
  const { dbPath, boot } = await fixture(t, { approvalTtlMs: 120 });
  const c = boot();
  const j = c.submit({ botId: 'chief', goal: '过期验收', requestId: 'exp-1' });
  const awaiting = await state(c, j.id, 'awaiting_approval');
  const raw = new DatabaseSync(dbPath);
  try {
    // 授权后、执行闸查看前，把有效期拨到过去（同一同步块内完成，先于泵）。
    c.approve(j.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true });
    raw.prepare("UPDATE approvals SET expires_at='2020-01-01T00:00:00.000Z' WHERE ticket_id=?").run(j.id);
  } finally { raw.close(); }
  await state(c, j.id, 'blocked');
  assert.equal(c.get(j.id).blockReason, 'approval_expired');
  // 过期批准也不能再批一次。
  const stale = c.get(j.id);
  assert.throws(() => c.approve(j.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true }), { status: 409 });
  void stale;
});

test('批准撤销：revoke API 即时生效，待审任务转 blocked(approval_revoked)', async t => {
  const { boot } = await fixture(t);
  const c = boot();
  const j = c.submit({ botId: 'chief', goal: '撤销验收', requestId: 'rev-1' });
  const awaiting = await state(c, j.id, 'awaiting_approval');
  c.revoke(j.id, { approvalId: awaiting.approval.approvalId });
  const blockedRow = await state(c, j.id, 'blocked');
  assert.equal(blockedRow.blockReason, 'approval_revoked');
  assert.match(blockedRow.error, /撤销/);
  // 已撤销的批准不能再被同意。
  assert.throws(() => c.approve(j.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true }), { status: 409 });
});

test('批准已用：一次性动作成功交付即用掉，重复同意 409', async t => {
  const { dbPath, boot } = await fixture(t);
  const c = boot();
  const j = c.submit({ botId: 'chief', goal: '已用验收', requestId: 'used-1' });
  const awaiting = await state(c, j.id, 'awaiting_approval');
  c.approve(j.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true });
  await state(c, j.id, 'completed');
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = raw.prepare('SELECT * FROM approvals WHERE ticket_id=?').get(j.id);
    assert.equal(row.decision, 'granted');
    assert.equal(row.used_at !== null, true, '成功交付后批准记已用');
    assert.equal(row.revoked_at, null);
  } finally { raw.close(); }
  // 交付后 pending 已清空：重复同意被入口守卫拒绝（已用记录见上 used_at 断言）。
  assert.throws(() => c.approve(j.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true }), /审批/);
});

test('一次性动作结果不明：批准冻结（used_at 置位 + approval.frozen 事件），不得再发', async t => {
  const { boot } = await fixture(t, { tool: async options => { await useTool(options); throw new Error('crashed after write'); } });
  const c = boot();
  const j = c.submit({ botId: 'chief', goal: '冻结验收', requestId: 'frozen-1' });
  const awaiting = await state(c, j.id, 'awaiting_approval');
  c.approve(j.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true });
  await state(c, j.id, 'blocked');
  assert.equal(c.get(j.id).blockReason, 'mutation_uncertain');
  const events = c.events(j.id).map(e => e.event);
  assert.ok(events.includes('approval.frozen'), '必须有 approval.frozen 事件');
  assert.throws(() => c.resume(j.id, { confirm: true }), { status: 409 }, '结果不明不得自动重放');
});

test('自动运行：写入免审批直接完成（tool.call 留痕 autoRun）；关掉后回到逐次审批，TTL 分档只在逐次路径', async t => {
  const { dbPath, boot } = await fixture(t, { bots: [{ ...chief, auto_run: true }] });
  const c = boot();
  // 自动运行 ON：写入免审批直接执行完成，事件留痕 autoRun:true。
  const first = c.submit({ botId: 'chief', goal: '自动运行首单', requestId: 'auto-run-1' });
  const done = await state(c, first.id, 'completed');
  assert.equal(done.verification.state, 'artifact_verified');
  assert.ok(!c.events(first.id).some(e => e.event === 'approval.required'), '自动运行免审批');
  assert.ok(c.events(first.id).some(e => e.event === 'tool.call' && e.payload.autoRun === true), '自动运行留痕');
  // 关掉自动运行（岗位页开关随时撤销）→ 回到逐次审批；此时才产生审批行，且本地写入按效果分档约 1 小时。
  c.replaceRoster(bots.map(b => ({ ...b, auto_run: false })));
  const second = c.submit({ botId: 'chief', goal: '关掉后一单', requestId: 'auto-run-2' });
  await state(c, second.id, 'awaiting_approval');
  assert.ok(c.events(second.id).some(e => e.event === 'approval.required'), '关掉后恢复逐次审批');
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = raw.prepare('SELECT action, created_at, expires_at FROM approvals').all();
    assert.equal(rows.length, 1, '自动运行阶段不产生审批行，只有逐次那一单产生');
    assert.equal(rows[0].action, 'create_file');
    const span = Date.parse(rows[0].expires_at) - Date.parse(rows[0].created_at);
    assert.ok(Math.abs(span - 3600_000) <= 10_000, 'create_file 审批约 1 小时，实际 ' + span);
  } finally { raw.close(); }
});

test('自动运行不能跳过命令确认；逐次路径命令类 TTL 约 5 分钟新鲜授权', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'approval-auto-cmd-'));
  const apps = [];
  t.after(async () => { for (const a of apps) await a.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  await mkdir(join(dir, 'ws'));
  let seq = 0;
  const mk = (name, args) => ({ id: 'c' + (++seq), name, args });
  let next = () => ({ call: mk('run_command', { command: 'echo auto' }) });
  const c = openCrew({
    dbPath, root: join(dir, 'ws'), bots: [{ ...chief, auto_run: true }],
    model: async ({ items }) => items.some(i => i.kind === 'result') ? { text: '完成' } : next(),
    tool: async params => params.call.name === 'run_command'
      ? { command: params.call.args.command, exitCode: 0, stdout: 'hi', truncated: false }
      : useTool(params),
  });
  apps.push(c);
  const j = c.submit({ botId:'chief',goal:'命令确认',requestId:'cmd-auto-1' });
  const review=await state(c,j.id,'awaiting_approval');
  assert.ok(!c.events(j.id).some(e=>e.event==='tool.call'));
  c.approve(j.id,{...review.approval,allow:true});
  await state(c,j.id,'completed');
  c.replaceRoster([{ ...chief, auto_run: false }]);
  next = () => ({ call: mk('run_command', { command: 'echo manual' }) });
  const manual = c.submit({ botId: 'chief', goal: '命令逐次', requestId: 'cmd-manual-1' });
  await state(c, manual.id, 'awaiting_approval');
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = raw.prepare('SELECT action, created_at, expires_at FROM approvals').all();
    assert.equal(rows.length, 2, '两张命令单各需审批');
    assert.equal(rows[0].action, 'run_command');
    const span = Date.parse(rows[0].expires_at) - Date.parse(rows[0].created_at);
    assert.ok(Math.abs(span - 5 * 60_000) <= 10_000, 'run_command 审批约 5 分钟，实际 ' + span);
  } finally { raw.close(); }
});

test('隔夜重启在原单重新提审，相同输入重新确认才执行一次', async t => {
 const {dbPath,boot}=await fixture(t);
 let c=boot();
 const {id}=c.submit({botId:'chief',goal:'明早查收',requestId:'overnight'});
 const old=(await state(c,id,'awaiting_approval')).approval;
 await c.close();
 const db=new DatabaseSync(dbPath);
 try{db.prepare("UPDATE approvals SET expires_at='2000-01-01T00:00:00Z' WHERE approval_id=?").run(old.approvalId);}
 finally{db.close();}
 c=boot();
 assert.equal(c.recent()[0].reviewId,old.approvalId);
 assert.throws(()=>c.approve(id,{...old,allow:true}),{status:409});
 const refresh={confirmed:true,approvalId:old.approvalId};
 const fresh=c.renew(id,refresh);
 assert.equal(fresh.id,id);
 assert.equal(fresh.state,'awaiting_approval');
 assert.equal(fresh.approval.argHash,old.argHash);
 assert.notEqual(fresh.approval.approvalId,old.approvalId);
 assert.throws(()=>c.renew(id,refresh),{status:409});
 assert.throws(()=>c.approve(id,{...old,allow:true}),{status:409});
 assert.equal(c.events(id).filter(e=>e.event==='tool.call').length,0);
 c.approve(id,{...fresh.approval,allow:true});
 await state(c,id,'completed');
 assert.equal(c.events(id).filter(e=>e.event==='tool.call').length,1);
 assert.throws(()=>c.renew(id,refresh),{status:409});
});

test('停手可以重新提审，撤销或拒绝不能变成新批准',async t=>{
 const {boot}=await fixture(t);
 const c=boot();
 for(const action of ['stop','revoke','deny']){
  const {id}=c.submit({botId:'chief',goal:'检查待审状态',requestId:action});
  const {approval}=await state(c,id,'awaiting_approval');
  const review={confirmed:true,approvalId:approval.approvalId};
  if(action==='stop'){
   c.stop(id);
   assert.equal(c.renew(id,review).state,'awaiting_approval');
   c.stop(id);
  }else{
   if(action==='deny')c.approve(id,{...approval,allow:false});
   else c.revoke(id,approval);
   assert.throws(()=>c.renew(id,review),{status:409});
  }
  assert.equal(c.events(id).filter(e=>e.event==='tool.call').length,0);
 }
});
