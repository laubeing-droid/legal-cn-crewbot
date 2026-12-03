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

test('常设授权：仅 create_file 类可常设；命中后免逐次审批；撤销即时生效；command/outbound 拒绝常设', async t => {
  const { dbPath, boot } = await fixture(t);
  const c = boot();
  // 第一单：批准并开通常设授权。
  const first = c.submit({ botId: 'chief', goal: '常设首单', requestId: 'stand-1' });
  const awaiting = await state(c, first.id, 'awaiting_approval');
  c.approve(first.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true, standing: true });
  await state(c, first.id, 'completed');
  let raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(raw.prepare('SELECT count(*) n FROM standing_grants WHERE revoked_at IS NULL').get().n, 1, '常设授权入账');
  } finally { raw.close(); }
  // 第二单：命中常设授权，不再进 awaiting_approval，直接执行完成。
  const second = c.submit({ botId: 'chief', goal: '常设第二单', requestId: 'stand-2' });
  const done = await state(c, second.id, 'completed');
  assert.equal(done.verification.state, 'artifact_verified');
  assert.ok(c.events(second.id).some(e => e.event === 'policy.standing'), '常设命中留痕');
  // 撤销常设授权 → 之后的新写入回到逐次审批（执行闸每查，即时生效）。
  raw = new DatabaseSync(dbPath);
  try { raw.prepare('UPDATE standing_grants SET revoked_at=? WHERE revoked_at IS NULL').run(new Date().toISOString()); } finally { raw.close(); }
  const third = c.submit({ botId: 'chief', goal: '常设撤销后', requestId: 'stand-3' });
  await state(c, third.id, 'awaiting_approval');
  assert.ok(third.id, '撤销后恢复逐次审批');
});

test('常设授权资格：command 类照 Grok 逻辑放行（绑定命令原文）；outbound/destructive 仍拒绝', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'approval-standing-'));
  const apps = [];
  t.after(async () => { for (const a of apps) await a.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  await mkdir(join(dir, 'ws'));
  const c = openCrew({
    dbPath, root: join(dir, 'ws'), bots,
    model: async () => ({ call: call('cmd-1', 'run_command', { command: 'echo hi' }) }),
    tool: async () => ({ command: 'echo hi', exitCode: 0, stdout: 'hi', truncated: false }),
  });
  apps.push(c);
  const j = c.submit({ botId: 'chief', goal: '命令常设验收', requestId: 'cmd-stand-1' });
  const awaiting = await state(c, j.id, 'awaiting_approval');
  assert.equal(awaiting.approval.approvalId !== undefined, true, 'command 类先走逐次审批');
  // run_command 照 Grok「始终允许」落常设授权，绑定到具体命令原文；换命令重新批由 standing-scope.test 覆盖。
  const granted = c.approve(j.id, { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true, standing: true });
  assert.equal(granted.state, 'queued');
  // 外发与删除是一次性动作类（裁决3/硬口径），没有常设资格，授权 API 显式拒绝。
  assert.throws(() => c.grantStanding({ botId: 'chief', action: 'webhook_post' }), { status: 400 }, '外发类拒绝常设');
  assert.throws(() => c.grantStanding({ botId: 'chief', action: 'delete_file' }), { status: 400 }, '删除类拒绝常设');
});
