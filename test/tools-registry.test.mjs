import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer, validateBots } from '../src/server.mjs';
import { describeCall, useTool } from '../src/crew/workspace.mjs';
import { browserExecutable } from '../src/crew/browser.mjs';
import { accessSync } from 'node:fs';

const token = 'tools-registry-synthetic-token-0123456789abcdef';
const until = async (predicate, label = '未达到预期状态') => {
  for (let i = 0; i < 300; i++) { const x = predicate(); if (x) return x; await sleep(5); }
  throw new Error(label);
};

test('validateBots 工具白名单改注册表枚举：默认零工具，未登记工具拒绝', () => {
  const plain = validateBots([{ id: 'chief', name: '胖蹲', backend: 'api' }]);
  assert.deepEqual(plain[0].tools, [], '默认仍零工具');
  assert.throws(() => validateBots([{ id: 'chief', name: '胖蹲', backend: 'api', tools: ['make_me_sandwich'] }]), /工具权限/);
  const rich = validateBots([{ id: 'chief', name: '胖蹲', backend: 'api', tools: ['read_file', 'edit_file', 'delete_file', 'web_fetch', 'web_search', 'run_command', 'mcp_call', 'webhook_post', 'browser_open', 'browser_click', 'browser_submit', 'browser_fill', 'browser_read', 'create_file'] }]);
  assert.equal(rich[0].tools.length, 14, '注册表内全部工具可配');
  // 白名单外字段与敏感配置校验保留。
  assert.throws(() => validateBots([{ id: 'chief', name: '胖蹲', backend: 'api', webhooks: ['ftp://x'] }]), /webhook/);
  assert.throws(() => validateBots([{ id: 'chief', name: '胖蹲', backend: 'api', browser: { executable: '   ' } }]), /浏览器/);
});

test('edit_file / delete_file：逐次审批 + 写后读回 / 回收站语义', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tools-ws-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const botId = 'alpha';
  await mkdir(join(root, botId));
  await writeFile(join(root, botId, 'doc.txt'), '第一版内容', 'utf8');
  const edit = call => useTool({ root, botId, call, approvedHash: describeCall(call).argHash });
  // 未批准拒绝（审批闸）。
  await assert.rejects(useTool({ root, botId, call: { id: 'e1', name: 'edit_file', args: { path: 'doc.txt', content: '第二版' } } }), /尚未批准/);
  // 不存在文件不可整文替换（edit 只针对已有文件）。
  await assert.rejects(edit({ id: 'e2', name: 'edit_file', args: { path: 'ghost.txt', content: 'x' } }), /ENOENT|只允许读取/);
  // 整文替换 + 读回核验。
  const edited = await edit({ id: 'e3', name: 'edit_file', args: { path: 'doc.txt', content: '第二版内容' } });
  assert.equal(edited.verified, true);
  assert.equal(await readFile(join(root, botId, 'doc.txt'), 'utf8'), '第二版内容');
  // delete_file 归 destructive，逐次审批；移入 .trash/ 且内容可在回收站查回，永不真删。
  assert.equal(describeCall({ id: 'd0', name: 'delete_file', args: { path: 'doc.txt' } }).decision, 'require_approval');
  await assert.rejects(useTool({ root, botId, call: { id: 'd1', name: 'delete_file', args: { path: 'doc.txt' } } }), /尚未批准/);
  const deleted = await edit({ id: 'd2', name: 'delete_file', args: { path: 'doc.txt' } });
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.trash, true);
  await assert.rejects(readFile(join(root, botId, 'doc.txt'), 'utf8'), { code: 'ENOENT' });
  const trash = await readdir(join(root, botId, '.trash'));
  assert.equal(trash.length, 1);
  assert.equal(await readFile(join(root, botId, '.trash', trash[0]), 'utf8'), '第二版内容', '回收站保留原内容');
});

test('web_fetch / web_search 归 read 可重放：禁重定向、上限与端点配置诚实报错', async t => {
  const root = await mkdtemp(join(tmpdir(), 'tools-web-'));
  t.after(async () => { mock.closeAllConnections(); await new Promise(r => mock.close(r)); await rm(root, { recursive: true, force: true }); });
  assert.equal(describeCall({ id: 'w0', name: 'web_fetch', args: { url: 'https://x.test/' } }).decision, 'allow', 'read 类放行');
  let hits = 0;
  const mock = createServer((req, res) => {
    hits++;
    if (req.url === '/bounce') { res.writeHead(302, { location: 'https://x.test/elsewhere' }); return res.end(); }
    if (req.url.startsWith('/search')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ results: [{ title: '合成条目', url: 'https://x.test/a', snippet: '合成摘要' }] })); }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('合成页面内容');
  });
  mock.listen(0, '127.0.0.1');
  await new Promise(r => mock.once('listening', r));
  const url = 'http://127.0.0.1:' + mock.address().port;
  const { webFetch, webSearch } = await import('../src/crew/webtools.mjs');
  const got = await webFetch({ call: { id: 'w1', name: 'web_fetch', args: { url: url + '/page' } } });
  assert.equal(got.status, 200);
  assert.match(got.text, /合成页面内容/);
  await assert.rejects(webFetch({ call: { id: 'w2', name: 'web_fetch', args: { url: url + '/bounce' } } }), /重定向/);
  await assert.rejects(webSearch({ call: { id: 'w3', name: 'web_search', args: { query: '合成检索' } }, env: {} }), /CREWBOT_SEARCH_URL/);
  const found = await webSearch({ call: { id: 'w4', name: 'web_search', args: { query: '合成检索' } }, env: { CREWBOT_SEARCH_URL: url + '/search' } });
  void found;
  assert.equal(hits >= 2, true);
});

test('run_command：无白名单诚实拒绝；白名单命中可执行并脱密钥；审批闸必经', async t => {
  const { runCommand, commandTemplates } = await import('../src/crew/command.mjs');
  assert.throws(() => commandTemplates({}), /命令模板白名单/);
  await assert.rejects(runCommand({ bot: {}, call: { id: 'c0', name: 'run_command', args: { command: 'echo hi' } } }), /白名单/);
  const bot = { id: 'chief', commands: ['node -e {arg}'] };
  await assert.rejects(runCommand({ bot, call: { id: 'c1', name: 'run_command', args: { command: 'del /q everything' } } }), /白名单/, '白名单外命令不执行');
  const ok = await runCommand({ bot, call: { id: 'c2', name: 'run_command', args: { command: 'node -e process.stdout.write(String(6*7))' } } });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout, '42');
  // 脱密钥：敏感环境变量不进入子进程。
  const secret = await runCommand({ bot, call: { id: 'c3', name: 'run_command', args: { command: 'node -e process.stdout.write(String(process.env.SYNTHETIC_SECRET_KEY === undefined))' } }, env: { ...process.env, SYNTHETIC_SECRET_KEY: 'not-to-leak', PATH: process.env.PATH } });
  assert.equal(secret.stdout, 'true', '敏感环境变量已脱');
  // 审批闸：command 类必须逐次审批（注册表 never_auto）。
  assert.equal(describeCall({ id: 'c4', name: 'run_command', args: { command: 'node -v' } }).decision, 'require_approval');
});

test('webhook_post：URL 按 Bot 白名单，逐次审批、无常设；未登记地址不发送', async t => {
  const { webhookPost } = await import('../src/crew/outbound.mjs');
  await assert.rejects(webhookPost({ bot: {}, call: { id: 'h0', name: 'webhook_post', args: { url: 'https://x/hook', body: '{}' } } }), /白名单/);
  let received = null;
  const mock = createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => { received = body; res.writeHead(200); res.end('{"ok":true}'); });
  });
  mock.listen(0, '127.0.0.1');
  await new Promise(r => mock.once('listening', r));
  t.after(async () => { mock.closeAllConnections(); await new Promise(r => mock.close(r)); });
  const url = 'http://127.0.0.1:' + mock.address().port + '/hook';
  const bot = { id: 'chief', webhooks: [url] };
  await assert.rejects(webhookPost({ bot, call: { id: 'h1', name: 'webhook_post', args: { url: url + '-elsewhere', body: '{}' } } }), /白名单/, '白名单外不发送');
  const sent = await webhookPost({ bot, call: { id: 'h2', name: 'webhook_post', args: { url, body: '{"kind":"synthetic"}' } } });
  assert.equal(sent.delivered, true);
  assert.equal(JSON.parse(received).kind, 'synthetic');
  assert.equal(describeCall({ id: 'h3', name: 'webhook_post', args: { url, body: '{}' } }).decision, 'require_approval', '外发逐次审批');
});

test('mcp_call：未配置 MCP 服务器诚实拒绝，不冒充成功', async t => {
  const { mcpCall } = await import('../src/crew/mcp.mjs');
  await assert.rejects(mcpCall({ bot: {}, call: { id: 'm0', name: 'mcp_call', args: { server: 'srv', tool: 't' } } }), /MCP 服务器/);
  assert.equal(describeCall({ id: 'm1', name: 'mcp_call', args: { server: 'srv', tool: 't' } }).decision, 'require_approval', 'MCP 默认按外发保守审批');
});

test('浏览器工具：一允许（browser_open 注册表 read 可重放）一受阻（找不到浏览器诚实报错）', async t => {
  // 一允许：browser_open / browser_read 归 read、rerunnable，无需审批。
  assert.equal(describeCall({ id: 'b0', name: 'browser_open', args: { url: 'https://example.test/' } }).decision, 'allow');
  assert.equal(describeCall({ id: 'b1', name: 'browser_read', args: {} }).decision, 'allow');
  assert.equal(describeCall({ id: 'b2', name: 'browser_submit', args: { selector: '#login' } }).decision, 'require_approval');
  // 一受阻：显式配置的浏览器不存在 → 诚实报错，不冒充成功。
  const ghost = { id: 'chief', browser: { executable: 'C:/definitely/not/here/browser.exe' } };
  await assert.rejects((async () => browserExecutable(ghost, {}))(), /浏览器/);
  const { browserAction } = await import('../src/crew/browser.mjs');
  await assert.rejects(browserAction({ bot: ghost, call: { id: 'b3', name: 'browser_open', args: { url: 'https://example.test/' } } }), /浏览器/);
  // 未配置且环境没有候选时同样诚实受阻；本机若已装 Edge（缺省探测命中）则按设计放行探测路径，此处跳过该分支。
  let edgeFound = false;
  for (const probe of ['C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe']) {
    try { accessSync(probe); edgeFound = true; } catch {}
  }
  if (!edgeFound && !process.env.CREWBOT_BROWSER) {
    await assert.rejects(browserAction({ bot: {}, call: { id: 'b4', name: 'browser_open', args: { url: 'https://example.test/' } } }), /浏览器/);
  } else {
    t.skip('本机已有 Edge 缺省探测候选，未配置分支按设计不会受阻');
  }
});

test('端到端：全部新工具经注册表与审批闸，浏览器受阻场景在真实服务里诚实落账', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'tools-e2e-'));
  let app;
  t.after(async () => { if (app) await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const bots = [
    { id: 'ghost', name: '无浏览器岗', backend: 'api', tools: ['browser_open'], browser: { executable: 'C:/definitely/not/here/browser.exe' } },
  ];
  let modelCalls = 0;
  app = await startServer({ dataDir, token, bots, crewModel: async ({ items }) => {
    modelCalls++;
    if (items.some(i => i.kind === 'result')) return { text: '浏览器受阻如实回执' };
    return { call: { id: 'open-1', name: 'browser_open', args: { url: 'https://example.test/' } } };
  } });
  const h = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const job = await (await fetch(app.url + '/api/work', { method: 'POST', headers: h, body: JSON.stringify({ botId: 'ghost', goal: '打开合成页面', requestId: 'br-1' }) })).json();
  // browser_open 是 read 类：无需审批，直接执行并诚实报错（工具回执带 error）。
  const done = await until(async () => {
    const r = await (await fetch(app.url + '/api/work/' + job.id, { headers: h })).json();
    return ['completed', 'failed', 'blocked'].includes(r.state) && r;
  }, '浏览器受阻任务未收尾');
  assert.equal(done.state, 'completed', 'read 类工具失败按工具错误落账，不冻结任务');
  assert.equal(done.verification.state, 'tool_errors');
  const events = await (await fetch(app.url + '/api/work/' + job.id + '/events', { headers: h })).text();
  assert.match(events, /tool\.result/);
  assert.doesNotMatch(events, /冒充|fake-success/);
  assert.equal(modelCalls, 2, '模型取得诚实回执后收尾');
});
