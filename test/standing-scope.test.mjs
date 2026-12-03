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

// Grok 逻辑（学习记录 §1④）×裁决3：「始终允许」按动作落常设授权；
// 文件类按工作区管同类；run_command 绑定具体命令原文，换命令即重新批；
// 外发/删除类无资格；撤销即时生效。

const chief = { id: 'chief', name: '常设岗', backend: 'synthetic', tools: ['create_file', 'run_command', 'webhook_post'] };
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
const mkOf = seq => (name, args) => ({ id: name + '-' + seq(), name, args });

test('常设授权按动作落地：文件类管同类、命令类绑定原文、外发无资格、撤销即时生效', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'standing-scope-'));
  const apps = [];
  t.after(async () => { for (const a of apps) await a.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  await mkdir(join(dir, 'ws'), { recursive: true });
  const seq = (() => { let n = 0; return () => ++n; })();
  const mk = mkOf(seq);
  let next = () => ({ call: mk('create_file', { path: 'a.txt', content: '一' }) });
  const c = openCrew({
    dbPath, root: join(dir, 'ws'), bots: [chief],
    model: async ({ items }) => items.some(i => i.kind === 'result') ? { text: '执行完成' } : next(),
    // useTool 只覆盖文件类；run_command 的真实执行器在 server 层分发（src/crew/command.mjs），测试用假执行器。
    tool: async params => params.call.name === 'run_command'
      ? { command: params.call.args.command, exitCode: 0, stdout: 'ok', truncated: false }
      : useTool(params),
  });
  apps.push(c);

  // ① create_file 审批时点「始终允许」→ 之后同类写入不再弹卡
  let j = c.submit({ botId: 'chief', goal: '写 a', requestId: 'st-1' });
  const a1 = await state(c, j.id, 'awaiting_approval');
  c.approve(j.id, { approvalId: a1.approval.approvalId, argHash: a1.approval.argHash, allow: true, standing: true });
  await state(c, j.id, 'completed');
  next = () => ({ call: mk('create_file', { path: 'b.txt', content: '二' }) });
  j = c.submit({ botId: 'chief', goal: '写 b', requestId: 'st-2' });
  await state(c, j.id, 'completed');
  assert.ok(!c.events(j.id).some(e => e.event === 'approval.required'), '同类写入凭常设授权直接执行，不再弹卡');

  // ② run_command：常设绑定具体命令；同一命令直接跑，换命令重新批（裁决3：改参数须重新批）
  next = () => ({ call: mk('run_command', { command: 'echo one' }) });
  j = c.submit({ botId: 'chief', goal: '跑 echo one', requestId: 'st-3' });
  const a3 = await state(c, j.id, 'awaiting_approval');
  c.approve(j.id, { approvalId: a3.approval.approvalId, argHash: a3.approval.argHash, allow: true, standing: true });
  await state(c, j.id, 'completed');
  next = () => ({ call: mk('run_command', { command: 'echo one' }) });
  j = c.submit({ botId: 'chief', goal: '再跑同一条', requestId: 'st-4' });
  await state(c, j.id, 'completed');
  assert.ok(!c.events(j.id).some(e => e.event === 'approval.required'), '同一命令凭绑定常设授权直接执行');
  next = () => ({ call: mk('run_command', { command: 'echo two' }) });
  j = c.submit({ botId: 'chief', goal: '换一条命令', requestId: 'st-5' });
  await state(c, j.id, 'awaiting_approval');
  assert.ok(c.events(j.id).some(e => e.event === 'approval.required'), '换命令即重新批');

  // ③ 外发类没有常设资格（裁决3 一次性动作）；直接授权 API 拒绝
  assert.throws(() => c.grantStanding({ botId: 'chief', action: 'webhook_post' }), /不允许常设授权/);

  // ④ 命令类经授权 API 须绑定命令原文
  assert.throws(() => c.grantStanding({ botId: 'chief', action: 'run_command' }), /绑定具体命令/);
  const grant = c.grantStanding({ botId: 'chief', action: 'run_command', scope: 'echo three' });
  assert.equal(grant.action, 'run_command');
  next = () => ({ call: mk('run_command', { command: 'echo three' }) });
  j = c.submit({ botId: 'chief', goal: '跑 echo three', requestId: 'st-6' });
  await state(c, j.id, 'completed');
  assert.ok(!c.events(j.id).some(e => e.event === 'approval.required'), 'API 建的命令绑定常设授权同样生效');

  // ⑤ 撤销即时生效：撤销后同一命令重新弹卡，且在途工单被冻结不执行
  c.revokeStanding(grant.id);
  next = () => ({ call: mk('run_command', { command: 'echo three' }) });
  j = c.submit({ botId: 'chief', goal: '撤销后再跑', requestId: 'st-7' });
  await state(c, j.id, 'awaiting_approval');
  assert.ok(c.events(j.id).some(e => e.event === 'approval.required'), '撤销即时生效，重新要求审批');

  // ⑥ 审批 TTL 按效果分档（学习记录 §1.2④ 照 Grok 口径）：本地写入约 1 小时、命令类约 5 分钟新鲜授权。
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = raw.prepare('SELECT action, created_at, expires_at FROM approvals').all();
    const spanOf = action => {
      const hit = rows.filter(x => x.action === action);
      assert.ok(hit.length, '有 ' + action + ' 审批行');
      return Date.parse(hit[0].expires_at) - Date.parse(hit[0].created_at);
    };
    assert.ok(Math.abs(spanOf('create_file') - 3600_000) <= 10_000, 'create_file 审批约 1 小时，实际 ' + spanOf('create_file'));
    assert.ok(Math.abs(spanOf('run_command') - 5 * 60_000) <= 10_000, 'run_command 审批约 5 分钟，实际 ' + spanOf('run_command'));
  } finally { raw.close(); }
});
