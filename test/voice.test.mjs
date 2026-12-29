import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { startServer } from '../src/server.mjs';
import { accept } from '../src/crew/ws.mjs';
import { EV, encodeEvent, decodeEvent } from '../src/crew/voice-doubao.mjs';

// 路由级联调：/api/voice 升级 → voice.mjs 会话 → 假豆包（ws.mjs 起的本地 WS 服务端）
// + 假 DeepSeek TTS（可注入）。新架构断言：每句最终转写 = core.submit 真实工单
// （会话里出现用户消息+岗位回执）、确认语 TTS 被调、451 打断只停播放不取消工单、
// 挂断后纪要工单+TTS 播报+时长留痕（纪要已生成/未生成）。

const ownerToken = 'synthetic-local-owner-token-0123456789abcdef';
const voiceUrlOf = (server, { room, bot, token = ownerToken }) =>
  server.url.replace(/^http/, 'ws') + '/api/voice?token=' + encodeURIComponent(token) + '&room=' + encodeURIComponent(room) + '&bot=' + bot;

const until = async (predicate, label, ms = 20000) => {
  const expiry = Date.now() + ms;
  do {
    const hit = await predicate();
    if (hit) return hit;
    await sleep(20);
  } while (Date.now() < expiry);
  assert.fail('未观察到：' + label);
};

function voiceClient(t, url) {
  const ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';
  const events = [];
  const wavs = [];
  const opened = new Promise(r => ws.addEventListener('open', r));
  const closed = new Promise(r => ws.addEventListener('close', ev => r(ev)));
  ws.addEventListener('message', ev => {
    if (typeof ev.data === 'string') events.push(JSON.parse(ev.data));
    else wavs.push(Buffer.from(new Uint8Array(ev.data)));
  });
  t.after(() => { try { ws.close(); } catch {} });
  return { ws, events, wavs, opened, closed, send: obj => ws.send(JSON.stringify(obj)) };
}

async function fakeDoubao(t) {
  const state = { sessionPayload: null, sessionId: null, audio: [], interrupts: 0, finished: [] };
  let conn = null;
  const push = (event, json) => { if (conn && state.sessionId) conn.sendBinary(encodeEvent(event, json, { sessionId: state.sessionId })); };
  const pushAudio = buf => { if (conn && state.sessionId) conn.sendBinary(encodeEvent(EV.ttsResponse, buf, { json: false, sessionId: state.sessionId })); };
  const server = createServer((req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (req, socket, head) => {
    conn = accept({ req, socket, head });
    if (!conn) return;
    conn.on('binary', frame => {
      const msg = decodeEvent(frame);
      if (msg.event === EV.startConnection) {
        conn.sendBinary(encodeEvent(EV.connectionStarted, {}));
      } else if (msg.event === EV.startSession) {
        state.sessionPayload = msg.json;
        state.sessionId = msg.sessionId;
        conn.sendBinary(encodeEvent(EV.sessionStarted, { dialog_id: 'dlg-1' }, { sessionId: msg.sessionId }));
      } else if (msg.event === EV.taskRequest) {
        state.audio.push(msg.payload);
      } else if (msg.event === EV.clientInterrupt) {
        state.interrupts += 1;
      } else if (msg.event === EV.finishSession || msg.event === EV.finishConnection) {
        state.finished.push(msg.event);
        if (msg.event === EV.finishSession) conn.sendBinary(encodeEvent(EV.sessionFinished, {}, { sessionId: msg.sessionId }));
        else conn.sendBinary(encodeEvent(EV.connectionFinished, {}));
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'ws://127.0.0.1:' + server.address().port;
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { endpoint, state, push, pushAudio };
}

function fakeTts() {
  const calls = [];
  const fn = async ({ text, key }) => {
    if (!key) throw new Error('TTS 未配置：岗位 keyEnv 未指向可用密钥'); // 与真实 TTS 同口径：无密钥即失败
    calls.push(text);
    const wav = Buffer.alloc(48);
    wav.write('RIFF', 0, 'latin1');
    wav.write(String(calls.length - 1).padStart(4, '0'), 4, 'latin1'); // 序号打标，客户端帧按序断言用
    return wav;
  };
  fn.calls = calls;
  return fn;
}

async function fixture(t, { tts = fakeTts() } = {}) {
  // This fixture exercises the Doubao protocol even on a local speech installation.
  const local=process.env.CREWBOT_LOCAL_VOICE;
  delete process.env.CREWBOT_LOCAL_VOICE;
  t.after(()=>{if(local!==undefined)process.env.CREWBOT_LOCAL_VOICE=local;});
  const doubao = await fakeDoubao(t);
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-voice-'));
  const savedEnv = { appId: process.env.DOUBAO_VOICE_APP_ID, accessKey: process.env.DOUBAO_VOICE_ACCESS_KEY, endpoint: process.env.DOUBAO_VOICE_ENDPOINT, ttsKey: process.env.SYNTH_TTS_KEY };
  process.env.DOUBAO_VOICE_APP_ID = '123456789';
  process.env.DOUBAO_VOICE_ACCESS_KEY = 'fake-access-token';
  process.env.DOUBAO_VOICE_ENDPOINT = doubao.endpoint;
  process.env.SYNTH_TTS_KEY = 'sk-fake-tts';
  const server = await startServer({
    dataDir, token: ownerToken, host: '127.0.0.1', port: 0, synthetic: true,
    voiceDeps: { tts },
    bots: [
      { id: 'chief', primary: true, name: '胖蹲', role: '总调度', backend: 'synthetic' },
      { id: 'voicey', tools:['create_file'], name: '小语', role: '法务助理', backend: 'synthetic', keyEnv: 'SYNTH_TTS_KEY', voice: { provider: 'doubao-realtime', voiceId: 'zh_female', keyEnv: 'SYNTH_TTS_KEY' } },
      { id: 'voicey2', name: '哑嗓', role: '法务助理', backend: 'synthetic', voice: { provider: 'doubao-realtime' } },
      { id: 'plain', name: '静默', role: '旁听', backend: 'synthetic' },
    ],
  });
  t.after(async () => {
    process.env.DOUBAO_VOICE_APP_ID = savedEnv.appId;
    process.env.DOUBAO_VOICE_ACCESS_KEY = savedEnv.accessKey;
    if (savedEnv.endpoint === undefined) delete process.env.DOUBAO_VOICE_ENDPOINT; else process.env.DOUBAO_VOICE_ENDPOINT = savedEnv.endpoint;
    if (savedEnv.ttsKey === undefined) delete process.env.SYNTH_TTS_KEY; else process.env.SYNTH_TTS_KEY = savedEnv.ttsKey;
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const request = async (path, { body, token = ownerToken, method = body === undefined ? 'GET' : 'POST' } = {}) => {
    const res = await fetch(new URL(path, server.url), {
      method, headers: { authorization: 'Bearer ' + token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { server, request, doubao, tts, dataDir };
}

const waitEvent = (c, pred, label, ms = 20000) => until(() => c.events.find(pred), label, ms);

test('未带口令 / 未配语音岗位 / 岗位不存在：握手后错误帧并关闭', async t => {
  const { server } = await fixture(t);
  const bad = voiceClient(t, voiceUrlOf(server, { room: 'dm:voicey', bot: 'voicey', token: 'wrong-token-1234567890ab' }));
  await bad.opened;
  const err = await waitEvent(bad, e => e.event === 'error', '口令错误帧');
  assert.match(err.message, /控制口令/);
  const close = await bad.closed;
  assert.equal(close.code, 1008);

  const noVoice = voiceClient(t, voiceUrlOf(server, { room: 'dm:plain', bot: 'plain' }));
  await noVoice.opened;
  const err2 = await waitEvent(noVoice, e => e.event === 'error', '未配语音帧');
  assert.equal(err2.message, '该岗位未配置语音通道');
  await noVoice.closed;

  const ghost = voiceClient(t, voiceUrlOf(server, { room: 'dm:voicey', bot: 'ghost' }));
  await ghost.opened;
  const err3 = await waitEvent(ghost, e => e.event === 'error', '岗位不存在帧');
  assert.equal(err3.message, '岗位不存在');
  await ghost.closed;
});

test('完整通话：转写→工单→确认语→回执播报；打断不取消工单；挂断出纪要', async t => {
  const { server, request, doubao, tts } = await fixture(t);
  const c = voiceClient(t, voiceUrlOf(server, { room: 'dm:voicey', bot: 'voicey' }));
  await c.opened;

  // 通话开始前上行：明确报错
  c.ws.send(Buffer.alloc(640));
  const early = await waitEvent(c, e => e.event === 'error' && /通话尚未开始/.test(e.message), '早到音频报错');

  c.send({ event: 'start' });
  await waitEvent(c, e => e.event === 'started', 'started 事件');
  assert.ok(doubao.state.sessionPayload);
  assert.equal(doubao.state.sessionPayload.dialog.extra.model, '2.2.0.0');
  assert.equal(doubao.state.sessionPayload.dialog.bot_name, '小语');
  assert.ok(doubao.state.sessionPayload.asr);
  c.send({ event: 'start' }); // 重复 start
  const dup = await waitEvent(c, e => e.event === 'error' && /已在进行/.test(e.message), '重复 start 报错');

  // 上行音频 → 豆包收到 200 裸载荷
  const pcm = Buffer.alloc(640, 9);
  c.ws.send(pcm);
  await until(() => doubao.state.audio.length === 1 && doubao.state.audio[0].equals(pcm), '上行音频透传');

  // 中间转写（仅展示）
  doubao.push(EV.asrResponse, { results: [{ text: '帮我查一下明天的日程', is_interim: true }] });
  await waitEvent(c, e => e.event === 'transcript' && e.final === false, '中间转写');

  // 最终转写 → 真实工单 + ack + 确认语 TTS
  doubao.push(EV.asrResponse, { results: [{ text: '帮我查一下明天的日程', is_interim: false }] });
  const transcript = await waitEvent(c, e => e.event === 'transcript' && e.final === true, '最终转写');
  assert.equal(transcript.text, '帮我查一下明天的日程');
  const ack = await waitEvent(c, e => e.event === 'ack', 'ack 事件');
  assert.match(ack.ticketId, /^[0-9a-f-]{36}$/);
  await until(() => tts.calls.some(x => x.startsWith('已记下，工单号') && x.includes(ack.ticketId)), '确认语 TTS 被调');
  const confirmWav = await until(() => c.wavs.find(w => w.toString('latin1', 4, 8) === '0000'), '确认语音频帧');
  assert.equal(confirmWav.toString('latin1', 0, 4), 'RIFF');
  // 会话账：用户消息 + 工单
  const room = await request('/api/rooms/dm:voicey');
  assert.ok(room.json.messages.some(m => m.role === 'user' && m.text === '帮我查一下明天的日程'));

  // 451 首字打断 → interrupted，工单照常走完并播报回执
  doubao.push(EV.asrInfo, { question_id: 'q1' });
  await waitEvent(c, e => e.event === 'interrupted', 'interrupted 事件');
  const reply = await waitEvent(c, e => e.event === 'reply' && e.final === true, '回执播报事件', 30000);
  assert.ok(reply.text.length <= 300);
  await until(() => c.wavs.find(w => w.toString('latin1', 4, 8) === '0001'), '回执音频帧');
  const task = await request('/api/tasks/' + ack.ticketId);
  assert.equal(task.json.status, 'completed'); // 打断没有取消工单

  // 挂断：FinishSession/FinishConnection 发给豆包，stopped → 纪要 → 摘要音频 → 留痕 → 主机关闭
  c.send({ event: 'stop' });
  await waitEvent(c, e => e.event === 'stopped', 'stopped 事件');
  await until(() => doubao.state.finished.includes(EV.finishSession) && doubao.state.finished.includes(EV.finishConnection), '豆包收尾事件');
  const summary = await waitEvent(c, e => e.event === 'summary', '纪要事件', 30000);
  assert.ok(summary.text.length > 10);
  await until(() => tts.calls.length >= 3, '纪要 TTS 被调');
  await until(() => c.wavs.find(w => w.toString('latin1', 4, 8) === '0002'), '纪要音频帧');
  await waitEvent(c, e => e.event === 'summary_audio_done', '纪要音频收尾');
  const closedEv = await c.closed;
  assert.ok(closedEv.code === 1000 || closedEv.code === 1006);
  // 留痕：纪要已生成
  await until(async () => {
    const r = await request('/api/rooms/dm:voicey');
    return r.json.messages.some(m => m.role === 'user' && m.text.includes('语音通话') && m.text.includes('纪要已生成'));
  }, '通话留痕（纪要已生成）', 30000);
  // 转写整包进了纪要工单的 goal
  const summaryRoom = await request('/api/rooms/dm:voicey');
  const summaryMsg = summaryRoom.json.messages.find(m => m.role === 'assistant' && m.text.includes('合成验收'));
  assert.ok(summaryMsg);
});

test('TTS 不可用（keyEnv 未指向可用密钥）：确认语/纪要只剩文字，留痕如实', async t => {
  const { server, request, doubao } = await fixture(t);
  const c = voiceClient(t, voiceUrlOf(server, { room: 'dm:voicey2', bot: 'voicey2' }));
  await c.opened;
  c.send({ event: 'start' });
  await waitEvent(c, e => e.event === 'started', 'started 事件');
  doubao.push(EV.asrResponse, { results: [{ text: '你好', is_interim: false }] });
  const ack = await waitEvent(c, e => e.event === 'ack', 'ack 事件');
  assert.match(ack.ticketId, /^[0-9a-f-]{36}$/);
  await sleep(800);
  assert.equal(c.wavs.length, 0);
  c.send({ event: 'stop' });
  const summary = await waitEvent(c, e => e.event === 'summary', '纪要事件（只有文字）', 30000);
  assert.ok(summary.text.length > 10);
  await waitEvent(c, e => e.event === 'stopped', 'stopped 事件');
  assert.equal(c.wavs.length, 0);
  await until(async () => {
    const r = await request('/api/rooms/dm:voicey2');
    return r.json.messages.some(m => m.role === 'user' && m.text.includes('纪要已生成') && m.text.includes('语音播报未成'));
  }, '留痕如实记录播报未成', 30000);
});

test('豆包凭据缺失：start 时错误帧点名环境变量', async t => {
  const { server, doubao } = await fixture(t);
  const saved = process.env.DOUBAO_VOICE_ACCESS_KEY;
  delete process.env.DOUBAO_VOICE_ACCESS_KEY;
  try {
    // voicey2 未配 voice.keyEnv，豆包 accessKey 走 DOUBAO_VOICE_ACCESS_KEY——删掉即缺凭据
    const c = voiceClient(t, voiceUrlOf(server, { room: 'dm:voicey2', bot: 'voicey2' }));
    await c.opened;
    c.send({ event: 'start' });
    const err = await waitEvent(c, e => e.event === 'error', '凭据缺失错误帧');
    assert.match(err.message, /DOUBAO_VOICE_APP_ID/);
    assert.match(err.message, /DOUBAO_VOICE_ACCESS_KEY/);
    const close = await c.closed;
    assert.equal(close.code, 1000); // 通话从未开始，主机按正常关闭收尾
  } finally {
    process.env.DOUBAO_VOICE_ACCESS_KEY = saved;
  }
  assert.equal(doubao.state.sessionPayload, null); // 没碰过假豆包
});

test('短时凭证只能用一次，口述交办进入工作台，批准后实际写入，回执关联同一工单',async t=>{
  const {server,request,doubao}=await fixture(t);
  const body={room:'dm:voicey',bot:'voicey'};
  const access=await request('/api/voice/access',{body});
  assert.equal(access.status,201);
  const url=server.url.replace(/^http/,'ws')+'/api/voice?'+new URLSearchParams({...body,nonce:access.json.nonce});
  const c=voiceClient(t,url);
  await c.opened;
  c.send({event:'start'});
  await waitEvent(c,e=>e.event==='started','接通');
  const replay=voiceClient(t,url);
  await waitEvent(replay,e=>e.event==='error'&&e.message.includes('失效'),'拒绝重用');
  doubao.push(EV.asrResponse,{results:[{text:'请交办，写日报',is_interim:false}]});
  const {ticketId,kind}=await waitEvent(c,e=>e.event==='ack','接单');
  assert.equal(kind,'work');
  await waitEvent(c,e=>e.event==='approval'&&e.ticketId===ticketId,'提示审批');
  const path='/api/work/'+ticketId;
  const task=(await request(path)).json;
  assert.equal(task.goal,'写日报');
  const {argHash,approvalId,call}=task.approval;
  assert.equal(call.name,'create_file');
  const approved=await request(path+'/approval',{body:{argHash,approvalId,allow:true}});
  assert.ok(approved.status<300,JSON.stringify(approved));
  const reply=await waitEvent(c,e=>e.event==='reply'&&e.ticketId===ticketId,'同一工单回执');
  assert.match(reply.text,/已写入/);
  const done=(await request(path)).json;
  assert.equal(done.state,'completed');
  assert.equal((await request(path+'/artifacts/'+call.args.path)).status,200);
  c.send({event:'stop'});
  await waitEvent(c,e=>e.event==='summary','纪要');
  await c.closed;
});

test('分段口述只发核准正文，拒绝过时草稿、二次提交和自动提审，断线重拨同一单',async t=>{
  const {server,request,doubao,dataDir}=await fixture(t);
  const dial=async bot=>{
    const c=voiceClient(t,voiceUrlOf(server,{room:'dm:'+bot,bot}));
    await c.opened;c.send({event:'start'});
    await waitEvent(c,e=>e.event==='started','接通');
    return c;
  };
  const c=await dial('voicey');
  const say=text=>doubao.push(EV.asrResponse,{results:[{text,is_interim:false}]});
  c.send({event:'dictate'});
  const {draftId}=await waitEvent(c,e=>e.event==='draft','编辑草稿');
  say('新件文件');
  say('内容是黎明签到');
  await waitEvent(c,e=>e.event==='draft'&&e.revision===2,'第二段');
  const text='新建文件，内容是李明签到';
  const order={event:'submit',draftId,text,revision:2,confirmed:true,requireArtifact:true};
  c.send({...order,revision:1});
  c.send({...order,confirmed:false});
  await waitEvent(c,e=>e.event==='notice'&&e.message.includes('最新'),'拒绝旧转写');
  await waitEvent(c,e=>e.event==='notice'&&e.message.includes('8000'),'拒绝未确认');
  assert.equal(server.crew.recent().length,0);
  assert.equal(server.core.getRoom('dm:voicey').messages.length,0);
  doubao.push(EV.asrResponse,{results:[{text:'还有',is_interim:true}]});
  await waitEvent(c,e=>e.event==='transcript'&&!e.final,'半句话');
  c.send(order);
  await waitEvent(c,e=>e.event==='notice'&&e.message.includes('正在识别'),'拒绝抢在下一句前提交');
  doubao.push(EV.asrEnded,{});
  await until(()=>doubao.state.interrupts>=3,'识别完毕');
  c.send(order);c.send(order);
  const {ticketId}=await waitEvent(c,e=>e.event==='ack'&&e.draftId===draftId,'已接收唯一一单');
  await waitEvent(c,e=>e.event==='approval','初次审批');
  assert.equal(c.events.filter(e=>e.event==='ack').length,1);
  assert.equal(server.crew.get(ticketId).goal,text);
  assert.equal(server.crew.get(ticketId).requireArtifact,true);
  c.ws.close();await c.closed;
  await until(()=>doubao.state.finished.includes(EV.finishSession),'第一路断开');
  const other=await dial('voicey2');
  other.send({event:'stop'});await other.closed;
  assert.equal(other.events.some(e=>e.ticketId===ticketId),false);
  const again=await dial('voicey');
  await waitEvent(again,e=>e.event==='ack'&&e.resumed&&e.ticketId===ticketId,'接续原工单');
  await waitEvent(again,e=>e.event==='approval','恢复待审操作');
  const {approvalId,argHash}=server.crew.get(ticketId).approval;
  const db=new DatabaseSync(join(dataDir,'pangdun.sqlite'));
  try{db.prepare('UPDATE approvals SET expires_at=? WHERE approval_id=?').run(new Date(0).toISOString(),approvalId);}
  finally{db.close();}
  await waitEvent(again,e=>e.event==='approval'&&e.text.includes('失效'),'原审批过期');
  const path='/api/work/'+ticketId+'/approval';
  const stale={approvalId,argHash,allow:true};
  assert.equal((await request(path,{body:stale})).status,409);
  assert.equal(server.crew.events(ticketId).filter(e=>e.event==='tool.call').length,0);
  const fresh=(await request(path+'/renew',{body:{approvalId,confirmed:true}})).json.approval;
  assert.notEqual(fresh.approvalId,approvalId);
  assert.equal((await request(path,{body:stale})).status,409);
  await request(path,{body:{...stale,approvalId:fresh.approvalId}});
  await waitEvent(again,e=>e.event==='reply'&&e.ticketId===ticketId&&e.final,'回到同单');
  assert.equal(server.crew.recent().length,1);
  assert.equal(server.crew.events(ticketId).filter(e=>e.event==='tool.call').length,1);
  assert.ok(!JSON.stringify(server.core.getRoom('dm:voicey').messages).includes('黎明'));
  again.send({event:'stop'});await again.closed;
});

test('仅说交办方式时允许停顿，撤回未提交的原文不进入纪要',async t=>{
  const {server,doubao}=await fixture(t);
  const c=voiceClient(t,voiceUrlOf(server,{room:'dm:voicey',bot:'voicey'}));
  await c.opened;c.send({event:'start'});
  await waitEvent(c,e=>e.event==='started','接通');
  doubao.push(EV.asrResponse,{results:[{text:'安排文件任务。',is_interim:false}]});
  const {draftId}=await waitEvent(c,e=>e.event==='draft'&&e.requireArtifact,'文件任务草稿');
  doubao.push(EV.asrResponse,{results:[{text:'尚未核对的内容',is_interim:false}]});
  await waitEvent(c,e=>e.event==='draft'&&e.revision===1,'转写');
  c.send({event:'discard',draftId,revision:1});
  await waitEvent(c,e=>e.event==='draft_closed','已放弃');
  c.send({event:'stop'});await c.closed;
  assert.equal(server.crew.recent().length,0);
  assert.ok(!JSON.stringify(server.core.getRoom('dm:voicey').messages).includes('尚未核对'));
});

test('Tobs VAD 对静音不打断，有声时保留句首',async()=>{
  const {createVad}=await import('../public/vad.js');
  const vad=createVad({stream:true,startVoicedMs:160,minActiveDbfs:-38});
  assert.deepEqual(vad.push(new Int16Array(8000)),[]);
  const samples=Int16Array.from({length:4800},(_,i)=>Math.round(16000*Math.sin(i*2*Math.PI*220/16000)));
  const events=vad.push(samples);
  assert.equal(events.filter(e=>e.type==='speech-start').length,1);
  assert.ok(events.find(e=>e.type==='audio').pcm.length>=2560);
});
