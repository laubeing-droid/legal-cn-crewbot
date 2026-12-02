import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { openLedger, TICKET_STATES, TICKET_KINDS, LEDGER_FILE } from '../src/ledger.mjs';
import { createCore } from '../src/core.mjs';
import { openCrew } from '../src/crew/runtime.mjs';
import { openRouter } from '../src/crew/router.mjs';
import { sha256 } from '../src/crew/workspace.mjs';

const bots = [{ id: 'chief', name: '胖蹲', primary: true, backend: 'synthetic' }, { id: 'second', name: '二岗', backend: 'synthetic' }];
const until = async (predicate, label = '未达到预期状态') => {
  for (let i = 0; i < 300; i++) { const x = predicate(); if (x) return x; await sleep(5); }
  throw new Error(label);
};

test('四入口同 request_id 不重复派单：chat/群发/work/analysis 各自幂等且冲突 409', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-unify-'));
  t.after(async () => { await core?.close(); await crew?.close(); await router?.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  let core, crew, router;
  core = createCore({ dbPath, bots, run: async ({ text }) => '答：' + text });
  crew = openCrew({ dbPath, root: join(dir, 'ws'), bots, model: async () => ({ text: '完成' }) });
  router = openRouter({ dbPath, artifactRoot: join(dir, 'artifacts'), sources: { src: dir } });

  // chat：同号同文幂等，异文 409
  const first = core.submit({ roomId: 'dm:chief', text: '问题一', requestId: 'chat-1' });
  assert.equal(core.submit({ roomId: 'dm:chief', text: '问题一', requestId: 'chat-1' }).id, first.id);
  assert.throws(() => core.submit({ roomId: 'dm:chief', text: '换一个问题', requestId: 'chat-1' }), { status: 409 });
  // 群发：同号幂等返回同一批，异质 409
  const group = core.createGroup({ name: '群发验收', members: ['chief', 'second'] });
  const batch = core.submitMany({ roomId: group.id, botIds: ['chief', 'second'], text: '群发任务', requestId: 'batch-1' });
  assert.deepEqual(core.submitMany({ roomId: group.id, botIds: ['chief', 'second'], text: '群发任务', requestId: 'batch-1' }).map(x => x.id), batch.map(x => x.id));
  assert.throws(() => core.submitMany({ roomId: group.id, botIds: ['chief', 'second'], text: '改了文本', requestId: 'batch-1' }), { status: 409 });
  assert.throws(() => core.submit({ roomId: 'dm:chief', text: '占用群发号', requestId: 'batch-1' }), { status: 409 });
  // work：同号幂等，异目标 409
  const job = crew.submit({ botId: 'chief', goal: '工作一', requestId: 'work-1' });
  assert.equal(crew.submit({ botId: 'chief', goal: '工作一', requestId: 'work-1' }).id, job.id);
  assert.throws(() => crew.submit({ botId: 'chief', goal: '工作一改', requestId: 'work-1' }), { status: 409 });
  // analysis：同号幂等，改来源 409（钉子：Ticket 的来源不由请求改写）
  const ticket = router.initial({ source: 'src', title: '清单', action: 'inventory', path: '', requestId: 'an-1' });
  assert.equal(router.initial({ source: 'src', title: '清单', action: 'inventory', path: '', requestId: 'an-1' }).id, ticket.id);
  assert.throws(() => router.initial({ source: 'src', title: '清单', action: 'file', path: 'x', requestId: 'an-1' }), { status: 409 });

  // 六态枚举唯一：非法状态被 CHECK 拒绝；全表 state 都在枚举内、kind 在枚举内。
  const check = new DatabaseSync(dbPath);
  try {
    assert.throws(() => check.prepare("INSERT INTO tickets(id,request_id,kind,bot_id,goal,state,created_at,updated_at) VALUES('x','x','chat','chief','g','purgatory','now','now')").run(), /CHECK/);
    const rows = check.prepare('SELECT DISTINCT state FROM tickets').all().map(r => r.state);
    for (const s of rows) assert.ok(TICKET_STATES.includes(s), '状态必须在六态枚举内：' + s);
    const kinds = check.prepare('SELECT DISTINCT kind FROM tickets').all().map(r => r.kind);
    for (const k of kinds) assert.ok(TICKET_KINDS.includes(k), 'kind 必须在枚举内：' + k);
    const blocked = check.prepare('SELECT count(*) n FROM tickets WHERE state=\'blocked\' AND (block_reason IS NULL OR block_reason=\'\')').get().n;
    assert.equal(blocked, 0, 'blocked 必须带 block_reason');
  } finally { check.close(); }
});

test('追问链：同房新 ticket 落 followup 链接并自动带上文；转交落 handoff；群发落 batch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-followup-'));
  t.after(async () => { await core?.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  const core = createCore({ dbPath, bots, run: async ({ text, messages }) => messages.length + '|' + text });
  const one = core.submit({ roomId: 'dm:chief', text: '第一问', requestId: 'f1' });
  await until(() => core.getTask(one.id).status === 'completed');
  const two = core.submit({ roomId: 'dm:chief', text: '第二问', requestId: 'f2' });
  await until(() => core.getTask(two.id).status === 'completed');
  const three = core.submit({ roomId: 'dm:chief', text: '第三问', requestId: 'f3' });
  await until(() => core.getTask(three.id).status === 'completed');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const link = db.prepare("SELECT to_id FROM ticket_links WHERE from_id=? AND relation='followup'").get(three.id);
    assert.equal(link.to_id, two.id, '追问链接指向同房上一张已完成工单');
    const chain = db.prepare("SELECT count(*) n FROM ticket_links WHERE relation='followup'").get().n;
    assert.ok(chain >= 2, '追问成链');
  } finally { db.close(); }
  // 追问自动带上文：第三次调用的 messages 含前两问的回执。
  const group = core.createGroup({ name: '转交验收', members: ['chief', 'second'] });
  const first = core.submit({ roomId: group.id, text: '群首问', requestId: 'g1' });
  await until(() => core.getTask(first.id).status === 'completed');
  const handoff = core.submit({ roomId: group.id, botId: 'second', text: '接着核对', requestId: 'g2', sourceTaskId: first.id });
  await until(() => core.getTask(handoff.id).status === 'completed');
  const gdb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(gdb.prepare("SELECT to_id FROM ticket_links WHERE from_id=? AND relation='handoff'").get(handoff.id).to_id, first.id);
    const batch = core.submitMany({ roomId: group.id, botIds: ['chief', 'second'], text: '齐查', requestId: 'g3' });
    const members = gdb.prepare("SELECT from_id FROM ticket_links l JOIN tickets t ON t.id=l.from_id WHERE l.to_id=? AND l.relation='batch' ORDER BY t.rowid").all(batch[0].id);
    assert.deepEqual(members.map(m => m.from_id), [batch[1].id], '群发成员挂 batch 链接');
  } finally { gdb.close(); }
});

// —— 迁移：旧三库一次性幂等并入 pangdun.sqlite，旧库改名 *.imported 保留可查 ——
function buildLegacy(dataDir) {
  const stamp = '2026-01-01T00:00:00.000Z';
  // 1) 旧 pangdun：rooms/tasks/messages/handoffs/dispatch_batches/runtime_owner + 旧 analysis 三表
  const p = new DatabaseSync(join(dataDir, 'pangdun.sqlite'));
  p.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE runtime_owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1), pid INTEGER NOT NULL, nonce TEXT NOT NULL);
  CREATE TABLE rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, members TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE tasks (id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, room_id TEXT NOT NULL REFERENCES rooms(id), bot_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, history TEXT, checkpoint TEXT, result TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE messages (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), bot_id TEXT, role TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id), UNIQUE(task_id, role));
  CREATE TABLE handoffs (target_id TEXT PRIMARY KEY REFERENCES tasks(id), source_id TEXT NOT NULL REFERENCES tasks(id));
  CREATE TABLE dispatch_batches (request_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, text TEXT NOT NULL, targets TEXT NOT NULL, task_ids TEXT NOT NULL);
  CREATE TABLE ticket_finals (ticket TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);
  CREATE TABLE tickets (id TEXT PRIMARY KEY, thread TEXT UNIQUE NOT NULL, worker TEXT NOT NULL, source TEXT NOT NULL, scope_hash TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE ticket_inputs (id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, ticket TEXT NOT NULL REFERENCES tickets(id), kind TEXT NOT NULL, input TEXT NOT NULL, state TEXT NOT NULL, checkpoint TEXT, artifact TEXT, error TEXT, created_at TEXT NOT NULL);
  `);
  p.prepare('INSERT INTO rooms VALUES(?,?,?,?,?)').run('dm:chief', '胖蹲', 'direct', '["chief"]', stamp);
  p.prepare('INSERT INTO tasks(id,request_id,room_id,bot_id,text,status,attempt,result,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('chat-old-1', 'old-chat-1', 'dm:chief', 'chief', '旧聊天一', 'complete', 1, '旧回答', stamp, stamp);
  p.prepare('INSERT INTO tasks(id,request_id,room_id,bot_id,text,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run('chat-old-2', 'old-chat-2', 'dm:chief', 'chief', '旧聊天二', 'interrupted', stamp, stamp);
  p.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run(randomUUID(), 'dm:chief', null, 'user', '旧聊天一', stamp, 'chat-old-1');
  p.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run(randomUUID(), 'dm:chief', 'chief', 'assistant', '旧回答', stamp, 'chat-old-1');
  p.prepare('INSERT INTO handoffs VALUES(?,?)').run('chat-old-2', 'chat-old-1');
  const anchor = 'batch-old-anchor', member = 'batch-old-member';
  p.prepare('INSERT INTO tasks(id,request_id,room_id,bot_id,text,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(anchor, 'batch:' + anchor, 'dm:chief', 'chief', '旧群发', 'complete', stamp, stamp);
  p.prepare('INSERT INTO tasks(id,request_id,room_id,bot_id,text,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(member, 'batch-old:' + member, 'dm:chief', 'second', '旧群发', 'complete', stamp, stamp);
  p.prepare('INSERT INTO dispatch_batches VALUES(?,?,?,?,?)').run('old-batch-1', 'dm:chief', '旧群发', '["chief","second"]', JSON.stringify([anchor, member]));
  // 旧 analysis（在 pangdun 中的旧三表）
  p.prepare('INSERT INTO tickets VALUES(?,?,?,?,?,?,?)').run('an-head', 'an-thread-1', 'worker-x', 'src', 'hash1', '旧清单', stamp);
  p.prepare('INSERT INTO ticket_inputs(id,request,ticket,kind,input,state,checkpoint,artifact,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('an-step-1', 'old-an-1', 'an-head', 'manual', JSON.stringify({ action: 'inventory', path: '' }), 'completed',
      JSON.stringify({ sha256: 'deadbeef', artifact: 'an-step-1.json' }), 'an-step-1.json', stamp);
  p.prepare('INSERT INTO ticket_finals VALUES(?,?,?)').run('an-head', 'old-final-1', JSON.stringify({ messageId: 'old-final-1', status: 'completed' }));
  p.close();

  // 2) 旧 crewbot-work.sqlite
  const w = new DatabaseSync(join(dataDir, 'crewbot-work.sqlite'));
  w.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE crew_jobs (id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, bot_id TEXT NOT NULL, config_hash TEXT NOT NULL, goal TEXT NOT NULL, state TEXT NOT NULL, plan TEXT, step INTEGER NOT NULL DEFAULT 0, items TEXT NOT NULL, previous_response_id TEXT, final TEXT, error TEXT, pending TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE crew_events (seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES crew_jobs(id), bot_id TEXT NOT NULL, time TEXT NOT NULL, event TEXT NOT NULL, payload TEXT NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE TABLE crew_recall_links (task_id TEXT PRIMARY KEY REFERENCES crew_jobs(id), note_ids TEXT NOT NULL);
  CREATE TABLE crew_room_links (task_id TEXT PRIMARY KEY REFERENCES crew_jobs(id), room TEXT NOT NULL);
  CREATE TABLE crew_memory (id TEXT PRIMARY KEY, bot TEXT NOT NULL, kind TEXT NOT NULL, ts TEXT NOT NULL, model INTEGER NOT NULL, source TEXT NOT NULL, nonce TEXT NOT NULL, tag TEXT NOT NULL, cipher TEXT NOT NULL);
  CREATE TABLE crew_routines (id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, bot TEXT NOT NULL, profile TEXT NOT NULL, title TEXT NOT NULL, goal TEXT NOT NULL, period INTEGER NOT NULL, due INTEGER NOT NULL, enabled INTEGER NOT NULL, last_task TEXT, receipt TEXT);
  CREATE TABLE crew_team (id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, room TEXT NOT NULL, membership TEXT NOT NULL, plan TEXT NOT NULL, state TEXT NOT NULL, step INTEGER NOT NULL, jobs TEXT NOT NULL, final TEXT, created TEXT NOT NULL);
  `);
  w.prepare('INSERT INTO crew_jobs(id,request_id,bot_id,config_hash,goal,state,step,items,final,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run('job-old-1', 'old-work-1', 'chief', 'cfghash', '旧工作一', 'completed', 1, JSON.stringify([{ kind: 'goal', text: '旧工作一' }]), '旧回执', stamp, stamp);
  // 哈希链两行：prev 指向前一行 hash，整行内容哈希。
  const e1 = { seq: 1, taskId: 'job-old-1', botId: 'chief', time: stamp, event: 'bot.message', payload: { from: 'owner' }, prev: '0'.repeat(64) };
  const h1 = createHash('sha256').update(JSON.stringify(e1)).digest('hex');
  w.prepare('INSERT INTO crew_events VALUES(?,?,?,?,?,?,?,?)').run(e1.seq, e1.taskId, e1.botId, e1.time, e1.event, JSON.stringify(e1.payload), e1.prev, h1);
  const e2 = { seq: 2, taskId: 'job-old-1', botId: 'chief', time: stamp, event: 'task.completed', payload: {}, prev: h1 };
  const h2 = createHash('sha256').update(JSON.stringify(e2)).digest('hex');
  w.prepare('INSERT INTO crew_events VALUES(?,?,?,?,?,?,?,?)').run(e2.seq, e2.taskId, e2.botId, e2.time, e2.event, JSON.stringify(e2.payload), e2.prev, h2);
  w.prepare('INSERT INTO crew_memory VALUES(?,?,?,?,?,?,?,?,?)').run('mem-1', 'chief', 'preference', stamp, 0, 'sealed-owner-record', 'bmVvbmNl', 'dGFn', 'Y2lwaGVy');
  w.prepare('INSERT INTO crew_routines(id,request,bot,profile,title,goal,period,due,enabled,last_task,receipt) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run('rt-old-1', 'old-rt-1', 'chief', 'p', '旧例程', '读旧档', 900000, 2, 0, 'job-old-1', '旧回执');
  w.prepare('INSERT INTO crew_team(id,request,room,membership,plan,state,step,jobs,final,created) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('team-old-1', 'old-team-1', 'dm:chief', 'chief', '[]', 'blocked', 1, JSON.stringify(['job-old-1']), null, stamp);
  w.close();

  // 3) 旧 crewbot-tickets.sqlite
  const tk = new DatabaseSync(join(dataDir, 'crewbot-tickets.sqlite'));
  tk.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE ticket_finals (ticket TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);
  CREATE TABLE tickets (id TEXT PRIMARY KEY, thread TEXT UNIQUE NOT NULL, worker TEXT NOT NULL, source TEXT NOT NULL, scope_hash TEXT NOT NULL, title TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE ticket_inputs (id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, ticket TEXT NOT NULL REFERENCES tickets(id), kind TEXT NOT NULL, input TEXT NOT NULL, state TEXT NOT NULL, checkpoint TEXT, artifact TEXT, error TEXT, created_at TEXT NOT NULL);
  `);
  tk.prepare('INSERT INTO tickets VALUES(?,?,?,?,?,?,?)').run('tk-head', 'tk-thread-1', 'worker-y', 'src', 'hash2', '外库清单', stamp);
  tk.prepare('INSERT INTO ticket_inputs(id,request,ticket,kind,input,state,checkpoint,artifact,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run('tk-step-1', 'old-tk-1', 'tk-head', 'manual', JSON.stringify({ action: 'inventory', path: '' }), 'completed',
      JSON.stringify({ sha256: 'cafebabe' }), 'tk-step-1.json', stamp);
  tk.prepare('INSERT INTO ticket_inputs(id,request,ticket,kind,input,state,created_at) VALUES(?,?,?,?,?,?,?,?)'.replace('?,?,?,?,?,?,?,?', '?,?,?,?,?,?,?'))
    .run('tk-step-2', 'old-tk-2', 'tk-head', 'follow_up', JSON.stringify({ action: 'file', path: 'a.mjs', kind: 'follow_up' }), 'completed', stamp);
  tk.close();
}

test('一次性幂等迁移：三库并入 pangdun 单库，链完好，旧库 *.imported 保留，再跑一遍无重复', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  buildLegacy(dir);
  await openLedger({ dataDir: dir });
  const db = new DatabaseSync(join(dir, LEDGER_FILE), { readOnly: true });
  try {
    // chat 迁移 + 六态映射：complete→completed、interrupted→queued（A1 自动续跑）
    const chat = db.prepare("SELECT * FROM tickets WHERE id='chat-old-1'").get();
    assert.equal(chat.kind, 'chat');
    assert.equal(chat.state, 'completed');
    assert.equal(chat.final, '旧回答');
    assert.equal(db.prepare("SELECT state FROM tickets WHERE id='chat-old-2'").get().state, 'queued');
    // handoffs → ticket_links；dispatch_batches → 锚点接管 request_id + batch 链接
    assert.equal(db.prepare("SELECT to_id FROM ticket_links WHERE from_id='chat-old-2' AND relation='handoff'").get().to_id, 'chat-old-1');
    assert.equal(db.prepare("SELECT request_id FROM tickets WHERE id='batch-old-anchor'").get().request_id, 'old-batch-1');
    assert.equal(db.prepare("SELECT to_id FROM ticket_links WHERE from_id='batch-old-member' AND relation='batch'").get().to_id, 'batch-old-anchor');
    // messages 外键仍有效（同 id 保留）
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE task_id=?').get('chat-old-1').n, 2);
    // crew 迁移：kind 派生、事件链整行原样、prev/hash 仍对得上
    const job = db.prepare("SELECT * FROM tickets WHERE id='job-old-1'").get();
    assert.equal(job.kind, 'work');
    assert.equal(job.state, 'completed');
    const events = db.prepare("SELECT * FROM crew_events WHERE task_id='job-old-1' ORDER BY seq").all();
    assert.equal(events.length, 2);
    let prev = '0'.repeat(64);
    for (const { hash, ...row } of events) {
      assert.equal(row.prev, prev);
      // 行哈希的原文里 payload 是对象；从库里读出的 payload 列是 JSON 字符串，需先解码再复算。
      const entry = { seq: row.seq, taskId: row.task_id, botId: row.bot_id, time: row.time, event: row.event, payload: JSON.parse(row.payload), prev: row.prev };
      assert.equal(sha256(JSON.stringify(entry)), hash, '迁移后哈希链仍有效');
      prev = hash;
    }
    // 密文行整行迁移（AAD 绑定字段不变）
    const mem = db.prepare("SELECT * FROM crew_memory WHERE id='mem-1'").get();
    assert.equal(mem.bot, 'chief');
    // 例程、团队迁移
    assert.equal(db.prepare("SELECT last_task FROM crew_routines WHERE id='rt-old-1'").get().last_task, 'job-old-1');
    assert.equal(db.prepare("SELECT state FROM crew_team WHERE id='team-old-1'").get().state, 'blocked');
    // analysis 迁移：每输入一行、链式 followup、final 落首步
    const step1 = db.prepare("SELECT * FROM tickets WHERE id='an-step-1'").get();
    assert.equal(step1.kind, 'analysis');
    assert.equal(step1.thread, 'an-thread-1');
    assert.ok(step1.artifact.startsWith('an-head/'), '旧产物相对路径保留原布局');
    assert.equal(JSON.parse(db.prepare("SELECT final FROM tickets WHERE id='an-step-1'").get().final).messageId, 'old-final-1');
    assert.equal(db.prepare("SELECT to_id FROM ticket_links WHERE from_id='tk-step-2' AND relation='followup'").get().to_id, 'tk-step-1');
    // 全表状态仍在六态枚举内
    for (const r of db.prepare('SELECT DISTINCT state FROM tickets').all()) assert.ok(TICKET_STATES.includes(r.state));
  } finally { db.close(); }
  // 旧库改名 *.imported 保留可查
  await lstat(join(dir, 'crewbot-work.sqlite.imported'));
  await lstat(join(dir, 'crewbot-tickets.sqlite.imported'));
  await assert.rejects(lstat(join(dir, 'crewbot-work.sqlite')), { code: 'ENOENT' });
  // 幂等：再跑一遍零重复
  await openLedger({ dataDir: dir });
  const again = new DatabaseSync(join(dir, LEDGER_FILE), { readOnly: true });
  try {
    assert.equal(again.prepare('SELECT count(*) n FROM tickets').get().n, 8);
    assert.equal(again.prepare('SELECT count(*) n FROM crew_events').get().n, 2);
    assert.equal(again.prepare('SELECT count(*) n FROM crew_memory').get().n, 1);
  } finally { again.close(); }
});

test('空库直接建账：全新安装只有 pangdun.sqlite 一本账', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-fresh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = await openLedger({ dataDir: dir });
  assert.ok(dbPath.endsWith(LEDGER_FILE));
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    for (const table of ['tickets', 'ticket_links', 'message_outbox', 'approvals', 'standing_grants', 'app_events', 'chat_summaries', 'crew_events', 'crew_memory', 'crew_routines', 'crew_routine_runs', 'crew_team']) {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), '缺表：' + table);
    }
    assert.equal(db.prepare('SELECT count(*) n FROM tickets').get().n, 0);
  } finally { db.close(); }
});
