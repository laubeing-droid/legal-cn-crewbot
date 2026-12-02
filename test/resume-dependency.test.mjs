import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { openLedger } from '../src/ledger.mjs';
import { openCrew } from '../src/crew/runtime.mjs';
import { openRouter } from '../src/crew/router.mjs';
import { useTool, describeCall } from '../src/crew/workspace.mjs';

const bots = [
  { id: 'writer', name: '写入岗', backend: 'synthetic', tools: ['read_file', 'create_file'] },
  { id: 'reader', name: '只读岗', backend: 'synthetic', tools: ['read_file'] },
];
const call = (id, name, args) => ({ id, name, args });
const decision = approval => ({ approvalId: approval.approvalId, argHash: approval.argHash, allow: true });
const until = async (predicate, label = '未达到预期状态') => {
  for (let i = 0; i < 300; i++) { const x = predicate(); if (x) return x; await sleep(5); }
  throw new Error(label);
};
const state = (c, id, value) => until(() => { const r = c.get(id); return r?.state === value && r; });

test('卡点写步冻结：依赖步等待、无依赖兄弟单继续、整单成功回执等待、结果不明拒绝续办', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'resume-dep-'));
  t.after(async () => { for (const a of apps) await a.close(); await rm(dir, { recursive: true, force: true }); });
  const apps = [];
  const dbPath = await openLedger({ dataDir: dir });
  await mkdir(join(dir, 'ws'));
  // writer 的写入动作发起后崩溃（回执丢失）→ 结果不明；reader 的任务不依赖它，照常完成。
  const boot = over => { const c = openCrew({
    dbPath, root: join(dir, 'ws'), bots,
    model: async ({ items, bot }) => bot.id === 'writer'
      ? (items.some(i => i.kind === 'result') ? { text: '不该第二次写' } : { call: call('w1', 'create_file', { path: 'knot.txt', content: '卡点交付' }) })
      : { text: '只读任务完成' },
    tool: async options => { if (options.call.name === 'create_file') { await useTool(options); throw new Error('crashed after write'); } return useTool(options); },
    ...over,
  }); apps.push(c); return c; };
  let c = boot();
  const knot = c.submit({ botId: 'writer', goal: '写入卡点任务', requestId: 'knot-1' });
  const free = c.submit({ botId: 'reader', goal: '不依赖卡点的任务', requestId: 'free-1' });
  const awaiting = await state(c, knot.id, 'awaiting_approval');
  c.approve(knot.id, decision(awaiting.approval));
  await state(c, knot.id, 'blocked');
  // 断言1：无依赖的兄弟任务继续跑完，不受卡点牵连（跨单并行天然不受阻）。
  await state(c, free.id, 'completed');
  // 断言2：卡点单 blocked 且 block_reason 枚举唯一（mutation_uncertain）。
  const blockedRow = c.get(knot.id);
  assert.equal(blockedRow.blockReason, 'mutation_uncertain');
  // 断言3：卡点写步冻结在步进账里（plan 记录该步 blocked），依赖它的后续步 waiting。
  const planRow = blockedRow.plan.at(-1);
  assert.equal(planRow.kind, 'create_file');
  assert.equal(planRow.state, 'blocked');
  assert.equal(planRow.deps.length, 1, '默认线性依赖 deps=[prev]');
  // 断言4：整单成功回执等待——final 仍为空，写入结果不明时续办被拒（先人工查实）。
  assert.equal(blockedRow.result, null);
  assert.throws(() => c.resume(knot.id, { confirm: true }), { status: 409 });
  // 批准被冻结：不得拿它再发一次。
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const approval = db.prepare('SELECT * FROM approvals WHERE ticket_id=?').get(knot.id);
    assert.equal(approval.used_at !== null, true, '一次性动作结果不明即冻结批准');
    assert.equal(approval.revoked_at, null);
  } finally { db.close(); }
  await c.close();
  // 重开：仍是 blocked(mutation_uncertain)，自动续跑不越过卡点。
  c = boot();
  assert.equal(c.get(knot.id).state, 'blocked');
  assert.equal(c.get(knot.id).blockReason, 'mutation_uncertain');
  await sleep(30);
  assert.equal(await readFileOr(join(dir, 'ws', 'writer', 'knot.txt'), 'MISSING'), '卡点交付', '已发生的写入保留实物');
  const again = c.submit({ botId: 'writer', goal: '写入卡点任务', requestId: 'knot-1' });
  assert.equal(again.id, knot.id, '同参重放仍返回原任务，不另起派单');
});

const readFileOr = async (path, fallback) => {
  const { readFile } = await import('node:fs/promises');
  return readFile(path, 'utf8').catch(() => fallback);
};

test('partial 回执仅显式产出：受阻步骤挡成功回执，显式「按现状结案」才出 partial', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'resume-partial-'));
  t.after(async () => { router?.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  const src = join(dir, 'src');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(src);
  await writeFile(join(src, 'fixture.mjs'), 'export const fixture = 1;');
  let calls = 0;
  const router = openRouter({ dbPath, artifactRoot: join(dir, 'artifacts'), sources: { src },
    worker: async () => { if (++calls === 2) throw new Error('合成失败'); return { files: ['fixture.mjs'], complete: true }; } });
  const head = router.initial({ source: 'src', title: '部分结案验收', action: 'inventory', path: '', requestId: 'p-1' });
  await until(() => router.get(head.id).events[0]?.state === 'completed');
  router.onThread(head.thread, { kind: 'follow_up', action: 'file', path: 'fixture.mjs', requestId: 'p-2' });
  await until(() => router.get(head.id).events[1] && ['completed', 'failed', 'blocked'].includes(router.get(head.id).events[1].state));
  assert.equal(router.get(head.id).events[1].state, 'failed', '第二步合成失败落 failed');
  // 不带显式确认：blocked/failed 挡住成功回执（扩展自原「仍有步骤未结束」）。
  assert.throws(() => router.finalize(head.id), { status: 409 });
  await assert.rejects(router.checkedFinalize(head.id), { status: 409 });
  assert.equal(router.get(head.id).final, null, '绝不自动产出 partial');
  // 显式「按现状结案」：回执列明已完成/受阻清单，状态 partial。
  const partial = await router.checkedFinalize(head.id, { acceptPartial: true });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.evidence.length, 2);
  assert.deepEqual(partial.evidence.map(e => e.state), ['completed', 'failed']);
  // 幂等：同一回执只发一份。
  assert.equal(router.finalize(head.id, null, { acceptPartial: true }).messageId, partial.messageId);
  // 全部完成时不需要显式确认，直接出 completed 成功回执。
  const ok = router.initial({ source: 'src', title: '全部完成验收', action: 'inventory', path: '', requestId: 'p-3' });
  await until(() => router.get(ok.id).events[0]?.state === 'completed');
  const final = router.finalize(ok.id);
  assert.equal(final.status, 'completed');
});
