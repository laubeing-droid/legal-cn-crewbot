import { Writable } from 'node:stream';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { openLedger } from '../src/ledger.mjs';
import { createCore } from '../src/core.mjs';
import { openRouter } from '../src/crew/router.mjs';
import { stage, commit, sanitizeName, resolveAttachmentPath, ATTACHMENT_MAX } from '../src/crew/attachments.mjs';
import { registerTicketRoutes, dispatchTicketRoute } from '../src/tickets-routes.mjs';

const bots = [{ id: 'chief', name: '胖蹲', primary: true, backend: 'synthetic' }, { id: 'second', name: '二岗', backend: 'synthetic' }];
const until = async (predicate, label = '未达到预期状态') => {
  for (let i = 0; i < 600; i++) { const x = predicate(); if (x) return x; await sleep(10); }
  throw new Error(label);
};
const pragmaCols = (db, table) => db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(r => r.name);

test('守卫式补列：新库 DDL 建齐、老库 ALTER 补齐且行保留、重开幂等', async t => {
  // 1) 全新库：DDL 直接带新列，消息/工单可用新列落账。
  const fresh = await mkdtemp(join(tmpdir(), 'tickets-fresh-'));
  t.after(() => rm(fresh, { recursive: true, force: true }));
  const dbPath = await openLedger({ dataDir: fresh });
  let db = new DatabaseSync(dbPath);
  try {
    for (const col of ['pinned', 'tags', 'archived']) assert.ok(pragmaCols(db, 'tickets').includes(col), 'tickets 缺列 ' + col);
    for (const col of ['reply_to_id', 'is_fork', 'attachments']) assert.ok(pragmaCols(db, 'messages').includes(col), 'messages 缺列 ' + col);
    db.prepare("INSERT INTO tickets(id,request_id,kind,bot_id,goal,state,pinned,tags,archived,created_at,updated_at) VALUES('t1','t1','chat','chief','g','completed',1,'[\"合同\"]',0,'now','now')").run();
    db.prepare("INSERT INTO rooms(id,name,kind,members,updated_at) VALUES('dm:chief','胖蹲','direct','[\"chief\"]','now')").run();
    db.prepare("INSERT INTO messages(id,room_id,bot_id,role,text,created_at,task_id,reply_to_id,is_fork,attachments) VALUES('m1','dm:chief',NULL,'user','问','now','t1','m0',1,'[]')").run();
  } finally { db.close(); }
  // 2) 老库形状（无新列）→ openLedger 守卫式 ALTER 补齐，旧行原样保留。
  const legacy = await mkdtemp(join(tmpdir(), 'tickets-legacy-'));
  t.after(() => rm(legacy, { recursive: true, force: true }));
  const legacyPath = join(legacy, 'pangdun.sqlite');
  const old = new DatabaseSync(legacyPath);
  old.exec(`PRAGMA journal_mode=WAL;
  CREATE TABLE tickets(
   id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
   kind TEXT NOT NULL CHECK(kind IN ('chat','work','analysis','routine','team')),
   bot_id TEXT NOT NULL, room_id TEXT, goal TEXT NOT NULL,
   state TEXT NOT NULL CHECK(state IN ('queued','running','awaiting_approval','blocked','completed','failed')),
   block_reason TEXT, config_hash TEXT, plan TEXT, step INTEGER NOT NULL DEFAULT 0,
   items TEXT, pending TEXT, final TEXT, checkpoint TEXT, error TEXT,
   attempt INTEGER NOT NULL DEFAULT 0, recall TEXT, previous_response_id TEXT,
   worker TEXT, source TEXT, scope_hash TEXT, title TEXT, thread TEXT, artifact TEXT,
   created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE rooms(
   id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('direct','group')),
   members TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE messages(
   id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), bot_id TEXT,
   role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL,
   created_at TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tickets(id),
   UNIQUE(task_id, role)
  );`);
  old.prepare("INSERT INTO rooms(id,name,kind,members,updated_at) VALUES('dm:chief','胖蹲','direct','[\"chief\"]','now')").run();
  old.prepare("INSERT INTO tickets(id,request_id,kind,bot_id,goal,state,created_at,updated_at) VALUES('old-1','old-1','chat','chief','旧问','completed','now','now')").run();
  old.prepare("INSERT INTO messages(id,room_id,bot_id,role,text,created_at,task_id) VALUES('old-m1','dm:chief',NULL,'user','旧问','now','old-1')").run();
  old.close();
  await openLedger({ dataDir: legacy });
  db = new DatabaseSync(legacyPath, { readOnly: true });
  try {
    for (const col of ['pinned', 'tags', 'archived']) assert.ok(pragmaCols(db, 'tickets').includes(col), '老库 tickets 缺列 ' + col);
    for (const col of ['reply_to_id', 'is_fork', 'attachments']) assert.ok(pragmaCols(db, 'messages').includes(col), '老库 messages 缺列 ' + col);
    const row = db.prepare("SELECT * FROM tickets WHERE id='old-1'").get();
    assert.equal(row.goal, '旧问');
    assert.equal(row.pinned, null, '老行新列缺省 NULL');
    assert.equal(db.prepare("SELECT text FROM messages WHERE id='old-m1'").get().text, '旧问');
    // 补列后立即可用：UPDATE 新列成功。
  } finally { db.close(); }
  db = new DatabaseSync(legacyPath);
  try { db.prepare('UPDATE tickets SET pinned=1 WHERE id=?').run('old-1'); } finally { db.close(); }
  // 3) 幂等：重开不重复补列、不报错。
  await openLedger({ dataDir: legacy });
  db = new DatabaseSync(legacyPath, { readOnly: true });
  try {
    assert.equal(pragmaCols(db, 'tickets').filter(n => n === 'pinned').length, 1, 'pinned 只补一次');
    assert.equal(pragmaCols(db, 'messages').filter(n => n === 'is_fork').length, 1, 'is_fork 只补一次');
  } finally { db.close(); }
});

test('回复与分叉：replyToId 挂被引工单、isFork 以其为根、落账与事件带字段', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tickets-reply-'));
  t.after(async () => { await core?.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  const events = [];
  const core = createCore({ dbPath, bots, run: async ({ text }) => '答：' + text, emit: (topic, payload) => events.push({ topic, payload }) });
  const first = core.submit({ roomId: 'dm:chief', text: '第一问', requestId: 'q1' });
  await until(() => core.getTask(first.id).status === 'completed');
  const second = core.submit({ roomId: 'dm:chief', text: '第二问', requestId: 'q2' });
  await until(() => core.getTask(second.id).status === 'completed');
  const db = new DatabaseSync(dbPath);
  const userMsgOf = taskId => db.prepare("SELECT id FROM messages WHERE task_id=? AND role='user'").get(taskId).id;
  const quotedId = userMsgOf(first.id);
  try {
    // 回复引用最早那条（不是最新已完成）：followup 链必须指向被引工单而非最新。
    const reply = core.submit({ roomId: 'dm:chief', text: '引用第一问', requestId: 'q3', replyToId: quotedId });
    await until(() => core.getTask(reply.id).status === 'completed');
    assert.equal(db.prepare("SELECT to_id FROM ticket_links WHERE from_id=? AND relation='followup'").get(reply.id).to_id, first.id, '回复挂被引工单');
    const replyMsg = db.prepare('SELECT reply_to_id, is_fork FROM messages WHERE task_id=? AND role=\'user\'').get(reply.id);
    assert.equal(replyMsg.reply_to_id, quotedId);
    assert.equal(replyMsg.is_fork, 0);
    // 分叉：以被引消息为根开新线程，is_fork=1。
    const fork = core.submit({ roomId: 'dm:chief', text: '分叉新线程', requestId: 'q4', replyToId: quotedId, isFork: true });
    await until(() => core.getTask(fork.id).status === 'completed');
    assert.equal(db.prepare("SELECT to_id FROM ticket_links WHERE from_id=? AND relation='followup'").get(fork.id).to_id, first.id, '分叉以被引工单为根');
    assert.equal(db.prepare('SELECT is_fork FROM messages WHERE task_id=? AND role=\'user\'').get(fork.id).is_fork, 1);
    // 参数校验 fail-fast。
    assert.throws(() => core.submit({ roomId: 'dm:chief', text: 'x', requestId: 'q5', replyToId: '不存在' }), e => e.status === 400);
    assert.throws(() => core.submit({ roomId: 'dm:chief', text: 'x', requestId: 'q6', isFork: true }), e => e.status === 400);
    // 事件 payload 带回复元数据。
    const replyEvent = events.find(e => e.topic === 'message.created' && e.payload.taskId === reply.id);
    const forkEvent = events.find(e => e.topic === 'message.created' && e.payload.taskId === fork.id);
    assert.equal(replyEvent.payload.replyToId, quotedId);
    assert.equal(forkEvent.payload.replyToId, quotedId);
    assert.equal(forkEvent.payload.isFork, true);
    // 会话读回带回复元数据。
    const room = core.getRoom('dm:chief');
    const seen = room.messages.find(m => m.taskId === fork.id);
    assert.equal(seen.replyToId, quotedId);
    assert.equal(seen.isFork, 1);
  } finally { db.close(); }
});

test('首条消息起会话名：留空群名第一条消息起名（前 20 字）并 emit room.renamed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tickets-name-'));
  t.after(async () => { await core?.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  const events = [];
  const core = createCore({ dbPath, bots, run: async ({ text }) => '答', emit: (topic, payload) => events.push({ topic, payload }) });
  const group = core.createGroup({ members: ['chief', 'second'] });
  assert.equal(group.name, '未命名群聊', '缺省名');
  assert.equal(core.createGroup({ name: '', members: ['chief', 'second'] }).name, '未命名群聊', '空名缺省');
  const named = core.createGroup({ name: '固定名', members: ['chief', 'second'] });
  const longText = '这是一条用来起名的消息，长度肯定超过二十个字，用来验证截取前二十字';
  const firstMsg = core.submit({ roomId: group.id, text: longText, requestId: 'n1' });
  const expected = longText.slice(0, 20);
  const probe = new DatabaseSync(dbPath, { readOnly: true });
  const roomRow = id => probe.prepare('SELECT name FROM rooms WHERE id=?').get(id).name;
  try {
    assert.equal(roomRow(group.id), expected, '首条消息起名为前 20 字');
    const renamedEvent = events.find(e => e.topic === 'room.renamed' && e.payload.roomId === group.id);
    assert.ok(renamedEvent, 'room.renamed 事件已发');
    assert.equal(renamedEvent.payload.name, expected);
    // 第二条消息不再改名；显式命名的群不改名。
    await until(() => core.getTask(firstMsg.id).status === 'completed');
    core.submit({ roomId: group.id, text: '第二条消息', requestId: 'n2' });
    assert.equal(roomRow(group.id), expected, '第二条不改名');
    core.submit({ roomId: named.id, text: longText, requestId: 'n3' });
    assert.equal(roomRow(named.id), '固定名', '显式命名不被首条消息覆盖');
  } finally { probe.close(); }
  assert.ok(!events.some(e => e.topic === 'room.renamed' && e.payload.roomId === named.id));
});

test('附件 stage/commit：20MiB 上限、名字净化、提交移位；未知暂存号 404、解析越界拒绝', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tickets-attach-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // 名字净化：去路径分隔、≤120 且保留扩展名。
  assert.equal(sanitizeName('a/b\\c.txt'), 'a_b_c.txt');
  assert.equal(sanitizeName('x'.repeat(200) + '.报告.pdf').length <= 120, true);
  assert.match(sanitizeName('x'.repeat(200) + '.pdf'), /\.pdf$/, '超长保留扩展名');
  assert.throws(() => sanitizeName('   '), e => e.status === 400);
  // 上限：>20MiB 拒收（413）。
  assert.throws(() => stage(dir, 'chief', 'big.bin', new Uint8Array(ATTACHMENT_MAX + 1)), e => e.status === 413);
  // 正常 round trip：stage → 暂存文件存在 → commit → 移入 attachments/<ticketId>/，记档清掉。
  const staged = stage(dir, 'chief', '证据/报告.txt', Buffer.from('附件正文'));
  assert.equal(staged.name, '证据_报告.txt');
  assert.equal(staged.bytes, 12);
  assert.match(staged.sha256, /^[0-9a-f]{64}$/);
  await lstat(join(dir, 'attachments', '.staging', staged.stagedId));
  const tid = 't' + 'a'.repeat(20);
  const meta = commit(dir, staged.stagedId, tid);
  assert.equal(meta.name, '证据_报告.txt');
  assert.equal(meta.path, tid + '/' + staged.stagedId + '-证据_报告.txt');
  assert.equal(meta.sha256, staged.sha256);
  const landed = await lstat(join(dir, 'attachments', tid, staged.stagedId + '-证据_报告.txt'));
  assert.ok(landed.isFile());
  await assert.rejects(lstat(join(dir, 'attachments', '.staging', staged.stagedId)), { code: 'ENOENT' }, '暂存件已移走');
  // 已提交的暂存号再提交 → 404；坏编号 → 400。
  assert.throws(() => commit(dir, staged.stagedId, tid), e => e.status === 404);
  assert.throws(() => commit(dir, '../escape', tid), e => e.status === 400);
  // 下载解析：命中、404、越界拒绝。
  const hit = resolveAttachmentPath(dir, tid, staged.stagedId + '-证据_报告.txt');
  assert.ok(hit.absolute.endsWith(staged.stagedId + '-证据_报告.txt'));
  assert.throws(() => resolveAttachmentPath(dir, tid, '没有这个文件.txt'), e => e.status === 404);
  assert.throws(() => resolveAttachmentPath(dir, tid, '../escape.txt'), e => e.status === 400);
  assert.throws(() => resolveAttachmentPath(dir, '.staging', 'x'), e => e.status === 400, '暂存目录不可经下载触达');
});

test('chat 提交带 attachments：提交事务里 commit、元信息挂到消息；commit 失败整笔回滚', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tickets-chat-attach-'));
  t.after(async () => { await core?.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  const core = createCore({ dbPath, bots, run: async () => '收到附件', commitAttachments: (sid, tid) => commit(dir, sid, tid) });
  const staged = stage(dir, 'chief', '合同扫描.pdf', Buffer.from('%PDF-1.4 合成'));
  const task = core.submit({ roomId: 'dm:chief', text: '带附件交办', requestId: 'a1', attachments: [staged.stagedId] });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT attachments FROM messages WHERE task_id=? AND role='user'").get(task.id);
    const list = JSON.parse(row.attachments);
    assert.equal(list.length, 1);
    assert.equal(list[0].name, '合同扫描.pdf');
    assert.equal(list[0].sha256, staged.sha256);
    assert.ok(list[0].path.startsWith(task.id + '/'), '元信息 path 指向工单附件目录');
  } finally { db.close(); }
  // 文件已移入 attachments/<ticketId>/。
  const files = await lstat(join(dir, 'attachments', task.id, staged.stagedId + '-合同扫描.pdf'));
  assert.ok(files.isFile());
  // 会话读回：attachments 已解析为数组。
  const room = core.getRoom('dm:chief');
  const msg = room.messages.find(m => m.taskId === task.id);
  assert.equal(msg.attachments[0].name, '合同扫描.pdf');
  // 同参重放：不重复 commit、返回原工单。
  const again = core.submit({ roomId: 'dm:chief', text: '带附件交办', requestId: 'a1', attachments: [staged.stagedId] });
  assert.equal(again.id, task.id);
  // commit 失败：整笔回滚，不留半张工单（独立目录避免 runtime_owner 冲突）。
  const dir2 = await mkdtemp(join(tmpdir(), 'tickets-attach-fail-'));
  t.after(async () => { await core2?.close(); await rm(dir2, { recursive: true, force: true }); });
  const dbPath2 = await openLedger({ dataDir: dir2 });
  const core2 = createCore({ dbPath: dbPath2, bots, run: async () => '答', commitAttachments: () => { throw new Error('暂存件已丢失'); } });
  assert.throws(() => core2.submit({ roomId: 'dm:chief', text: '坏附件', requestId: 'a2', attachments: ['nope'] }), /暂存件已丢失/);
  const check = new DatabaseSync(dbPath2, { readOnly: true });
  try { assert.equal(check.prepare("SELECT count(*) n FROM tickets WHERE kind='chat'").get().n, 0, '失败提交不留工单'); }
  finally { check.close(); }
  // 无 commitAttachments 而带附件：503 明确拒绝（第三个独立实例）。
  const dir3 = await mkdtemp(join(tmpdir(), 'tickets-attach-none-'));
  t.after(async () => { await core3?.close(); await rm(dir3, { recursive: true, force: true }); });
  const dbPath3 = await openLedger({ dataDir: dir3 });
  const core3 = createCore({ dbPath: dbPath3, bots, run: async () => '答' });
  assert.throws(() => core3.submit({ roomId: 'dm:chief', text: 'x', requestId: 'a3', attachments: ['x'] }), e => e.status === 503);
});

// —— 工单路由：pin/tags/archive/sort + 附件 stage/下载 ——
const reqOf = (body) => ({
  headers: { 'content-type': 'application/json' },
  async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); },
});
const resStub = () => {
  const chunks = [];
  const res = new Writable({write(c, encoding, done) { chunks.push(Buffer.from(c)); done(); }});
  res.chunks = chunks;
  res.writeHead = (status, headers) => { res.head = {status, headers}; };
  return res;
};
const callRoute = async (routes, method, path, { req, res } = {}) => {
  const url = new URL('http://localhost' + path);
  return dispatchTicketRoute(routes, method, url.pathname, req ?? reqOf(),
    { url, res: res ?? resStub(), json: (status, value) => ({ status, value }) });
};

test('工单路由：pin 切换、标签校验、归档两段式（completed 且无未读）、排序过滤', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tickets-routes-'));
  t.after(async () => { await router?.close(); await db?.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA busy_timeout=5000;');
  const router = openRouter({ dbPath, artifactRoot: join(dir, 'artifacts'), sources: { src: dir },
    worker: async (input) => { if (input.path === 'boom.js') throw new Error('supposed to fail'); return { complete: true, files: [] } } });
  const emitted = [];
  const routes = registerTicketRoutes({ db, dataDir: dir, router, err: (status, message) => Object.assign(new Error(message), { status }), emit: (topic, payload) => emitted.push({ topic, payload }) });
  const status = async (method, path, opts) => {
    try { const r = await callRoute(routes, method, path, opts); return r ?? { status: 200, value: undefined }; }
    catch (e) { return { status: e.status ?? 500, error: e.message }; }
  };
  // 三张分析工单：completed（将归档）、failed（未完成，归档拒绝）、completed（留敞口验证状态排序）。
  const done = router.initial({ source: 'src', title: '已完成工单', action: 'inventory', path: '', requestId: 'rt-done' });
  const stuck = router.initial({ source: 'src', title: '失败工单', action: 'file', path: 'boom.js', requestId: 'rt-stuck' });
  const open = router.initial({ source: 'src', title: '敞口工单', action: 'inventory', path: '', requestId: 'rt-open' });
  await until(() => router.get(done.id)?.state === 'completed', '分析工单未完成');
  await until(() => router.get(stuck.id)?.state === 'failed', '失败工单未落地');
  await until(() => router.get(open.id)?.state === 'completed', '敞口工单未完成');
  // pin：两次切换 true/false，事件齐。
  assert.deepEqual((await status('POST', '/api/tickets/' + encodeURIComponent(done.id) + '/pin')).value, { id: done.id, pinned: true });
  assert.deepEqual((await status('POST', '/api/tickets/' + encodeURIComponent(done.id) + '/pin')).value, { id: done.id, pinned: false });
  assert.ok(emitted.filter(e => e.topic === 'ticket.pinned').length === 2);
  assert.equal((await status('POST', '/api/tickets/不存在/pin')).status, 404);
  // tags：合法整组替换；9 个或 25 字 → 400。
  assert.deepEqual((await status('POST', '/api/tickets/' + encodeURIComponent(done.id) + '/tags', { req: reqOf({ tags: ['合同', '证据'] }) })).value.tags, ['合同', '证据']);
  assert.equal((await status('POST', '/api/tickets/' + encodeURIComponent(done.id) + '/tags', { req: reqOf({ tags: Array.from({ length: 9 }, () => 'x') }) })).status, 400);
  assert.equal((await status('POST', '/api/tickets/' + encodeURIComponent(done.id) + '/tags', { req: reqOf({ tags: ['x'.repeat(25)] }) })).status, 400);
  // 归档两段式：未完成拒（409）；completed 且无房间 → 200 带注明。
  assert.equal((await status('POST', '/api/tickets/' + encodeURIComponent(stuck.id) + '/archive', { req: reqOf({}) })).status, 409);
  const archived = await status('POST', '/api/tickets/' + encodeURIComponent(done.id) + '/archive', { req: reqOf({}) });
  assert.equal(archived.status, 200);
  assert.equal(archived.value.archived, true);
  assert.match(archived.value.note, /没有关联会话/);
  // 归档的工单带已读门槛：房间里有未读回执 → 409；全部 read → 200。
  const tdb = new DatabaseSync(dbPath);
  let chatDoneId, roomId;
  try {
    roomId = 'group:unread-probe';
    tdb.prepare("INSERT INTO rooms(id,name,kind,members,updated_at) VALUES(?,?,'group','[\"chief\",\"second\"]','now')").run(roomId, '未读探针');
    chatDoneId = 'chat-done-1';
    tdb.prepare("INSERT INTO tickets(id,request_id,kind,bot_id,room_id,goal,state,created_at,updated_at) VALUES(?,?,'chat','chief',?,?,'completed','now','now')")
      .run(chatDoneId, 'chat-done-1', roomId, '已完成聊天');
    tdb.prepare("INSERT INTO message_outbox(id,room_id,from_bot,body_hash,nonce,task_id,state,created_at,updated_at) VALUES('ob-1',?,'user','ab','n',?,'sent','now','now')")
      .run(roomId, chatDoneId);
  } finally { tdb.close(); }
  const blocked = await status('POST', '/api/tickets/' + chatDoneId + '/archive', { req: reqOf({}) });
  assert.equal(blocked.status, 409);
  assert.match(blocked.error, /未读/);
  const udb = new DatabaseSync(dbPath);
  try { udb.prepare("UPDATE message_outbox SET state='read' WHERE id='ob-1'").run(); } finally { udb.close(); }
  const okArchive = await status('POST', '/api/tickets/' + chatDoneId + '/archive', { req: reqOf({}) });
  assert.equal(okArchive.status, 200);
  assert.equal(okArchive.value.note, undefined, '已读后归档不再注明');
  // 排序过滤：默认排除已归档；archived=only 只给已归档；sort=pinned 置顶在前；sort=state 按六态序。
  await status('POST', '/api/tickets/' + encodeURIComponent(stuck.id) + '/pin');
  const listed = await status('GET', '/api/tickets?sort=pinned&archived=excluded');
  assert.equal(listed.status, 200);
  assert.equal(listed.value.tickets.some(x => x.id === done.id), false, '默认排除已归档');
  assert.equal(listed.value.tickets[0].id, stuck.id, '置顶在前');
  assert.deepEqual(listed.value.tickets[0].tags, [], '未设标签兼容为空数组');
  const only = await status('GET', '/api/tickets?archived=only');
  assert.deepEqual(only.value.tickets.map(x => x.id), [done.id], 'archived=only 只含已归档（排序查询覆盖分析工单现势列表）');
  const byState = await status('GET', '/api/tickets?sort=state');
  assert.deepEqual(byState.value.tickets.map(x => x.id), [open.id, stuck.id], 'state 排序按六态序（completed 先于 failed）');
  assert.equal((await status('GET', '/api/tickets?sort=bad')).status, 400);
  assert.equal((await status('GET', '/api/tickets?archived=bad')).status, 400);
  // 不带参数：返回 false 放行既有路由。
  assert.equal(await callRoute(routes, 'GET', '/api/tickets'), false, '无参放行');
});

test('附件路由：stage 201 带元信息、下载同一安全口径、越界与缺失拒绝', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tickets-routes-dl-'));
  t.after(async () => { await router?.close(); await db?.close(); await rm(dir, { recursive: true, force: true }); });
  const dbPath = await openLedger({ dataDir: dir });
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  const router = openRouter({ dbPath, artifactRoot: join(dir, 'artifacts'), sources: { src: dir }, worker: async () => ({ complete: true, files: [] }) });
  const routes = registerTicketRoutes({ db, dataDir: dir, router, err: (status, message) => Object.assign(new Error(message), { status }) });
  const status = async (method, path, opts) => {
    try { const r = await callRoute(routes, method, path, opts); return r ?? { status: 200, value: undefined }; }
    catch (e) { return { status: e.status ?? 500, error: e.message }; }
  };
  // stage：base64 进、元信息出、201。
  const body = { name: '样本 数据.txt', dataBase64: Buffer.from('你好附件').toString('base64') };
  const stagedRoute = await status('POST', '/api/attachments/stage', { req: reqOf(body) });
  assert.equal(stagedRoute.status, 201);
  assert.equal(stagedRoute.value.name, '样本 数据.txt');
  assert.match(stagedRoute.value.stagedId, /^[0-9a-f-]{36}$/);
  // commit 到一张已登记工单名下再下载。
  const ticketId = 'dl-ticket-1';
  const wdb = new DatabaseSync(dbPath);
  try {
    wdb.prepare("INSERT INTO tickets(id,request_id,kind,bot_id,goal,state,created_at,updated_at) VALUES(?,?,'analysis','worker-x','工单','completed','now','now')")
      .run(ticketId, 'rt-dl-1');
  } finally { wdb.close(); }
  const meta = commit(dir, stagedRoute.value.stagedId, ticketId);
  const res = resStub();
  const dl = await status('GET', '/api/attachments/' + encodeURIComponent(ticketId) + '/' + encodeURIComponent(meta.path.split('/')[1]), { res });
  assert.equal(dl.status, 200);
  assert.equal(Buffer.concat(res.chunks).toString('utf8'), '你好附件');
  assert.equal(res.head.status, 200);
  assert.match(res.head.headers['content-disposition'], /attachment/);
  // 缺失 404、越界 400、非 JSON 415。
  assert.equal((await status('GET', '/api/attachments/' + ticketId + '/没有.txt')).status, 404);
  assert.equal((await status('GET', '/api/attachments/' + ticketId + '/..%2Fescape.txt')).status, 400);
  assert.equal((await status('POST', '/api/attachments/stage', { req: { headers: {}, async *[Symbol.asyncIterator]() {} } })).status, 415);
  // >20MiB base64 → 413。
  const big = await status('POST', '/api/attachments/stage', { req: reqOf({ name: 'big.bin', dataBase64: Buffer.alloc(ATTACHMENT_MAX + 1024).toString('base64') }) });
  assert.equal(big.status, 413);
});

test('带全角括号、标点及超长中文的附件可提交并取回',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'attachment-name-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  for(const name of ['报告（修订）.pdf','原样 & 进度 (2) +1.txt','中文'.repeat(70)+'.docx']){
    const staged=stage(dir,'chief',name,Buffer.from('内容'));
    const meta=commit(dir,staged.stagedId,'ticket');
    const file=resolveAttachmentPath(dir,'ticket',meta.path.split('/')[1]);
    assert.ok(Buffer.byteLength(file.name)<=255);
    assert.equal(file.size,6);
    assert.ok(file.name.endsWith(name.slice(name.lastIndexOf('.'))));
  }
});
