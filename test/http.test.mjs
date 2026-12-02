import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request as rawHttp } from 'node:http';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../src/server.mjs';

const ownerToken = 'synthetic-local-owner-token-0123456789abcdef';
const bots = [
  { id: 'chief', primary:true, name: '胖蹲', role: '总调度', backend: 'api', model: 'synthetic-chief', baseUrl: 'http://127.0.0.1:1/v1' },
  { id: 'math', name: '数学', role: '数学复核', backend: 'api', model: 'synthetic-math', baseUrl: 'http://127.0.0.1:1/v1' },
  { id: 'history', name: '文史', role: '史料复核', backend: 'api', model: 'synthetic-history', baseUrl: 'http://127.0.0.1:1/v1' },
];
const roomPath = id => '/api/rooms/' + encodeURIComponent(id);
const stateOf = task => task?.state ?? task?.status;
const ok = res => assert.ok(res.status >= 200 && res.status < 300, JSON.stringify(res));
const delayAbort = signal => sleep(10_000, undefined, { signal });
const taskBody = ({ body }) => body?.task ?? body;
const roomBody = ({ body }) => body?.room ?? body;
function taskIn(room, id) { return room.tasks.find(x => x.id === id); }
async function until(fn, label) {
  const expiry = Date.now() + 3500;
  do {
    const result = await fn();
    if (result) return result;
    await sleep(25);
  } while (Date.now() < expiry);
  assert.fail('未观察到：' + label);
}
async function fixture(t, run, configuredBots = bots, options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-http-'));
  let server;
  async function open() {
    server = await startServer({ dataDir, token: ownerToken, bots: configuredBots, host: '127.0.0.1', port: 0, run, ...options });
  }
  async function close() {
    const current = server;
    server = null;
    if (current) await current.close();
  }
  t.after(async () => { await close(); await rm(dataDir, { recursive: true, force: true }); });
  await open();
  async function request(path, { body, token = ownerToken, method = body === undefined ? 'GET' : 'POST', headers = {} } = {}) {
    const response = await fetch(new URL(path, server.url), {
      method,
      headers: {
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(2500),
      redirect: 'manual',
    });
    const raw = await response.text();
    return { status: response.status, raw, headers: response.headers, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(raw) : raw };
  }
  async function getRoom(id) { const r = await request(roomPath(id)); ok(r); return roomBody(r); }
  async function getTaskState(roomId, id, accepted) {
    return until(async () => {
      const task = taskIn(await getRoom(roomId), id);
      return accepted.includes(stateOf(task)) ? task : false;
    }, id + ' 进入 ' + accepted.join('/'));
  }
  async function submit(roomId, body) { const r = await request(roomPath(roomId) + '/messages', { body }); ok(r); return taskBody(r); }
  const id = newBot => ({ text: newBot, requestId: randomUUID() });
  return { request, open, close, getRoom, getTaskState, submit, id, url: () => server.url };
}

test('HTTP：登录、手机网页、私聊隔离、群成员与定向回复', async t => {
  const calls = [];
  const f = await fixture(t, async args => {
    const { bot, text, roomId, messages } = args;
    calls.push({ botId: bot.id, text, roomId, messages });
    return '验收回执：' + bot.id + '｜' + text;
  });
  for (const token of [null, 'bad-local-token']) {
    const denial = await f.request('/api/state', { token });
    assert.equal(denial.status, 401);
    assert.doesNotMatch(denial.raw, /数学复核|synthetic-math/);
  }
  const page = await f.request('/', { token: null });
  ok(page);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  assert.match(page.raw, /viewport/i);
  assert.match(page.raw, /胖蹲/);
  assert.doesNotMatch(page.raw, new RegExp(ownerToken));

  const initial = await f.request('/api/state');
  ok(initial);
  const { rooms } = initial.body;
  assert.deepEqual(initial.body.bots.map(x => x.id).sort(), ['chief', 'history', 'math']);
  assert.equal(rooms.filter(x => x.kind === 'dm').length, 3);
  const dm = bot => rooms.find(room => room.members.length === 1 && room.members[0] === bot).id;
  const mathId = dm('math');
  const chiefId = dm('chief');
  const privateText = '仅数学私聊才能看到';
  const da = await f.submit(mathId, f.id(privateText));
  await f.getTaskState(mathId, da.id, ['completed']);
  assert.match((await f.getRoom(mathId)).messages[0].text, /仅数学私聊/);
  assert.doesNotMatch(JSON.stringify(await f.getRoom(chiefId)), /仅数学私聊/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].botId, 'math');

  const ga = await f.request('/api/groups', { body: { name: '合成复核群', members: ['chief', 'history'] } });
  ok(ga);
  const group = roomBody(ga);
  assert.equal(group.kind, 'group');
  assert.deepEqual([...group.members].sort(), ['chief', 'history']);
  const unauthorized = await f.request(roomPath(group.id) + '/messages',
    { body: { ...f.id('非成员不得接单'), botId: 'math' } });
  assert.ok([400, 403, 404, 409, 422].includes(unauthorized.status), JSON.stringify(unauthorized));
  const a = await f.submit(group.id, f.id('由胖蹲接住'));
  await f.getTaskState(group.id, a.id, ['completed']);
  const b = await f.submit(group.id, { ...f.id('只由文史回复'), botId: 'history' });
  await f.getTaskState(group.id, b.id, ['completed']);
  assert.deepEqual(calls.map(x => x.botId), ['math', 'chief', 'history']);
  assert.doesNotMatch(JSON.stringify(calls[1].messages), /仅数学私聊/);
  assert.doesNotMatch(JSON.stringify(calls[2].messages), /仅数学私聊/);
  assert.equal((await f.getRoom(group.id)).messages.length, 4);
});

test('HTTP：同一请求只进账一次；运行可停、续办与重启可读回', async t => {
  const calls = [];
  const f = await fixture(t, async ({ bot, text, signal, operationId, attempt }) => {
    calls.push({ botId: bot.id, text, operationId, attempt });
    if (calls.length === 1) await delayAbort(signal);
    return '同一任务恢复结果';
  });
  const st = await f.request('/api/state');
  ok(st);
  const roomId = st.body.rooms.find(x => x.members.length === 1 && x.members[0] === 'chief').id;
  const body = f.id('可停再续');
  const [a, b] = await Promise.all([f.submit(roomId, body), f.submit(roomId, body)]);
  assert.equal(a.id, b.id);
  const conflicting = await f.request(roomPath(roomId) + '/messages', { body: { ...body, text: '同编号但不同内容' } });
  assert.equal(conflicting.status, 409);
  const taskResponse = await f.request('/api/tasks/' + encodeURIComponent(a.id));
  ok(taskResponse);
  assert.equal(taskBody(taskResponse).id, a.id);
  await f.getTaskState(roomId, a.id, ['running']);
  assert.equal(calls.length, 1);
  const stopping = await f.request('/api/tasks/' + encodeURIComponent(a.id) + '/stop', { body: {} });
  ok(stopping);
  await f.getTaskState(roomId, a.id, ['failed']);
  assert.equal(calls.length, 1, '停止后不能自动重复执行');
  const resuming = await f.request('/api/tasks/' + encodeURIComponent(a.id) + '/resume', { body: {} });
  ok(resuming);
  const terminal = await f.getTaskState(roomId, a.id, ['completed']);
  assert.equal(terminal.result, '同一任务恢复结果');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].operationId);
  assert.equal(calls[0].operationId, calls[1].operationId);
  assert.ok(calls[1].attempt > calls[0].attempt);
  await f.close();
  await f.open();
  const resumedRoom = await f.getRoom(roomId);
  assert.equal(resumedRoom.messages.length, 2);
  assert.equal(resumedRoom.tasks.length, 1);
  assert.equal(resumedRoom.tasks[0].id, a.id);
  const oldRequest = await f.submit(roomId, body);
  assert.equal(oldRequest.id, a.id);
  assert.equal(calls.length, 2);
  const noRepeat = await f.request('/api/tasks/' + encodeURIComponent(a.id) + '/resume', { body: {} });
  assert.ok(noRepeat.status >= 400 || taskBody(noRepeat).id === a.id, JSON.stringify(noRepeat));
  assert.equal(calls.length, 2);
});

test('HTTP：进程崩溃后自动续跑：零重做、结果只落一次（A1）', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-crash-'));
  let server;
  const moduleUrl = new URL('../src/server.mjs', import.meta.url);
  const runner = `
    import { startServer } from ${JSON.stringify(moduleUrl.href)};
    const instance = await startServer({
      dataDir: ${JSON.stringify(dataDir)}, token: ${JSON.stringify(ownerToken)},
      bots: ${JSON.stringify(bots)}, host: '127.0.0.1', port: 0,
      run: async () => await new Promise(() => {}),
    });
    console.log('READY:' + instance.url);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', runner], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const childExited = once(child, 'exit');
  const childClosed = once(child, 'close');
  // If spawn itself fails, the readiness race reports it. Prevent an unrelated
  // unhandled rejection from the cleanup promise.
  childExited.catch(() => {});
  childClosed.catch(() => {});
  let stderr = '';
  child.stderr.on('data', part => { stderr = (stderr + part).slice(-800); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    // 'exit' leaves stdio pipes open; destroy them and await 'close' so the
    // runner terminates on its own.
    child.stdout.destroy();
    child.stderr.destroy();
    await childClosed.catch(() => {});
    await childExited.catch(() => {});
    if (server) await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout });
  const firstUrl = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(4000) }).then(([line]) => {
      assert.match(line, /^READY:http:\/\/127\.0\.0\.1:\d+\/?$/);
      return line.slice(6);
    }),
    childExited.then(([code]) => assert.fail('测试子进程未就绪：' + code + ' ' + stderr)),
  ]);
  async function request(base, path, body) {
    const response = await fetch(new URL(path, base), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(2500),
    });
    const parsed = await response.json();
    assert.ok(response.ok, JSON.stringify(parsed));
    return parsed;
  }
  const roomId = (await request(firstUrl, '/api/state')).rooms.find(x => x.members[0] === 'chief').id;
  const a = await request(firstUrl, roomPath(roomId) + '/messages', { requestId: randomUUID(), text: '进程意外停止' });
  const findTask = async base => taskIn(await request(base, roomPath(roomId)), a.id);
  await until(async () => stateOf(await findTask(firstUrl)) === 'running', '子进程任务已运行');
  child.kill('SIGKILL');
  await childClosed;
  // A1 反转：重启即自动续跑（queued 照旧），不人工续办；未完成的调用恰好补跑一次。
  let restartedCalls = 0;
  server = await startServer({
    dataDir, token: ownerToken, bots, host: '127.0.0.1', port: 0,
    run: async () => { restartedCalls += 1; return '自动续办完成'; },
  });
  await until(async () => stateOf(await findTask(server.url)) === 'completed', '原任务自动续跑完成');
  const final = await request(server.url, roomPath(roomId));
  assert.equal(restartedCalls, 1, '已完成调用零重复执行：崩溃前未完成，续跑恰好一次');
  assert.equal(final.tasks.length, 1, '同一张工单只留一份');
  assert.equal(final.messages.length, 2, '结果只落一次：一条用户消息、一条最终回执');
  await until(async () => {
    const again = await request(server.url, roomPath(roomId));
    return again.tasks.length === 1 && again.messages.length === 2 && restartedCalls === 1;
  }, '重启读回后无重复执行、无重复回执');
});

test('HTTP：从真实应用入口路由到可配置兼容 API（仅本机合成端点）', async t => {
  const received = [];
  const mock = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({ method: req.method, path: req.url, payload: JSON.parse(Buffer.concat(chunks)) });
    const user = received.at(-1).payload.messages.at(-1).content;
    if (user === '模拟额度不足') {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '合成敏感上游错误-不能展示' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '合成 API 已返回', role: 'assistant' } }] }));
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(async () => {
    mock.closeAllConnections();
    await new Promise(resolve => mock.close(resolve));
  });
  const mockUrl = 'http://127.0.0.1:' + mock.address().port + '/v1';
  const f = await fixture(t, undefined, bots.map(bot => ({ ...bot, baseUrl: mockUrl })));
  const state = await f.request('/api/state');
  ok(state);
  const id = state.body.rooms.find(r => r.members[0] === 'math').id;
  const success = await f.submit(id, f.id('逐项验收'));
  const finished = await f.getTaskState(id, success.id, ['completed']);
  assert.equal(finished.result, '合成 API 已返回');
  assert.equal(received.length, 1);
  assert.equal(received[0].path, '/v1/chat/completions');
  assert.equal(received[0].method, 'POST');
  assert.equal(received[0].payload.model, 'synthetic-math');
  assert.equal(received[0].payload.messages.at(-1).content, '逐项验收');
  const failure = await f.submit(id, f.id('模拟额度不足'));
  await f.getTaskState(id, failure.id, ['failed']);
  assert.equal(received.length, 2);
  assert.doesNotMatch(JSON.stringify(await f.getRoom(id)), /合成敏感上游错误/);
});

test('HTTP：环回监听；私网入口的 Host、来源与访问口令边界', async t => {
  const originA = 'https://pangdun-a.example.test';
  const originB = 'https://pangdun-b.example.test';
  const f = await fixture(t, async () => '合成回执', bots.map(bot => ({ ...bot, keyEnv: 'SYNTHETIC_PRIVATE_PROVIDER_KEY' })), { allowedOrigins: [originA, originB] });
  // Test the app boundary directly; fetch may rewrite a custom Host.
  const req = (host, origin, token = ownerToken) => new Promise((resolve, reject) => {
    const outbound = rawHttp(new URL('/api/state', f.url()), {
      headers: { ...(host ? { host } : {}), ...(origin ? { origin } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}) },
      signal: AbortSignal.timeout(2500),
    }, response => {
      const chunks = [];
      response.on('data', part => chunks.push(part));
      response.on('end', () => resolve({ status: response.statusCode, raw: Buffer.concat(chunks).toString() }));
      response.on('error', reject);
    });
    outbound.on('error', reject);
    outbound.end();
  });
  assert.equal((await req('other.example.test')).status, 403);
  assert.equal((await req(null, 'https://other.example.test')).status, 403);
  assert.equal((await req('pangdun-a.example.test', originA, null)).status, 401);
  const correct = await req('pangdun-a.example.test', originA);
  ok(correct);
  assert.doesNotMatch(correct.raw, /baseUrl|keyEnv|SYNTHETIC_PRIVATE_PROVIDER_KEY|127[.]0[.]0[.]1:1/);
  assert.equal((await req('pangdun-a.example.test', 'http://pangdun-a.example.test')).status, 403);
  assert.equal((await req('pangdun-a.example.test', originB)).status, 403);
  const page = await f.request('/', { token: null });
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  await assert.rejects(() => startServer({ dataDir: 'not-created', token: ownerToken, bots, host: '0.0.0.0' }), /环回/);
});

test('HTTP：连续点名多位只写一条人类消息，每位独立；结果可在同群有据转交', async t => {
  const calls=[];
  const f=await fixture(t,async ({bot,text,messages})=>{
    calls.push({bot:bot.id,text,messages});
    return '合成回执 '+bot.id+' '+text;
  });
  const group=roomBody(await f.request('/api/groups',{body:{name:'复核小组',members:['chief','math','history']}}));
  const body={text:'@数学，@文史：各自给一个初步判断',requestId:randomUUID()};
  const first=await f.request(roomPath(group.id)+'/messages',{body});
  assert.equal(first.status,202);
  const ids=first.body.tasks.map(x=>x.id);
  assert.deepEqual(first.body.tasks.map(x=>x.botId),['math','history']);
  const again=await f.request(roomPath(group.id)+'/messages',{body});
  assert.deepEqual(again.body.tasks.map(x=>x.id),ids);
  const changed=await f.request(roomPath(group.id)+'/messages',{body:{...body,text:'另一个意思'}});
  assert.equal(changed.status,409);
  await Promise.all(ids.map(id=>f.getTaskState(group.id,id,['completed'])));
  assert.equal((await f.getRoom(group.id)).messages.filter(m=>m.role==='user').length,1);
  assert.equal(calls.length,2);
  assert.equal(calls[1].messages.length,0,'同批任务不把前一位的回答当自己的上下文');
  const handoff=await f.submit(group.id,{text:'汇总数学回执',botId:'chief',sourceTaskId:ids[0],requestId:randomUUID()});
  const result=await f.getTaskState(group.id,handoff.id,['completed']);
  assert.equal(result.sourceTaskId,ids[0]);
  assert.equal(calls.length,3);
  assert.match(calls[2].messages.at(-1).text,/同群转交的上一步回执.*\n合成回执 math/u);
  const reject=await f.request('/api/rooms/dm%3Achief/messages',{body:{text:'不要外传',sourceTaskId:ids[0],requestId:randomUUID()}});
  assert.equal(reject.status,400);
});
