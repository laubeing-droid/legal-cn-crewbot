import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer, classifyNotify, NOTIFY_CAPS } from '../src/server.mjs';

const ownerToken = 'notify-push-local-owner-token-0123456789abcdef';
const until = async (predicate, label, ms = 15000) => {
  const expiry = Date.now() + ms;
  do {
    const hit = await predicate();
    if (hit) return hit;
    await sleep(25);
  } while (Date.now() < expiry);
  assert.fail('未观察到：' + label);
};
const ok = res => assert.ok(res.status >= 200 && res.status < 300, JSON.stringify(res.body ?? res.raw));
const envelopeOf = note => { const { roomId, ...envelope } = note; return envelope; };

// B3 分类单元：三类紧急出信封，其余不推；信封只有契约四字段且带上限。
test('B3 分类：approval.required/例程失败/@me 出信封，其余事件不推', () => {
  const ctx = { botName: id => (id === 'chief' ? '胖蹲' : id), roomKind: id => (id === 'dm:chief' ? 'direct' : 'group'), ticketRoom: () => 'dm:chief' };
  // 待审批：roomId 缺 → 深链去工作台；有 room → 回原会话。
  const approval = classifyNotify('approval.required', { taskId: 't', botId: 'chief', roomId: null, approvalId: 'a', argHash: 'h', name: 'create_file', path: '产物.txt', reason: null }, ctx);
  assert.equal(approval.kind, 'approval');
  assert.equal(approval.deepLink, '/work');
  const approvalInRoom = classifyNotify('approval.required', { roomId: 'dm:chief', name: 'create_file', path: '产物.txt' }, ctx);
  assert.equal(approvalInRoom.deepLink, '/#room=' + encodeURIComponent('dm:chief'));
  // 例程失败：routine.blocked 是紧急；有 ticket → 回工单所在会话，无 ticket → 例程页。
  const blocked = classifyNotify('routine.blocked', { routineId: 'r1', runId: 'x', outcome: 'deliver_failed', ticketId: null }, ctx);
  assert.equal(blocked.kind, 'question', '契约 kind 枚举：例程受阻归 question');
  assert.equal(blocked.deepLink, '/routines');
  assert.ok(blocked.body.includes('投递'), '受阻文案说明后果');
  const blockedInRoom = classifyNotify('routine.blocked', { routineId: 'r1', outcome: 'paused_blocked', ticketId: 't9' }, ctx);
  assert.equal(blockedInRoom.deepLink, '/#room=' + encodeURIComponent('dm:chief'));
  for (const unknownOutcome of ['mystery_outcome']) {
    assert.ok(classifyNotify('routine.blocked', { outcome: unknownOutcome }, ctx).body.length > 0, '未知受阻结果也有文案');
  }
  // 例程触发不是失败：两种 topic 形（W3 例程工人 / runtime 侧）都不推。
  assert.equal(classifyNotify('routine.fired', { routineId: 'r1', runId: 'x', outcome: 'fired', ticketId: 't1' }, ctx), null);
  assert.equal(classifyNotify('routine.fired', { taskId: 't1', botId: 'chief', roomId: 'dm:chief', routineId: 'r1' }, ctx), null);
  // @me：私聊里发给我的新消息；群内机器人讨论与用户自己的消息不推。
  const me = classifyNotify('message.created', { roomId: 'dm:chief', taskId: 't', botId: 'chief', role: 'assistant', text: '回执正文' }, ctx);
  assert.equal(me.kind, 'message');
  assert.equal(me.title, '胖蹲');
  assert.equal(me.deepLink, '/#room=' + encodeURIComponent('dm:chief'));
  assert.equal(classifyNotify('message.created', { roomId: 'group:x', botId: 'chief', role: 'assistant', text: '群聊' }, ctx), null);
  assert.equal(classifyNotify('message.created', { roomId: 'dm:chief', role: 'user', text: '我自己发的' }, ctx), null);
  // 非紧急事件一律不推。
  for (const [topic, payload] of [['task.state', { state: 'completed' }], ['task.phase', { phase: 'generating' }], ['outbox.updated', { id: 'x' }], ['team.final', { teamId: 'x' }], ['approval.decided', { taskId: 't' }], ['notify.push_skipped', { kind: 'message' }]]) {
    assert.equal(classifyNotify(topic, payload, ctx), null, '不推：' + topic);
  }
});

test('B3 信封格式与上限：四字段、title/body/deepLink 截断到上限', () => {
  const longName = '测'.repeat(80);
  const ctx = { botName: () => longName, roomKind: () => 'direct', ticketRoom: () => null };
  const me = classifyNotify('message.created', { roomId: 'dm:chief', botId: 'chief', role: 'assistant', text: '长'.repeat(500) }, ctx);
  const envelope = envelopeOf(me);
  assert.deepEqual(Object.keys(envelope).sort(), ['body', 'deepLink', 'kind', 'title'], '信封只有契约四字段');
  assert.equal(envelope.title.length, NOTIFY_CAPS.title);
  assert.equal(envelope.body.length, NOTIFY_CAPS.body);
  assert.ok(envelope.deepLink.length <= NOTIFY_CAPS.deepLink);
  const approval = envelopeOf(classifyNotify('approval.required', { roomId: null, botId: 'chief', reason: '理'.repeat(400), name: 'create_file', path: 'p' }, ctx));
  assert.equal(approval.body.length, NOTIFY_CAPS.body, '审批正文同样截断');
});

async function fixture(t, { pushSealed, bots } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-notify-'));
  const calls = [];
  const record = note => { calls.push(note); return true; };
  const server = await startServer({
    dataDir, token: ownerToken, host: '127.0.0.1', port: 0, synthetic: true,
    ...(pushSealed ? { pushSealed } : {}),
    bots: bots ?? [
      { id: 'chief', primary: true, name: '胖蹲', role: '总调度', notify: true, backend: 'synthetic', tools: ['create_file'] },
      { id: 'scribe', name: '文书', role: '写作', notify: true, backend: 'synthetic' },
    ],
  });
  t.after(async () => { await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  const request = async (path, { body, token = ownerToken, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const response = await fetch(new URL(path, server.url), {
      method,
      headers: {
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
      redirect: 'manual',
    });
    const raw = await response.text();
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, raw, body: type.includes('application/json') ? JSON.parse(raw) : raw };
  };
  const connect = (path, token = ownerToken) => {
    const controller = new AbortController();
    const frames = [];
    const ready = (async () => {
      const res = await fetch(new URL(path, server.url), { headers: token ? { authorization: 'Bearer ' + token } : {}, signal: controller.signal });
      if (!res.ok) return res;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const handle = block => {
        let frame = null;
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) continue;
          const m = /^(\w+):(.*)$/.exec(line);
          if (!m) continue;
          frame ??= {};
          frame[m[1]] = m[2];
        }
        if (frame && frame.event !== undefined) frames.push({ seq: Number(frame.id), topic: frame.event, payload: JSON.parse(frame.data) });
      };
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let index;
            while ((index = buffer.indexOf('\n\n')) >= 0) { handle(buffer.slice(0, index)); buffer = buffer.slice(index + 2); }
          }
          if (buffer) handle(buffer);
        } catch (e) { if (!controller.signal.aborted) throw e; }
      })();
      return res;
    })();
    const waitForFrame = async (predicate, label, ms = 15000) => until(() => frames.find(predicate), label, ms);
    return { ready, frames, waitForFrame, close: () => controller.abort() };
  };
  const dmOf = async botId => {
    const state = await request('/api/state');
    ok(state);
    return state.body.rooms.find(room => room.kind === 'dm' && room.members[0] === botId).id;
  };
  return { request, connect, dmOf, calls, dataDir, url: () => server.url };
}

test('B3 集成：待审批与私聊新消息触发密封推；群聊讨论与非紧急事件不推', async t => {
  const calls = [];
  const f = await fixture(t, { pushSealed: note => { calls.push(note); return true; } });
  const stream = f.connect('/api/events');
  await stream.ready;
  const roomId = await f.dmOf('chief');
  // @me：私聊回执 → 密封推（kind=message，深链回原会话）。
  const sent = await f.request('/api/rooms/' + encodeURIComponent(roomId) + '/messages', { body: { text: '给我一份结论', requestId: 'probe-' + randomUUID() } });
  ok(sent);
  const mePush = await until(() => calls.find(n => n.kind === 'message'), '私聊新消息密封推');
  assert.equal(mePush.deepLink, '/#room=' + encodeURIComponent(roomId));
  assert.ok(mePush.body.length > 0 && mePush.title.length > 0);
  assert.deepEqual(Object.keys(mePush).sort(), ['body', 'deepLink', 'kind', 'title'], '信封只有契约四字段');
  // 例程触发（非失败）与用户自己发出的消息不推。用无工具的 scribe 跑，
  // 免得这单也走 create_file 审批、多出一份合法的 approval 推送。
  const routineJob = await f.request('/api/work', { body: { botId: 'scribe', goal: '例行差事', requestId: 'routine:probe:' + randomUUID() } });
  ok(routineJob);
  await stream.waitForFrame(x => x.topic === 'routine.fired' && x.payload.taskId === routineJob.body.id, 'routine.fired 事件入流');
  // 群里机器人回执不推（bot 对 bot/群的讨论不算 @me）。
  const group = await f.request('/api/groups', { body: { name: '验收群', members: ['chief', 'scribe'] } });
  ok(group);
  await f.request('/api/rooms/' + encodeURIComponent(group.body.id) + '/messages', { body: { text: '@chief 报个数', requestId: 'probe-' + randomUUID() } });
  await stream.waitForFrame(x => x.topic === 'message.created' && x.payload.role === 'assistant' && x.payload.roomId === group.body.id, '群聊助手回执');
  // 待审批 → 密封推（kind=approval，无房间深链去工作台）。
  const job = await f.request('/api/work', { body: { botId: 'chief', goal: '写一份产物', requestId: 'probe-' + randomUUID() } });
  ok(job);
  await stream.waitForFrame(x => x.topic === 'approval.required' && x.payload.taskId === job.body.id, 'approval.required 事件');
  const approvalPush = await until(() => calls.find(n => n.kind === 'approval'), '待审批密封推');
  assert.equal(approvalPush.deepLink, '/work');
  // 非紧急事件从不出推：全程只有 message 与 approval 两类。
  await until(() => stream.frames.some(x => x.topic === 'task.state' && x.payload.state === 'completed'), '有任务完成事件（非紧急类已流过）');
  assert.deepEqual(calls.map(n => n.kind), ['message', 'approval'], '只推了紧急两类，其余事件不出推');
  stream.close();
});

test('B3 集成：例程受阻（岗位变化）触发密封推', async t => {
  const calls = [];
  const f = await fixture(t, { pushSealed: note => { calls.push(note); return true; } });
  const created = await f.request('/api/routines', { body: { requestId: 'routine-create-' + randomUUID(), botId: 'scribe', title: '每刻一报', goal: '报一声进度', intervalMinutes: 15 } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const enabled = await f.request('/api/routines/' + encodeURIComponent(created.body.id) + '/enabled', { body: { enabled: true, confirmed: true } });
  ok(enabled);
  // 改岗位配置 → 例程 profile 校验失败 → tick 落 paused_blocked → routine.blocked 事件 → 密封推。
  const roster = await f.request('/api/bots');
  ok(roster);
  const bot = roster.body.bots.find(b => b.id === 'scribe');
  const edited = await f.request('/api/bots', { body: { revision: roster.body.revision, bot: { ...bot, role: '改版后的职责' } } });
  ok(edited);
  // 例程要到点才判定（due=启用时刻+周期）；测试把 due 拨到过去，等 5s 周期的 tick 判定。
  const db = new DatabaseSync(join(f.dataDir, 'pangdun.sqlite'), { timeout: 5000 });
  try { db.prepare('UPDATE crew_routines SET due=? WHERE id=?').run(Date.now() - 1000, created.body.id); }
  finally { db.close(); }
  const routinePush = await until(() => calls.find(n => n.kind === 'question' && n.deepLink === '/routines'), '例程受阻密封推', 20000);
  assert.equal(routinePush.deepLink, '/routines', '无工单可回 → 例程页');
  assert.deepEqual(Object.keys(routinePush).sort(), ['body', 'deepLink', 'kind', 'title']);
});

test('B3 未连接/失败如实记事件：不排队不重试', async t => {
  // 未注入 pushSealed：中继模块缺席或未连接都只记 notify.push_skipped，一次事件一次记录。
  const f = await fixture(t);
  const stream = f.connect('/api/events');
  await stream.ready;
  const roomId = await f.dmOf('chief');
  const sent = await f.request('/api/rooms/' + encodeURIComponent(roomId) + '/messages', { body: { text: '未连接也要如实记', requestId: 'probe-' + randomUUID() } });
  ok(sent);
  await stream.waitForFrame(x => x.topic === 'message.created' && x.payload.role === 'assistant', '助手回执已发出（推送尝试已发生）');
  const skipped = await stream.waitForFrame(x => x.topic === 'notify.push_skipped' && x.payload.kind === 'message', '未连接记 skipped 事件');
  assert.equal(skipped.payload.roomId, roomId);
  assert.ok(skipped.payload.reason.length > 0);
  await sleep(500);
  const skips = stream.frames.filter(x => x.topic === 'notify.push_skipped' && x.payload.kind === 'message');
  assert.equal(skips.length, 1, '一次紧急事件只记一次，不排队不重试');
  assert.equal(skips[0].payload.roomId, roomId);
  stream.close();
});

test('B3 pushSealed 抛错如实记 notify.push_failed', async t => {
  const f = await fixture(t, { pushSealed: () => { throw new Error('密封失败：密钥不可用'); } });
  const stream = f.connect('/api/events');
  await stream.ready;
  const roomId = await f.dmOf('chief');
  await f.request('/api/rooms/' + encodeURIComponent(roomId) + '/messages', { body: { text: '抛错也要如实记', requestId: 'probe-' + randomUUID() } });
  const failed = await stream.waitForFrame(x => x.topic === 'notify.push_failed' && x.payload.kind === 'message', '失败记 failed 事件');
  assert.equal(failed.payload.roomId, roomId);
  assert.match(failed.payload.error, /密封失败/);
  stream.close();
});

test('PIT-11 关闭岗位通知时跳过私聊密封推，审批仍推送',async t=>{
 const calls=[];
 const f=await fixture(t,{pushSealed:n=>{calls.push(n.kind);return true;},bots:[
  {id:'chief',name:'值班',primary:true,backend:'synthetic',notify:false,tools:['create_file']}
 ]});
 const stream=f.connect('/api/events');
 await stream.ready;
 const id=await f.dmOf('chief');
 ok(await f.request('/api/rooms/'+encodeURIComponent(id)+'/messages',{body:{text:'仅查看',requestId:randomUUID()}}));
 await stream.waitForFrame(x=>x.topic==='message.created'&&x.payload.role==='assistant','私聊完成');
 ok(await f.request('/api/work',{body:{botId:'chief',goal:'创建文件',requestId:randomUUID()}}));
 await until(()=>calls.includes('approval'),'审批推送');
 assert.deepEqual(calls,['approval']);
 stream.close();
});
