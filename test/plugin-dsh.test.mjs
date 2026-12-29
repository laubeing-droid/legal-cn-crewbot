import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { apply as crewbotApply, name as crewbotName, inject as crewbotInject } from '../src/dsh-component.mjs';

// DSH 组件契约（对位 plugins/dsh-engine/workspace 插件的 Cordis 形态）：
// apply(ctx, config) 挂进宿主；ctx 注入 tools/connection；工具 EXACT-NAME 出线；
// HTTP 面挂 /api/crewbot/*；工单走完整管线（synthetic 岗位=合成验收口径）。

const until = async (predicate, label = '未达到预期状态', ms = 10000) => {
  const expiry = Date.now() + ms;
  do {
    const hit = await predicate();
    if (hit) return hit;
    await sleep(20);
  } while (Date.now() < expiry);
  assert.fail('未观察到：' + label);
};

function mockCtx() {
  const ctx = {
    tools: { registered: [], register(t) { this.registered.push(t); } },
    connection: { fetch: { routes: [], register(r) { this.routes.push(r); } } },
    effect(fn) { fn(); },
    keychain: null,
  };
  return ctx;
}

const syntheticBots = [
  { id: 'chief', name: '胖蹲', backend: 'synthetic', primary: true, tools: ['create_file', 'run_command'] },
];

async function bootComponent(t, { bots = syntheticBots, config = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'crewbot-dsh-'));
  const ctx = mockCtx();
  const crewbot = await crewbotApply(ctx, { synthetic:true, ...config, dataDir: dir, bots });
  t.after(async () => { await crewbot.close(); await rm(dir, { recursive: true, force: true }); });
  return { ctx, crewbot, dir };
}

test('组件契约：name/inject 稳定，工具与路由挂进宿主 ctx', async t => {
  const { ctx } = await bootComponent(t);
  assert.equal(crewbotName, 'crewbot', '稳定插件名');
  assert.deepEqual([...crewbotInject].sort(), ['connection', 'tools'], '注入面声明');
  const names = ctx.tools.registered.map(x => x.name);
  assert.ok(names.includes('crewbot_assign'), '交办工具出线');
  assert.ok(names.includes('crewbot_ticket_status'), '查状态工具出线');
  const routeSources = ctx.connection.fetch.routes.map(r => String(r.path.source ?? r.path));
  assert.ok(routeSources.some(p => p.includes('/api/crewbot/state')), 'HTTP 面挂 /api/crewbot/state');
  assert.ok(routeSources.some(p => p.includes('/api/crewbot/tickets')), 'HTTP 面挂 /api/crewbot/tickets');
});

test('语音交办入口：crewbot_assign 提交 → synthetic 岗位跑完整管线至完成', async t => {
  const { crewbot } = await bootComponent(t);
  const result = crewbot.crew.submit({ botId: 'chief', goal: '把交付材料整理成工单', requestId: 'dsh-voice-1' });
  const done = await until(() => { const r = crewbot.crew.get(result.id); return r?.state === 'completed' && r; }, '工单完成');
  assert.equal(done.verification?.state, 'response_only', '纯文本交付：只验证答复本身');
});

test('crewbot_assign 工具：交办/查状态出线可用，缺目标明确报错', async t => {
  const { crewbot, ctx } = await bootComponent(t);
  const assign = ctx.tools.registered.find(x => x.name === 'crewbot_assign');
  const status = ctx.tools.registered.find(x => x.name === 'crewbot_ticket_status');
  assert.ok(assign && status, '两个工具都出线');
  const out = await assign.execute({ goal: '整理会议纪要', bot_id: 'chief' });
  assert.ok(out.ticketId, '交办返回工单号');
  await until(() => { const r = crewbot.crew.get(out.ticketId); return r?.state === 'completed' && r; }, '交办工单完成');
  await assert.rejects(() => assign.execute({ goal: '' }), /必填|goal/, '空目标明确报错');
  await assert.rejects(() => status.execute({ ticketId: '不存在的票' }), /找不到工单/, '查无此票明确报错');
});

test('DSH 会话身份分隔，重试去重，名册保密，卸载关闭工作台', async t => {
  const {ctx,crewbot}=await bootComponent(t,{bots:[{...syntheticBots[0],keyEnv:'SENSITIVE_REFERENCE',baseUrl:'https://private.invalid'}]});
  const tool=name=>ctx.tools.registered.find(x=>x.name===name);
  const first={agent:{id:'first'}},other={agent:{id:'other'}};
  const args={goal:'为第一轮生成回执',requestId:'persist'};
  const submitted=await tool('crewbot_assign').execute(args,first);
  assert.equal((await tool('crewbot_assign').execute(args,first)).ticketId,submitted.ticketId);
  await assert.rejects(tool('crewbot_ticket_status').execute(submitted,other), /找不到工单/);
  const status=await tool('crewbot_ticket_status').execute(submitted,first);
  assert.equal(status.ticketId,submitted.ticketId);
  const state=await ctx.connection.fetch.routes.find(r=>r.path==='/api/crewbot/state').fetch();
  assert.doesNotMatch(await state.text(),/SENSITIVE_REFERENCE|private\.invalid/);
  const ticket=ctx.connection.fetch.routes.find(r=>r.path==='/api/crewbot/ticket');
  assert.equal((await ticket.fetch(new Request('https://example.invalid/api/crewbot/ticket?id='+submitted.ticketId))).status,200);
  await crewbot.close();
  await assert.rejects(fetch(crewbot.url+'/healthz'));
});

test('DSH 交办工具与宿主接口均保留文件要求，文字回执不得结案', async t => {
  const {ctx,crewbot}=await bootComponent(t);
  const tool=name=>ctx.tools.registered.find(row=>row.name===name);
  const assign=tool('crewbot_assign');
  const status=tool('crewbot_ticket_status');
  const submit=ctx.connection.fetch.routes.find(r=>r.path==='/api/crewbot/tickets');
  const create=data=>submit.fetch(new Request('https://example.invalid/api/crewbot/tickets',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),
  }));
  const args={goal:'交付书面报告',requestId:'requires-file',requireArtifact:true};
  assert.equal(assign.parameters.requireArtifact.type,'boolean');
  const toolTicket=await assign.execute(args,{agent:{id:'owner-agent'}});
  const webTicket=await (await create(args)).json();
  assert.notEqual(toolTicket.ticketId,webTicket.ticketId);
  for(const ticket of [toolTicket,webTicket]){
    assert.equal(ticket.requireArtifact,true);
    await until(()=>crewbot.crew.get(ticket.ticketId).blockReason==='artifact_missing');
    const job=crewbot.crew.get(ticket.ticketId);
    assert.equal(job.step,2);
    assert.equal(job.result,null);
    assert.equal(job.state,'blocked');
  }
  const details=await status.execute(toolTicket,{agent:{id:'owner-agent'}});
  assert.equal(details.verification,'not_completed');
  assert.equal(details.requireArtifact,true);
  assert.equal(details.blockReason,'artifact_missing');
  assert.equal((await create({...args,requireArtifact:false})).status,409);
  assert.equal((await create({...args,requireArtifact:'true'})).status,400);
});

test('RC2 断线重发只读回原工单；换会话、改参数与上游拒绝均不能免审', async t=>{
  const dir=await mkdtemp(join(tmpdir(),'crewbot-replay-'));
  const ctx=mockCtx();
  let policy;
  ctx.on=(event,handler)=>{if(event==='tools/pre-execute')policy=handler;};
  const app=await crewbotApply(ctx,{synthetic:true,dataDir:dir,bots:syntheticBots});
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const [assign,status]=ctx.tools.registered;
  const args={goal:'只交办一次',requestId:'recover',botId:'chief'};
  const invocation=(id,overrides={})=>({agent:{id},arguments:{...args,...overrides},name:assign.name,callId:'next',token:Symbol()});
  const allow=async()=>({kind:'allow'});
  const first=invocation('session');
  assert.equal((await policy(first,allow)).kind,'ask');
  const original=await assign.execute(args,first);
  const replay=invocation('session');
  assert.equal((await policy(replay,allow)).kind,'allow');
  assert.equal((await assign.execute(args,replay)).ticketId,original.ticketId);
  assert.equal((await status.execute({requestId:'recover'},replay)).ticketId,original.ticketId);
  assert.equal((await policy(replay,async()=>({kind:'deny'}))).kind,'deny');
  assert.equal((await policy(replay,async()=>({kind:'ask'}))).kind,'ask');
  for(const overrides of [{goal:'不同'},{botId:'other'},{requireArtifact:true}]){
    const changed=invocation('session',overrides);
    assert.equal((await policy(changed,allow)).kind,'deny');
    await assert.rejects(assign.execute(changed.arguments,changed),/不同任务/);
  }
  const other=invocation('other');
  assert.equal((await policy(other,allow)).kind,'ask');
  await assert.rejects(status.execute({requestId:'recover'},other),/找不到工单/);
  await assert.rejects(status.execute({...original,requestId:'recover'},replay),/一个/);
  // An execution that was authorized solely to read must never create work.
  await assert.rejects(assign.execute({...args,requestId:'another'},replay),/原工单不可用/);
  const owner=await assign.execute(args);
  await assert.rejects(status.execute(owner,invocation('owner')),/找不到工单/);
  assert.equal(app.crew.recent().length,2);
});
