import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, lstat, writeFile, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../src/server.mjs';
import { inspectTree } from '../src/crew/analyze-worker.mjs';

const token = 'synthetic-crew-qa-token-0123456789';
const bots = [
  { id: 'chief', name: '胖蹲', backend: 'api', model: 'qa', tools: ['create_file', 'read_file'] },
  { id: 'other', name: '隔离岗位', backend: 'api', model: 'qa', tools: ['read_file'] },
];
const work = '/api/work';
const ctl = (id, suffix = '') => work + '/' + encodeURIComponent(id) + suffix;
const requestId = () => randomUUID();
async function tmp(t) {
  const folder = await mkdtemp(join(tmpdir(), 'crew-production-qa-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}
function client(url) {
  return async (path, body, useToken = true) => {
    const response = await fetch(url + path, {
      headers: { ...(useToken ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(3000),
    });
    const contentType = response.headers.get('content-type') ?? '';
    return [response.status, contentType.includes('application/json') ? await response.json() : await response.text()];
  };
}
async function waitFor(fn, message) {
  for (let i = 0; i < 160; i++) {
    const v = await fn();
    if (v) return v;
    await sleep(25);
  }
  assert.fail(message);
}
async function waitState(call, jobId, expected) {
  return waitFor(async () => {
    const [code, state] = await call(ctl(jobId));
    assert.equal(code, 200);
    return state.state === expected ? state : null;
  }, '未观察到 ' + expected + '：' + jobId);
}

test('生产门禁：审批前无写入；另一岗位的同名路径读不到先前交付', async t => {
  const dataDir = await tmp(t);
  let nextRequests = 0;
  const app = await startServer({ dataDir, token, bots, crewModel: async ({ bot, items }) => {
    nextRequests++;
    if (items.at(-1).kind === 'result') {
      const output = items.at(-1).output;
      return { text: bot.id === 'chief' ? (output.created ? '确认写入' : '未写入') : (output.error ? '另一个工作区不可读' : '读到了不应共享的来源') };
    }
    return bot.id === 'chief'
      ? { call: { id: 'qa-create', name: 'create_file', args: { path: 'same-name.txt', content: 'QA-ONLY-ISOLATED-FIXTURE' } } }
      : { call: { id: 'qa-read', name: 'read_file', args: { path: 'same-name.txt' } } };
  } });
  t.after(() => app.close());
  const call = client(app.url);
  const [, job] = await call(work, { botId: 'chief', goal: '在自己的工作区写合成交付', requestId: requestId() });
  const pending = await waitState(call, job.id, 'awaiting_approval');
  const path = join(dataDir, 'crewbot-workspaces', 'chief', 'same-name.txt');
  await assert.rejects(lstat(path), { code: 'ENOENT' });
  assert.equal(nextRequests, 1);
  const approve = { allow: true, argHash: pending.approval.argHash, callId: pending.approval.call.id, approvalId: pending.approval.approvalId };
  assert.equal((await call(ctl(job.id, '/approval'), approve, false))[0], 401);
  assert.equal((await call(ctl(job.id, '/approval'), { ...approve, argHash: '0'.repeat(64) }))[0], 409);
  await assert.rejects(lstat(path), { code: 'ENOENT' });
  assert.equal((await call(ctl(job.id, '/approval'), approve))[0], 200);
  assert.equal((await waitState(call, job.id, 'completed')).result, '确认写入');
  assert.equal(await readFile(path, 'utf8'), 'QA-ONLY-ISOLATED-FIXTURE');
  const [, peer] = await call(work, { botId: 'other', goal: '读取自己工作区同名文件', requestId: requestId() });
  assert.equal((await waitState(call, peer.id, 'completed')).result, '另一个工作区不可读');
  assert.doesNotMatch((await call(ctl(peer.id, '/events')))[1], /QA-ONLY-ISOLATED-FIXTURE/);
});

test('生产门禁：同一份路径及字节再次提审时不能重放上一条批准', async t => {
  const dataDir = await tmp(t);
  const app = await startServer({ dataDir, token, bots, crewModel: async ({ items }) => {
    const n = items.filter(i => i.kind === 'result').length;
    if (n >= 2) return { text: '完成' };
    return { call: { id: 'create-QA-' + (n + 1), name: 'create_file', args: { path: 'receipt.txt', content: '合成相同内容' } } };
  } });
  t.after(() => app.close());
  const call = client(app.url);
  const [, job] = await call(work, { botId: 'chief', goal: '模拟两次同参数动作', requestId: requestId() });
  const p = (await waitState(call, job.id, 'awaiting_approval')).approval;
  const old = { allow: true, argHash: p.argHash, callId: p.call.id, approvalId: p.approvalId };
  assert.equal((await call(ctl(job.id, '/approval'), old))[0], 200);
  const second = await waitFor(async () => {
    const [, item] = await call(ctl(job.id));
    return item.approval?.call.id === 'create-QA-2' ? item.approval : null;
  }, '同一参数的下一次审批未出现');
  assert.equal(second.argHash, p.argHash, 'fixture must exercise identical action data in a distinct call');
  assert.equal((await call(ctl(job.id, '/approval'), old))[0], 409);
  assert.equal((await call(ctl(job.id)))[1].state, 'awaiting_approval');
});

test('生产门禁：进程异常退出后仅记工作任务中断，不重发模型', async t => {
  const dataDir = await tmp(t);
  const moduleUrl = new URL('../src/server.mjs', import.meta.url).href;
  const script = `
    import { startServer } from ${JSON.stringify(moduleUrl)};
    const server = await startServer({dataDir:${JSON.stringify(dataDir)},token:${JSON.stringify(token)},bots:${JSON.stringify(bots)},crewModel:async()=>await new Promise(()=>{})});
    console.log('LISTEN:' + server.url);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore','pipe','pipe'], windowsHide: true });
  const exited = once(child, 'exit');
  exited.catch(() => {});
  child.stderr.resume();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited.catch(() => {});
  });
  const lines = createInterface({ input: child.stdout });
  const address = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5000) }).then(([line]) => { assert.match(line, /^LISTEN:http:/); return line.slice(7); }),
    exited.then(([code]) => assert.fail('合成工作进程未启动：' + code)),
  ]);
  const first = client(address);
  const idempotencyKey = requestId();
  const input = { botId: 'chief', goal: '模拟模型请求飞行中崩溃', requestId: idempotencyKey };
  const [, running] = await first(work, input);
  await waitState(first, running.id, 'running');
  child.kill('SIGKILL');
  await exited;
  let executions = 0;
  const reopened = await startServer({ dataDir, token, bots, crewModel: async () => { executions++; return { text: '不该重发' }; } });
  t.after(() => reopened.close());
  const now = client(reopened.url);
  await waitState(now, running.id, 'interrupted');
  assert.equal((await now(work, input))[1].id, running.id);
  const [, log] = await now(ctl(running.id, '/events'));
  assert.equal(log.trim().split('\n').map(JSON.parse).at(-1).payload.automaticRetry, false);
  assert.equal(executions, 0);
});

test('生产门禁：库存触顶必须明确报抽样，不能因为忽略目录说查全', async t => {
  const folder = await tmp(t);
  for (let n = 0; n < 181; n++) {
    const sub = join(folder, 'dir-' + String(n).padStart(3, '0'));
    await mkdir(sub);
    await writeFile(join(sub, 'entry.mjs'), 'export const synthetic = true;');
  }
  const result = await inspectTree({ root: folder, action: 'inventory' });
  assert.ok(result.files.length <= 350);
  // With this input, coverage is acceptable only if all 181 are actually
  // returned or the directory limit is explicitly disclosed as incomplete.
  assert.ok(result.files.length === 181 || result.complete === false,
    'inventoried ' + result.files.length + ' / 181 but reported complete=true');
});

test('生产门禁：Ticket 的来源不由请求改写，产物仅挂在原工单，结案不重复', async t => {
  const folder = await tmp(t);
  const source = join(folder, 'approved');
  await mkdir(source);
  await writeFile(join(source, 'fixture.mjs'), 'export const fixture = "synthetic-only";');
  await writeFile(join(source, '.env'), 'SYNTHETIC_EXCLUDE_MARKER=not-user-data');
  const app = await startServer({ dataDir: join(folder, 'state'), token, bots, analysisSources: { fixture: source } });
  t.after(() => app.close());
  const call = client(app.url);
  assert.equal((await call('/api/tickets', undefined, false))[0], 401);
  assert.deepEqual((await call('/api/tickets'))[1].sources, ['fixture']);
  assert.doesNotMatch(JSON.stringify((await call('/api/tickets'))[1]), /crew-production-qa/);
  const input = { source: 'fixture', title: '合成来源对账', action: 'inventory', path: '', requestId: requestId() };
  assert.equal((await call('/api/tickets', { ...input, source: folder }))[0], 400);
  const [created, ticket] = await call('/api/tickets', input);
  assert.equal(created, 202);
  const path = '/api/tickets/' + ticket.id;
  const threadPath = '/api/threads/' + ticket.thread + '/events';
  assert.equal((await call('/api/tickets', input))[1].id, ticket.id);
  assert.equal((await call('/api/threads/' + randomUUID() + '/events', { action:'file', path:'fixture.mjs', requestId:requestId() }))[0], 404);
  const initial = await waitFor(async () => {
    const [, status] = await call(path);
    return status.events[0]?.state === 'completed' ? status.events[0] : null;
  }, '合成来源清单未完成');
  const artifact = path + '/artifacts/' + initial.id;
  assert.equal((await call(artifact, undefined, false))[0], 401);
  assert.equal((await call('/api/tickets/' + randomUUID() + '/artifacts/' + initial.id))[0], 404);
  const [artifactCode, tree] = await call(artifact);
  assert.equal(artifactCode, 200);
  assert.deepEqual(tree.files.map(f => f.path), ['fixture.mjs']);
  assert.doesNotMatch(JSON.stringify(tree), /SYNTHETIC_EXCLUDE_MARKER/);
  const follow = { action:'file', path:'fixture.mjs', requestId:requestId() };
  assert.equal((await call(threadPath, follow))[0], 202);
  assert.equal((await call(threadPath, follow))[1].events.length, 2);
  const done = await waitFor(async () => {
    const [, status] = await call(path);
    return status.events[1]?.state === 'completed' ? status.events[1] : null;
  }, '同一 Thread 的第二轮未完成');
  assert.equal(done.checkpoint.previous, initial.id);
  const finalPath = path + '/final';
  assert.equal((await call(finalPath, {}, false))[0], 401);
  const receiptPath = join(folder, 'state', 'crewbot-artifacts', ticket.id, initial.checkpoint.artifact);
  const savedBytes = await readFile(receiptPath);
  await writeFile(receiptPath, Buffer.concat([savedBytes, Buffer.from(' ')]));
  try {
    assert.equal((await call(finalPath, {}))[0], 409);
    assert.equal((await call(path))[1].final, null);
  } finally {
    await writeFile(receiptPath, savedBytes);
  }
  const [finalCode, final] = await call(finalPath, {});
  assert.equal(finalCode, 200);
  assert.equal(final.status, 'completed');
  assert.equal(final.evidence.length, 2);
  assert.equal((await call(finalPath, {}))[1].messageId, final.messageId);
  assert.equal((await call(threadPath, { ...follow, requestId:requestId() }))[0], 409);
});

test('生产门禁：真实 Linux 本地隔离仅在内核自检通过后读取合成目录', async t => {
  const { checkLocalIsolation, runLocalTool } = await import('../src/crew/local-exec.mjs');
  const top = await tmp(t);
  const workspace = join(top, 'allowed');
  await mkdir(workspace);
  await writeFile(join(workspace, 'synthetic.md'), '合成\n');
  const input = { root: workspace };
  let isolation;
  try { isolation = await checkLocalIsolation(input); }
  catch (error) {
    if (error?.code === 'UNSUPPORTED' || error?.code === 'BOUNDARY') {
      t.skip('真实隔离不可用；本机工具应保持不可交付：' + error.code);
      await assert.rejects(runLocalTool({...input,action:'read_text',args:{path:'synthetic.md'}}),
        e => ['UNSUPPORTED','BOUNDARY'].includes(e?.code));
      return;
    }
    throw error;
  }
  assert.deepEqual(isolation, { socketDenied: true, readOnlyMount: true });
  const output = await runLocalTool({ ...input, action: 'read_text', args: { path: 'synthetic.md' } });
  assert.equal(output.text, '合成\n');
  assert.equal(output.bytes, Buffer.byteLength('合成\n'));
  assert.equal(output.truncated, false);
});
