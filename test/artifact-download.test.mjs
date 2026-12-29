import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../src/server.mjs';

const ownerToken = 'synthetic-local-owner-token-0123456789abcdef';
const until = async (predicate, label, ms = 10000) => {
  const expiry = Date.now() + ms;
  do {
    const hit = await predicate();
    if (hit) return hit;
    await sleep(20);
  } while (Date.now() < expiry);
  assert.fail('未观察到：' + label);
};

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-artifact-'));
  let workSeq = 0;
  const crewModel = async ({ items }) => {
    if (items.some(i => i.kind === 'result')) return { text: '产物任务完成' };
    workSeq += 1;
    // 第二单写入子目录，覆盖多段路径下载。
    const path = workSeq === 1 ? '验收产物.txt' : '子目录/明细-' + workSeq + '.txt';
    return { call: { id: 'w' + workSeq, name: 'create_file', args: { path, content: '产物内容第' + workSeq + '号：验收交付。\n' } } };
  };
  const server = await startServer({
    dataDir, token: ownerToken, host: '127.0.0.1', port: 0, synthetic: true, crewModel,
    bots: [{ id: 'chief', primary: true, name: '胖蹲', role: '总调度', backend: 'synthetic', tools: ['create_file'] }],
  });
  t.after(async () => { await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  // create_file 不建父目录：子目录产物需要工作区里已有该目录。
  await mkdir(join(dataDir, 'crewbot-workspaces', 'chief', '子目录'), { recursive: true });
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
    return { status: response.status, headers: response.headers, raw, body: type.includes('application/json') ? JSON.parse(raw) : raw };
  };
  const runWork = async goal => {
    const made = await request('/api/work', { body: { botId: 'chief', goal, requestId: randomUUID() } });
    assert.equal(made.status, 202, JSON.stringify(made.body));
    const id = made.body.id;
    const awaiting = await until(async () => {
      const task = await request('/api/work/' + encodeURIComponent(id));
      return task.body?.state === 'awaiting_approval' && task.body;
    }, '任务停在待审：' + goal);
    const approve = await request('/api/work/' + encodeURIComponent(id) + '/approval',
      { body: { approvalId: awaiting.approval.approvalId, argHash: awaiting.approval.argHash, allow: true } });
    assert.ok(approve.status < 300, JSON.stringify(approve.body));
    const done = await until(async () => {
      const task = await request('/api/work/' + encodeURIComponent(id));
      return task.body?.state === 'completed' && task.body;
    }, '任务完成：' + goal);
    return { id, done };
  };
  const artifactPathOf = async id => {
    const events = await request('/api/work/' + encodeURIComponent(id) + '/events');
    const rows = events.body.trim().split('\n').map(line => JSON.parse(line));
    return rows.find(x => x.event === 'tool.result').payload.output.path;
  };
  return { request, runWork, artifactPathOf, dataDir };
}

test('产物下载：正常下载带 attachment 头，内容与写入一致；子目录路径可用', async t => {
  const f = await fixture(t);
  const { id } = await f.runWork('写验收产物');
  const artifactPath = await f.artifactPathOf(id);
  assert.equal(artifactPath, '验收产物.txt');
  const download = await f.request('/api/work/' + encodeURIComponent(id) + '/artifacts/' + encodeURIComponent(artifactPath));
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition') ?? '', /^attachment;/, '必须以附件形式下发');
  const encoded = (download.headers.get('content-disposition') ?? '').match(/filename\*=UTF-8''([^;]+)/);
  assert.ok(encoded, '带 RFC 5987 文件名');
  assert.equal(decodeURIComponent(encoded[1]), artifactPath, '文件名与产物路径一致');
  assert.equal(download.body, '产物内容第1号：验收交付。\n', '内容与写入一致');

  const second = await f.runWork('写子目录产物');
  const subPath = await f.artifactPathOf(second.id);
  const sub = await f.request('/api/work/' + encodeURIComponent(second.id) + '/artifacts/' + encodeURIComponent(subPath));
  assert.equal(sub.status, 200);
  assert.equal(sub.body, '产物内容第2号：验收交付。\n');
});

test('产物下载：越界与无效路径拒绝（4xx），未知任务 404', async t => {
  const f = await fixture(t);
  const { id } = await f.runWork('写越界对照产物');
  const base = '/api/work/' + encodeURIComponent(id) + '/artifacts/';
  const escapes = [
    encodeURIComponent('../逃逸.txt'),
    encodeURIComponent('a/../..//逃逸.txt'),
    encodeURIComponent('..\\逃逸.txt'),
    encodeURIComponent('..%2F逃逸.txt'),
  ];
  for (const escape of escapes) {
    const denied = await f.request(base + escape);
    assert.ok(denied.status >= 400 && denied.status < 500, escape + ' 应被拒绝，实际 ' + denied.status);
  }
  const missing = await f.request(base + encodeURIComponent('没有这个文件.txt'));
  assert.equal(missing.status, 404);
  const unknownTask = await f.request('/api/work/' + encodeURIComponent('no-such-task') + '/artifacts/' + encodeURIComponent('x.txt'));
  assert.equal(unknownTask.status, 404);
  // 分析单产物路由不受影响：仍由 router.artifact 接管并返回 404。
  const analysis = await f.request('/api/tickets/' + encodeURIComponent(randomUUID()) + '/artifacts/' + encodeURIComponent(randomUUID()));
  assert.equal(analysis.status, 404);
  assert.match(analysis.body.error ?? '', /产物|Ticket/);
});

// Grok 口径（学习记录 §1.2⑦）：产物「过大回退」——超 64KiB 或非文本不再 400，
// 改流式直出（attachment），64MiB 以上仍拒绝。
test('产物下载：超 64KiB 文件流式直出，内容与写入一致', async t => {
  const f = await fixture(t);
  const { id } = await f.runWork('流式对照任务');
  const big = Array.from({ length: 20000 }, (_, i) => '第' + i + '行：流式下载验收内容，确保整体超过 64KiB 上限。\n').join('');
  assert.ok(Buffer.byteLength(big) > 65536, '测试文件确实超 64KiB');
  await writeFile(join(f.dataDir, 'crewbot-workspaces', 'chief', '流式大文件.txt'), big, 'utf8');
  const download = await f.request('/api/work/' + encodeURIComponent(id) + '/artifacts/' + encodeURIComponent('流式大文件.txt'));
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition') ?? '', /^attachment;/, '流式产物仍以附件下发');
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.equal(download.body, big, '流式内容与写入一致');
});

test('产物下载：超过 64MiB 上限拒绝', async t => {
  const f = await fixture(t);
  const { id } = await f.runWork('超大对照任务');
  // 稀疏文件写到 64MiB+1 字节，只为触发上限校验。
  const handle = await open(join(f.dataDir, 'crewbot-workspaces', 'chief', '超大.bin'), 'w');
  await handle.truncate(64 * 1024 * 1024 + 1);
  await handle.close();
  const refused = await f.request('/api/work/' + encodeURIComponent(id) + '/artifacts/' + encodeURIComponent('超大.bin'));
  assert.equal(refused.status, 400);
  assert.match(refused.body.error ?? '', /超过 64MiB 上限/, '错误消息写明上限');
});

test('交付后另一个任务修改同名文件，原单下载仍是核验时版本', async t=>{
  const f=await fixture(t);
  const {id,done}=await f.runWork('保留首稿');
  const file=done.verification.verifiedArtifacts[0];
  await writeFile(join(f.dataDir,'crewbot-workspaces','chief',file.path),'这是另一份工作');
  const saved=await f.request('/api/work/'+id+'/artifacts/'+encodeURIComponent(file.path));
  assert.equal(saved.status,200);
  assert.equal(saved.body,'产物内容第1号：验收交付。\n');
});
