// 重启四情形验收（W5）——独立验收脚本，不进每波 node --test 门禁。
//
// 运行方式：node test/restart-acceptance.mjs（scripts.test 的显式 glob 是 test/**/*.test.mjs，
// 本文件名不带 .test.mjs，不会被自动门禁卷入；仅由验收步骤显式运行。）
//
// 查账口径：绝不问进程自述。直接用 node:sqlite 打开 pangdun.sqlite（W1 后单一库：
// tickets / crew_events / message_outbox / runtime_owner），回执看统一 tickets 表的 final 列
// （W1 迁移后原 ticket_finals 内容就在 tickets.final，不再查旧表名）。
//
// 四情形，各「先杀进程再查账」（SIGKILL=真实断电，无任何善后 close）：
//   情形1 受理后未完成即重启（chat：queued/running→SIGKILL→重启自动续跑完成）；
//   情形2 做到一半重启（work：写入在途、pending 已写 attemptedAt→SIGKILL→重启转 blocked 交人）；
//   情形3 结果已存盘回执未确认即重启（work：final 已写入、SSE 未送达→SIGKILL→重启同一回执补发去重，不生成第二条）；
//   情形4 看门狗启了新进程而旧进程还活着（真实 superviseService 接管；账面 PID 消失而旧进程存活→新进程拿锁；
//         本情形题设即「旧进程未退出」，无断电杀进程步骤，查账在接管完成后进行）。
//
// 断言分派（适用全部四情形）：
//   ① 不开第二张工单（tickets 计数不变＋request_id 无第二行）；
//   ② 确认完成的步骤不重做（crew_events tool.call 按 callId 不增）；
//   ③ 最终回执只一份（tickets.final 非空行数：情形1/3/4=1；情形2 写入结果不明按裁决2 必须等人工，
//      不得自动出回执，=0）；
//   ④ 情形1–3=重启未自动重发任何已完成步骤的调用且落盘结果消息不重复（messages 计数不变）；
//     情形4=仅一个进程持 runtime_owner 锁且另一进程 events 零新增。
//
// 自足性：每情形独立 mkdtemp 临时数据目录、PANGDUN_PORT=0 随机端口、PANGDUN_SYNTHETIC=1 合成模式。
// 情形2 生成一次性运行器进临时目录（不入产品仓）：真实 openCrew 全链，仅注入「永不返回的工具」
// 让工单稳定停在写入在途态，使断电窗口确定可复现（合成模式内置模型/工具都是毫秒级，外杀追不上）。
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { superviseService } from '../src/crew/watchdog.mjs';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI_ENTRY = join(repoRoot, 'src', 'cli.mjs');
const LEDGER_FILE = 'pangdun.sqlite';
const TOKEN = 'restart-acceptance-local-owner-token-0123456789abcdef';
const GHOST_PID = 2147483647; // 真实系统不会分配的 PID（watchdog 门禁同款口径）
const URL_LINE = /胖蹲已启动：(http:\/\/127\.0\.0\.1:(\d+))/;
const token9 = () => randomBytes(6).toString('hex');

// —— 断言收集 ——
const newScenario = title => ({ title, checks: [] });
const add = (sc, group, label, ok, detail = '') => {
  sc.checks.push({ group, label, ok: !!ok, detail });
  console.log('    ' + (ok ? 'PASS' : 'FAIL') + ' [' + group + '] ' + label + (detail ? ' — ' + detail : ''));
};
const expect = (sc, group, label, actual, wanted) =>
  add(sc, group, label, actual === wanted, '实际=' + JSON.stringify(actual) + '，期望=' + JSON.stringify(wanted));
const cell = (sc, group) => {
  const sub = sc.checks.filter(c => c.group === group);
  return sub.length ? (sub.every(c => c.ok) ? 'PASS' : 'FAIL') : '—';
};

// —— 进程小件（全部子进程：隔离数据目录＋port 0＋合成模式，绝不碰真实用户数据）——
const kids = new Set();
function spawnNode(args, { cwd, dataDir } = {}) {
  const env = { ...process.env, PANGDUN_SYNTHETIC: '1', PANGDUN_TOKEN: TOKEN, PANGDUN_PORT: '0' };
  delete env.CREWBOT_RELAY_URL;
  if (dataDir) env.PANGDUN_DATA = dataDir;
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  kids.add(child);
  let out = '', errOut = '';
  child.stdout.on('data', c => { out += c; });
  child.stderr.on('data', c => { errOut += c; });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, out: () => out, err: () => errOut, exit };
}
async function killHard(proc, label) {
  try { proc.child.kill('SIGKILL'); } catch {}
  const done = await Promise.race([proc.exit, sleep(8000).then(() => null)]);
  if (!done) throw new Error('断电失败（进程未退出）：' + label);
  kids.delete(proc.child);
}
async function killAll(procs) {
  for (const p of procs) { try { p.child.kill('SIGKILL'); } catch {} }
  await Promise.race([Promise.all(procs.map(p => p.exit)), sleep(5000)]);
  for (const p of procs) kids.delete(p.child);
}
async function startService(dataDir, label) {
  const proc = spawnNode([CLI_ENTRY], { dataDir });
  const url = await waitFor(() => URL_LINE.exec(proc.out())?.[1] ?? null, {
    timeoutMs: 20000, label: label + ' 启动横幅未出现',
    bail: () => proc.child.exitCode !== null ? new Error(label + ' 提前退出 code=' + proc.child.exitCode + '\n' + proc.err()) : null,
  });
  await waitFor(async () => (await fetchJson(url, 'GET', '/healthz')).status === 200,
    { timeoutMs: 10000, label: label + ' /healthz 未就绪' });
  return { ...proc, url };
}
async function waitFor(fn, { timeoutMs, label, intervalMs = 100, bail }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const bad = bail?.();
    if (bad) throw bad;
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('等待超时（' + timeoutMs + 'ms）：' + label);
    await sleep(intervalMs);
  }
}
async function fetchJson(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { authorization: 'Bearer ' + TOKEN, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const exists = path => access(path).then(() => true, () => false);
async function makeDir(prefix) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  const cleanup = async () => {
    // SIGKILL 后句柄释放有竞态，重试到 7.5s，宁可多等也不留临时目录
    for (let i = 0; i < 25; i++) {
      try { await rm(path, { recursive: true, force: true }); return; } catch { await sleep(300); }
    }
  };
  return { path, cleanup };
}

// —— 查账（直接 node:sqlite 打开 pangdun.sqlite，不问进程）——
// 参数统一收数据目录，库文件固定为目录下的 pangdun.sqlite（单一库）。
function openAudit(dataDir) {
  const dbPath = join(dataDir, LEDGER_FILE);
  let db;
  try {
    db = new DatabaseSync(dbPath, { timeout: 5000 });
  } catch (error) {
    throw new Error('查账连接打开失败 path=' + dbPath + ' code=' + (error?.code ?? '-') + ' cause=' + (error?.cause?.code ?? error?.cause ?? '-'));
  }
  db.exec('PRAGMA busy_timeout=5000;');
  const bind = (sql, ...args) => db.prepare(sql).get(...args);
  return {
    close: () => db.close(),
    ticketsTotal: () => bind('SELECT count(*) n FROM tickets').n,
    requestRows: rid => bind('SELECT count(*) n FROM tickets WHERE request_id=?', rid).n,
    finalCount: rid => bind('SELECT count(*) n FROM tickets WHERE request_id=? AND final IS NOT NULL', rid).n,
    finalText: rid => bind('SELECT final FROM tickets WHERE request_id=? AND final IS NOT NULL', rid)?.final ?? null,
    taskRow: rid => bind('SELECT state, block_reason FROM tickets WHERE request_id=?', rid) ?? null,
    pendingOf: rid => { const r = bind('SELECT pending FROM tickets WHERE request_id=?', rid); return r?.pending ? JSON.parse(r.pending) : null; },
    messagesTotal: () => bind('SELECT count(*) n FROM messages').n,
    assistantRows: taskId => bind("SELECT count(*) n FROM messages WHERE task_id=? AND role='assistant'", taskId).n,
    outboxTotal: () => bind('SELECT count(*) n FROM message_outbox').n,
    crewEventsTotal: () => bind('SELECT count(*) n FROM crew_events').n,
    crewMaxSeq: () => bind('SELECT COALESCE(MAX(seq),0) m FROM crew_events').m,
    toolCallMap: () => Object.fromEntries(db.prepare(
      "SELECT json_extract(payload,'$.callId') k, count(*) n FROM crew_events WHERE event='tool.call' GROUP BY k").all().map(r => [r.k, r.n])),
    eventsAfter: seq => db.prepare('SELECT seq, event FROM crew_events WHERE seq>? ORDER BY seq').all(seq),
    appEventsTotal: () => bind('SELECT count(*) n FROM app_events').n,
    ownerPid: () => bind('SELECT pid FROM runtime_owner WHERE singleton=1')?.pid ?? null,
    ownerRows: () => bind('SELECT count(*) n FROM runtime_owner').n,
    setOwnerPid: pid => db.prepare('UPDATE runtime_owner SET pid=? WHERE singleton=1').run(pid),
  };
}
function withAudit(dbPath, fn) {
  const a = openAudit(dbPath);
  try { return fn(a); } finally { a.close(); }
}
function snapshot(dbPath, requestId) {
  return withAudit(dbPath, a => ({
    tickets: a.ticketsTotal(), requestRows: a.requestRows(requestId),
    finals: a.finalCount(requestId), final: a.finalText(requestId),
    taskRow: a.taskRow(requestId), messages: a.messagesTotal(), outbox: a.outboxTotal(),
    crewEvents: a.crewEventsTotal(), crewMaxSeq: a.crewMaxSeq(), appEvents: a.appEventsTotal(),
    toolCalls: a.toolCallMap(),
  }));
}
const ownerPid = dbPath => withAudit(dbPath, a => a.ownerPid());
const sameMap = (x, y) => JSON.stringify(x) === JSON.stringify(y);

// SSE 补发读取：连接 /api/events?since=<cursor>，读到回放结束标记 ': seq' 后断开，解析帧。
async function readSseReplay(base, since, timeoutMs = 8000) {
  const controller = new AbortController();
  const res = await fetch(base + '/api/events?since=' + since, { headers: { authorization: 'Bearer ' + TOKEN }, signal: controller.signal });
  if (res.status !== 200) throw new Error('SSE 补发读取失败：HTTP ' + res.status);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (!buf.includes(': seq') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
  } finally {
    try { await reader.cancel(); } catch {}
    controller.abort();
  }
  const frames = [];
  let cur = null;
  for (const raw of buf.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith(':')) continue;
    if (line === '') { if (cur) { frames.push(cur); cur = null; } continue; }
    const i = line.indexOf(':');
    const field = line.slice(0, i), value = line.slice(i + 1);
    if (field === 'id') (cur ??= {}).seq = Number(value);
    else if (field === 'event') (cur ??= {}).topic = value;
    else if (field === 'data') (cur ??= {}).data = JSON.parse(value);
  }
  if (cur) frames.push(cur);
  return frames;
}

// —— 情形2 运行器（生成进隔离临时目录，不入产品仓）——
function runnerSource() {
  const src = pathToFileURL(join(repoRoot, 'src')).href;
  return `// 重启验收情形2 一次性运行器（由 test/restart-acceptance.mjs 生成，不入产品仓）。
// 真实 openCrew 全链：提交、常设授权闸、pending 落账、crew_events 事件链、单一库账本；
// 仅注入「永不返回的工具」让工单稳定停在写入在途（attemptedAt 已落账），等验收脚本 SIGKILL 断电。
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { openLedger } from '${src}/ledger.mjs'
import { openCrew } from '${src}/crew/runtime.mjs'
import { validateBots } from '${src}/server.mjs'

const [dataDir, requestId] = process.argv.slice(2)
const dbPath = await openLedger({ dataDir })
const root = join(dataDir, 'crewbot-workspaces')
await mkdir(root, { recursive: true, mode: 0o700 })
const bots = validateBots([{ id: 'chief', name: '胖蹲', role: '合成调度', backend: 'synthetic', primary: true, tools: ['read_file', 'create_file'] }], true)
const crew = openCrew({
  dbPath, root, bots,
  tool: () => new Promise(() => {}),
  model: async () => ({ call: { id: 'sc2-pending-write', name: 'create_file', args: { path: 'sc2-artifact.txt', content: '重启验收情形2：写入在途即断电。' } }, responseId: 'resp-sc2' }),
  emit: () => {},
})
await crew.grantStanding({ botId: 'chief', action: 'create_file' })
const task = crew.submit({ botId: 'chief', goal: '重启验收情形2：工作单执行中，写入在途即断电。', requestId })
const deadline = Date.now() + 10000
for (;;) {
  const row = crew.get(task.id)
  if (row?.verification?.state === 'mutation_uncertain') { console.log('READY ' + task.id); break }
  if (Date.now() > deadline) { console.error('情形2 运行器未到达写入在途态：' + JSON.stringify(row?.verification ?? null)); process.exit(1) }
  await sleep(20)
}
setInterval(() => {}, 1 << 30)
`;
}

// —— 门禁排除自检：scripts.test 的显式 glob（test/**/*.test.mjs）不得卷入本验收脚本 ——
async function verifyGateExclusion() {
  const dir = await mkdtemp(join(tmpdir(), 'pangdun-glob-'));
  try {
    await mkdir(join(dir, 'test'), { recursive: true });
    await writeFile(join(dir, 'test', 'only-gate.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('glob 只收集 *.test.mjs', () => assert.ok(true));\n");
    await writeFile(join(dir, 'test', 'restart-acceptance.mjs'), '// 与验收脚本同名占位：不得被 scripts.test 的 glob 卷进 node --test。\n');
    const proc = spawnNode(['--test', '--test-timeout=60000', 'test/**/*.test.mjs'], { cwd: dir });
    const { code } = await proc.exit;
    const collected = /\btests (\d+)\b/.exec(proc.out())?.[1] ?? null;
    const ok = code === 0 && collected === '1';
    console.log((ok ? 'PASS' : 'FAIL') + ' [门禁排除] scripts.test 显式 glob（test/**/*.test.mjs）只收集 *.test.mjs'
      + '（实测收集=' + collected + '，restart-acceptance.mjs 未被卷入）');
    return { title: '门禁排除（scripts.test 显式 glob 不含本脚本）', checks: [{ group: '①', label: 'glob 排除', ok, detail: 'collected=' + collected }] };
  } finally {
    for (let i = 0; i < 10; i++) { try { await rm(dir, { recursive: true, force: true }); break; } catch { await sleep(200); } }
  }
}

// —— 情形1：受理后未完成即重启（chat：queued→SIGKILL→重启自动续跑完成）——
async function scenario1() {
  const sc = newScenario('情形1 受理后未完成即重启（chat：queued→SIGKILL→重启自动续跑完成）');
  const { path: dataDir, cleanup } = await makeDir('pangdun-restart-sc1-');
  const mine = [];
  try {
    const requestId = 'sc1-restart-' + token9();
    const text = '重启验收情形1：受理后未完成即断电。';
    const a = await startService(dataDir, '情形1 首进程');
    mine.push(a);
    const sent = await fetchJson(a.url, 'POST', '/api/rooms/dm:chief/messages', { text, botId: 'chief', requestId });
    const taskId = sent.json?.id;
    add(sc, '-', '受理 202 且带同一 request_id', sent.status === 202 && sent.json?.requestId === requestId && !!taskId, 'HTTP ' + sent.status);
    // 合成聊天全程约 2.2s（600+1600ms），400ms 处断电必然未完成
    await sleep(400);
    const before = snapshot(dataDir, requestId);
    add(sc, '-', '断电前置：受理后未完成（state∈queued/running）且仅 1 张工单、1 条用户消息',
      ['queued', 'running'].includes(before.taskRow?.state) && before.tickets === 1 && before.messages === 1,
      'state=' + before.taskRow?.state + '，tickets=' + before.tickets + '，messages=' + before.messages);
    await killHard(a, '情形1 首进程'); // 先杀进程……
    const b = await startService(dataDir, '情形1 重启进程'); // ……再重启并查账
    mine.push(b);
    await waitFor(async () => (await fetchJson(b.url, 'GET', '/api/tasks/' + taskId)).json?.state === 'completed',
      { timeoutMs: 15000, label: '情形1 重启后未自动续跑完成' });
    const retry = await fetchJson(b.url, 'POST', '/api/rooms/dm:chief/messages', { text, botId: 'chief', requestId });
    const after = snapshot(dataDir, requestId);
    add(sc, '①', '不开第二张工单（tickets 计数不变＋request_id 无第二行＋同号重提返回原单）',
      after.tickets === before.tickets && after.requestRows === 1 && retry.status === 202 && retry.json?.id === taskId,
      'tickets ' + before.tickets + '→' + after.tickets + '，request 行数=' + after.requestRows + '，同号重提 HTTP ' + retry.status);
    add(sc, '②', '确认完成的步骤不重做（chat 无工具步骤：tool.call 前后均 0，重启零新增）',
      Object.keys(before.toolCalls).length === 0 && Object.keys(after.toolCalls).length === 0,
      'tool.call ' + JSON.stringify(before.toolCalls) + '→' + JSON.stringify(after.toolCalls));
    expect(sc, '③', '最终回执只一份（tickets.final 非空行数=1）', after.finals, 1);
    add(sc, '④', '重启未自动重发已完成调用且落盘消息不重复（messages=用户1+助手1 无重复行，outbox=2，crew_events 保持 0）',
      after.messages === 2 && withAudit(dataDir, x => x.assistantRows(taskId)) === 1 && after.outbox === 2 && after.crewEvents === 0,
      'messages ' + before.messages + '→' + after.messages + '，outbox=' + after.outbox + '，crew_events=' + after.crewEvents);
    return sc;
  } finally { await killAll(mine); await cleanup(); }
}

// —— 情形2：做到一半重启（work：pending 写入已 attemptedAt→SIGKILL→重启转 blocked 交人）——
async function scenario2() {
  const sc = newScenario('情形2 做到一半重启（work：写入在途 attemptedAt→SIGKILL→重启转 blocked 交人）');
  const { path: dataDir, cleanup } = await makeDir('pangdun-restart-sc2-');
  const mine = [];
  try {
    const requestId = 'sc2-restart-' + token9();
    const runnerPath = join(dataDir, 'sc2-runner.mjs');
    await writeFile(runnerPath, runnerSource());
    const runner = spawnNode([runnerPath, dataDir, requestId]);
    mine.push(runner);
    const taskId = await waitFor(() => /READY ([0-9a-f-]{36})/.exec(runner.out())?.[1], {
      timeoutMs: 15000, label: '情形2 运行器未到达写入在途态',
      bail: () => runner.child.exitCode !== null ? new Error('情形2 运行器提前退出：' + runner.err()) : null,
    });
    const before = snapshot(dataDir, requestId);
    const pending = withAudit(dataDir, x => x.pendingOf(requestId));
    add(sc, '-', '断电前置：running＋pending 已写 attemptedAt＋恰好 1 条 tool.call',
      before.taskRow?.state === 'running' && !!pending?.attemptedAt && before.toolCalls['sc2-pending-write'] === 1,
      'state=' + before.taskRow?.state + '，attemptedAt=' + (pending?.attemptedAt ?? '无') + '，tool.call=' + JSON.stringify(before.toolCalls));
    await killHard(runner, '情形2 运行器（断电）'); // 先杀进程……
    const b = await startService(dataDir, '情形2 重启进程'); // ……再重启并查账
    mine.push(b);
    await waitFor(async () => {
      const r = await fetchJson(b.url, 'GET', '/api/work/' + taskId);
      return r.json?.state === 'blocked' && r.json?.blockReason === 'mutation_uncertain' ? r.json : null;
    }, { timeoutMs: 10000, label: '情形2 重启后未按裁决2 转 blocked(mutation_uncertain)' });
    const refuse = await fetchJson(b.url, 'POST', '/api/work/' + taskId + '/resume', { confirmed: true });
    const after = snapshot(dataDir, requestId);
    const newRows = withAudit(dataDir, x => x.eventsAfter(before.crewMaxSeq));
    const artifactLeft = await exists(join(dataDir, 'crewbot-workspaces', 'chief', 'sc2-artifact.txt'));
    add(sc, '①', '不开第二张工单（tickets 计数不变＋request_id 无第二行）',
      after.tickets === before.tickets && after.requestRows === 1,
      'tickets ' + before.tickets + '→' + after.tickets + '，request 行数=' + after.requestRows);
    add(sc, '②', '确认完成的步骤不重做（在途写入未被自动重发：tool.call 按 callId 前后一致）',
      sameMap(after.toolCalls, before.toolCalls),
      'tool.call ' + JSON.stringify(before.toolCalls) + '→' + JSON.stringify(after.toolCalls));
    expect(sc, '③', '最终回执只一份（写入结果不明不得出回执：tickets.final 非空行数=0）', after.finals, 0);
    add(sc, '④', '重启未自动重发任何调用且落盘消息不重复（新增事件仅 task.blocked 一条、messages 计数不变、工作区无产物）',
      newRows.length === 1 && newRows[0].event === 'task.blocked' && after.messages === before.messages && !artifactLeft,
      '新增事件=' + JSON.stringify(newRows.map(r => r.event)) + '，messages ' + before.messages + '→' + after.messages + '，工作区产物残留=' + artifactLeft);
    add(sc, '④', '续办请求被拒（裁决2：写入结果不明先查实交人，不得自动重放）', refuse.status === 409,
      'HTTP ' + refuse.status + ' ' + (refuse.json?.error ?? ''));
    return sc;
  } finally { await killAll(mine); await cleanup(); }
}

// —— 情形3：结果已存盘回执未确认即重启（work：final 已写入、SSE 未送达→SIGKILL→同一回执补发去重）——
async function scenario3() {
  const sc = newScenario('情形3 结果已存盘回执未确认即重启（work：final 已写入、SSE 未送达→SIGKILL→同一回执补发去重）');
  const { path: dataDir, cleanup } = await makeDir('pangdun-restart-sc3-');
  const mine = [];
  try {
    const requestId = 'sc3-restart-' + token9();
    const goal = '重启验收情形3：结果已存盘，回执未送达即断电。';
    const a = await startService(dataDir, '情形3 首进程');
    mine.push(a);
    const submitted = await fetchJson(a.url, 'POST', '/api/work', { botId: 'chief', goal, requestId });
    const taskId = submitted.json?.id;
    add(sc, '-', '受理 202 且带同一 request_id', submitted.status === 202 && submitted.json?.requestId === requestId && !!taskId, 'HTTP ' + submitted.status);
    const cursor = snapshot(dataDir, requestId).appEvents; // SSE 游标停在提交处：完成事件全部未送达
    await waitFor(async () => (await fetchJson(a.url, 'GET', '/api/work/' + taskId)).json?.state === 'awaiting_approval',
      { timeoutMs: 10000, label: '情形3 未到达待审批' });
    const approval = (await fetchJson(a.url, 'GET', '/api/work/' + taskId)).json.approval;
    await fetchJson(a.url, 'POST', '/api/work/' + taskId + '/approval',
      { approvalId: approval.approvalId, argHash: approval.argHash, allow: true });
    await waitFor(async () => (await fetchJson(a.url, 'GET', '/api/work/' + taskId)).json?.state === 'completed',
      { timeoutMs: 15000, label: '情形3 断电前未完成' });
    const before = snapshot(dataDir, requestId);
    add(sc, '-', '断电前置：已完成且 tickets.final 已写入（回执存盘）、SSE 游标未推进',
      before.taskRow?.state === 'completed' && before.finals === 1 && typeof before.final === 'string' && before.appEvents > cursor,
      'state=' + before.taskRow?.state + '，final 长度=' + (before.final ?? '').length + '，app_events=' + before.appEvents + '>游标' + cursor);
    await killHard(a, '情形3 首进程'); // 先杀进程（SSE 未送达即断电）……
    const b = await startService(dataDir, '情形3 重启进程'); // ……再重启并查账
    mine.push(b);
    const frames = await readSseReplay(b.url, cursor);
    const refetch = await fetchJson(b.url, 'GET', '/api/work/' + taskId);
    const again = await fetchJson(b.url, 'POST', '/api/work', { botId: 'chief', goal, requestId });
    const eventLines = (await fetchJson(b.url, 'GET', '/api/work/' + taskId + '/events')).text.trim().split('\n').filter(Boolean);
    const after = snapshot(dataDir, requestId);
    const seqs = frames.map(f => f.seq);
    const completedFrames = frames.filter(f => f.topic === 'task.state' && f.data?.state === 'completed' && f.data?.taskId === taskId);
    add(sc, '①', '不开第二张工单（tickets 计数不变＋request_id 无第二行＋同号重提返回原单）',
      after.tickets === before.tickets && after.requestRows === 1 && again.status === 202 && again.json?.id === taskId,
      'tickets ' + before.tickets + '→' + after.tickets + '，request 行数=' + after.requestRows + '，同号重提 HTTP ' + again.status);
    add(sc, '②', '确认完成的步骤不重做（tool.call 按 callId 前后一致）',
      sameMap(after.toolCalls, before.toolCalls),
      'tool.call ' + JSON.stringify(before.toolCalls) + '→' + JSON.stringify(after.toolCalls));
    add(sc, '③', '最终回执只一份且为同一份（tickets.final 非空行数=1，回执原文与断电前逐字相同）',
      after.finals === 1 && after.final === before.final,
      'finals=' + after.finals + '，回执原文一致=' + (after.final === before.final));
    add(sc, '④', '重启未自动重发已完成调用且落盘消息不重复（crew_events/messages/outbox 计数全部不变）',
      after.crewEvents === before.crewEvents && after.messages === before.messages && after.outbox === before.outbox,
      'crew_events ' + before.crewEvents + '→' + after.crewEvents + '，messages ' + before.messages + '→' + after.messages
      + '，outbox ' + before.outbox + '→' + after.outbox);
    add(sc, '-', '同一回执补发去重：SSE 补发恰好一条 completed 事件（seq 无重复），API 复取同一回执，事件端点行数不变',
      seqs.length > 0 && new Set(seqs).size === seqs.length && completedFrames.length === 1
      && refetch.status === 200 && refetch.json?.result === before.final
      && eventLines.length === before.crewEvents,
      'completed 补发帧=' + completedFrames.length + '，补发帧数=' + seqs.length + '，events 行=' + eventLines.length + '/' + before.crewEvents);
    return sc;
  } finally { await killAll(mine); await cleanup(); }
}

// —— 情形4：看门狗启了新进程而旧进程还活着（真实 superviseService 接管→新进程拿锁）——
async function scenario4() {
  const sc = newScenario('情形4 看门狗启了新进程而旧进程还活着（账面 PID 消失→看门狗接管→新进程拿锁）');
  const { path: dataDir, cleanup } = await makeDir('pangdun-restart-sc4-');
  const mine = [];
  let sup = null;
  try {
    const requestId = 'sc4-restart-' + token9();
    const goal = '重启验收情形4：看门狗接管期间工单只能接着做一次。';
    const a = await startService(dataDir, '情形4 旧进程');
    mine.push(a);
    await waitFor(() => ownerPid(dataDir) === a.child.pid ? a.child.pid : null,
      { timeoutMs: 10000, label: '情形4 旧进程未取得 runtime_owner 锁' });
    const submitted = await fetchJson(a.url, 'POST', '/api/work', { botId: 'chief', goal, requestId });
    const taskId = submitted.json?.id;
    await waitFor(async () => (await fetchJson(a.url, 'GET', '/api/work/' + taskId)).json?.state === 'awaiting_approval',
      { timeoutMs: 10000, label: '情形4 未到达待审批' });
    const before = snapshot(dataDir, requestId);
    add(sc, '-', '前置：旧进程持锁、工单停在待审批、尚无任何工具调用',
      before.taskRow?.state === 'awaiting_approval' && before.tickets === 1 && Object.keys(before.toolCalls).length === 0,
      'state=' + before.taskRow?.state + '，tool.call=' + JSON.stringify(before.toolCalls));
    // 旧进程持锁期间：第二个进程必须拿不到锁即退出，不得产生第二执行体
    const second = spawnNode([CLI_ENTRY], { dataDir });
    mine.push(second);
    const secondExit = await second.exit;
    add(sc, '④', '旧进程持锁期间新进程拿不到锁即退出（409，不产生第二执行体）',
      secondExit.code === 1 && second.err().includes('此数据目录正在被另一个胖蹲服务使用') && ownerPid(dataDir) === a.child.pid,
      'exit=' + secondExit.code + '，锁仍在 pid=' + ownerPid(dataDir));
    // 人为让账面上的旧进程消失（看门狗「PID 已死」回收路径），旧进程本身保持存活不退出；
    // 随后由真实 superviseService 接管：spawn 真实 cli 新进程，以锁易主为接管成功。
    withAudit(dataDir, x => x.setOwnerPid(GHOST_PID));
    sup = superviseService({
      dbPath: join(dataDir, LEDGER_FILE), pollMs: 300, heartbeatTimeoutMs: 8000, killGraceMs: 2000,
      spawnService: () => {
        const b = spawnNode([CLI_ENTRY], { dataDir });
        mine.push(b);
        return b.child;
      },
      log: () => {},
    });
    const newProc = await waitFor(() => {
      const pid = ownerPid(dataDir);
      return pid !== GHOST_PID && pid !== a.child.pid ? mine.find(x => x.child.pid === pid) ?? null : null;
    }, { timeoutMs: 20000, label: '情形4 新进程未取得 runtime_owner 锁' });
    const bUrl = await waitFor(() => URL_LINE.exec(newProc.out())?.[1] ?? null,
      { timeoutMs: 10000, label: '情形4 新进程启动横幅未出现' });
    await waitFor(async () => (await fetchJson(bUrl, 'GET', '/healthz')).status === 200,
      { timeoutMs: 10000, label: '情形4 新进程 /healthz 未就绪' });
    await sleep(2500); // 重叠窗口：盖过看门狗数轮巡检与旧进程心跳周期
    const overlap = snapshot(dataDir, requestId);
    add(sc, '④', '仅一个进程持 runtime_owner 锁（单行且 pid=新进程，旧进程仍存活）',
      withAudit(dataDir, x => x.ownerRows()) === 1 && ownerPid(dataDir) === newProc.child.pid
        && pidAlive(a.child.pid) && pidAlive(newProc.child.pid),
      '锁行数=' + withAudit(dataDir, x => x.ownerRows()) + '，持锁 pid=' + ownerPid(dataDir)
      + '（旧 pid=' + a.child.pid + ' 存活=' + pidAlive(a.child.pid) + '，新 pid=' + newProc.child.pid + '）');
    add(sc, '④', '重叠期间旧进程与看门狗零业务事件新增（crew_events/app_events 计数不变）',
      overlap.crewEvents === before.crewEvents && overlap.appEvents === before.appEvents,
      'crew_events ' + before.crewEvents + '→' + overlap.crewEvents + '，app_events ' + before.appEvents + '→' + overlap.appEvents);
    // 经新进程继续原工单：同一张单接着做，接管不开第二张单
    const view = await fetchJson(bUrl, 'GET', '/api/work/' + taskId);
    await fetchJson(bUrl, 'POST', '/api/work/' + taskId + '/approval',
      { approvalId: view.json?.approval?.approvalId, argHash: view.json?.approval?.argHash, allow: true });
    await waitFor(async () => (await fetchJson(bUrl, 'GET', '/api/work/' + taskId)).json?.state === 'completed',
      { timeoutMs: 15000, label: '情形4 新进程未把原工单接着做完' });
    const after = snapshot(dataDir, requestId);
    add(sc, '①', '不开第二张工单（接管后原单接着做：tickets 计数不变＋request_id 无第二行）',
      after.tickets === before.tickets && after.requestRows === 1,
      'tickets ' + before.tickets + '→' + after.tickets + '，request 行数=' + after.requestRows);
    add(sc, '②', '确认完成的步骤不重做（tool.call synthetic-create 恰好 1 次，无 callId 重复执行）',
      after.toolCalls['synthetic-create'] === 1 && Object.values(after.toolCalls).every(n => n === 1),
      'tool.call=' + JSON.stringify(after.toolCalls));
    expect(sc, '③', '最终回执只一份（tickets.final 非空行数=1）', after.finals, 1);
    return sc;
  } finally {
    // 先停看门狗再杀进程，避免杀掉新进程触发连环重启
    try { sup?.stop(); } catch {}
    await killAll(mine);
    await cleanup();
  }
}

// —— 主流程：门禁排除自检＋四情形，打印结果表，任一失败 exit 1 ——
const scenarioRuns = [
  ['情形1', scenario1], ['情形2', scenario2], ['情形3', scenario3], ['情形4', scenario4],
];
const results = [await verifyGateExclusion()];
for (const [tag, run] of scenarioRuns) {
  console.log('\n── ' + tag + ' ──');
  try {
    results.push(await run());
  } catch (error) {
    console.log('    FAIL [执行] 情形未能跑完 — ' + String(error?.message ?? error).split('\n')[0]);
    console.error(String(error?.stack ?? error));
    results.push({ title: tag + '（执行异常）', checks: [{ group: '①', label: '情形执行', ok: false, detail: String(error?.message ?? error) }] });
  }
}
console.log('\n== 重启验收（四情形）结果表 ==');
console.log('情形'.padEnd(56) + '  ①一单一号  ②步骤不重做  ③回执唯一  ④重启第四条  结果');
for (const sc of results.slice(1)) {
  const overall = sc.checks.length && sc.checks.every(c => c.ok) ? 'PASS' : 'FAIL';
  console.log(sc.title.padEnd(56) + '  ' + [cell(sc, '①'), cell(sc, '②'), cell(sc, '③'), cell(sc, '④'), overall].join('        '));
}
console.log('门禁排除（scripts.test 显式 glob 不含本脚本）'.padEnd(56) + '  ' + (results[0].checks.every(c => c.ok) ? 'PASS' : 'FAIL') + '        —        —        —        ' + (results[0].checks.every(c => c.ok) ? 'PASS' : 'FAIL'));
const failed = results.filter(sc => !sc.checks.every(c => c.ok));
if (failed.length) {
  console.error('\n验收未全绿，FAIL 情形：' + failed.map(sc => sc.title).join('；'));
  process.exitCode = 1;
} else {
  console.log('\n重启验收全绿：门禁排除＋四情形（含各自第四条断言）全部通过。');
}
// 兜底清理：任何遗漏的子进程不留过夜
for (const child of kids) { try { child.kill('SIGKILL'); } catch {} }
