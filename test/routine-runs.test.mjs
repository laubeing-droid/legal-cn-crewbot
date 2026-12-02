import test from 'node:test';
import assert from 'node:assert/strict';
import {openRoutines} from '../src/crew/routines.mjs';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as nap} from 'node:timers/promises';
// 延迟引入：波内 server.mjs/watchdog.mjs 由其他工人并行施工，引擎级测试不应被其中间态卡死。
const startServer=(...args)=>import('../src/server.mjs').then(m=>m.startServer(...args));

const EVENT_KEYS=['outcome','routineId','runId','ticketId'].sort();
function assertContract(event){
 assert.ok(['routine.fired','routine.blocked'].includes(event.topic),'事件 topic 须按契约');
 assert.deepEqual(Object.keys(event.payload).sort(),EVENT_KEYS);
}

test('tick 四分支各落正确 outcome 行；同 due 重复触发不二次派单；受阻暂停不重跑',async t=>{
 const d=await mkdtemp(join(tmpdir(),'crewbot-runs-'));let engine;let now=1000;
 const jobs=new Map();const events=[];
 const bot={id:'arbitrary',backend:'api',model:'mock'};
 let failSubmit=false;
 const crew={submit(s){
   if(failSubmit)throw Error('投递失败夹具');
   if(!jobs.has(s.requestId))jobs.set(s.requestId,{...s,id:s.requestId,state:'queued'});
   return jobs.get(s.requestId);
  },get:id=>jobs.get(id)};
 const open=()=>openRoutines({dbPath:join(d,'r.sqlite'),crew,botFor:id=>id===bot.id?bot:null,clock:()=>now,pollMs:60000,
  emit:(topic,payload)=>events.push({topic,payload})});
 t.after(async()=>{engine?.close();await rm(d,{recursive:true,force:true});});
 engine=open();
 const r=engine.create({requestId:'r1',botId:bot.id,title:'定期盘点',goal:'读取夹具',intervalMinutes:15});
 assert.equal(r.enabled,false);assert.deepEqual(r.runs,[]);
 // 暂停期间不判定、不落行。
 now+=900000;engine.tick();assert.equal(jobs.size,0);assert.equal(engine.runs(r.id).length,0);
 assert.throws(()=>engine.setEnabled(r.id,{enabled:true}),/明确确认/u);
 const s=engine.setEnabled(r.id,{enabled:true,confirmed:true});
 // fired：正常投递落 fired 行并发 routine.fired。
 now=Date.parse(s.nextAt);engine.tick();
 assert.equal(jobs.size,1);
 const job1=[...jobs.values()][0];
 let rows=engine.runs(r.id);
 assert.equal(rows.length,1);
 assert.equal(rows[0].outcome,'fired');
 assert.equal(rows[0].request_id,'routine:'+r.id+':1801000');
 assert.equal(rows[0].ticket_id,job1.id);
 assert.equal(rows[0].due,1801000);
 assert.equal(events.length,1);assertContract(events[0]);
 assert.equal(events[0].payload.outcome,'fired');
 assert.equal(events[0].payload.ticketId,job1.id);
 assert.equal(events[0].payload.routineId,r.id);
 assert.ok(rows.some(x=>x.id===events[0].payload.runId));
 // 同一时刻第二次 tick：due 已推进，不再判定。
 engine.tick();assert.equal(jobs.size,1);assert.equal(engine.runs(r.id).length,1);
 // 强制回到同一 due 再触发：requestId 唯一，仍只派一次（同号取回原工单）。
 job1.state='completed';
 const second=new (await import('node:sqlite')).DatabaseSync(join(d,'r.sqlite'),{timeout:5000});
 second.prepare('UPDATE crew_routines SET due=1801000 WHERE id=?').run(r.id);second.close();
 engine.tick();
 assert.equal(jobs.size,1,'同 due 重复触发不得二次派单');
 rows=engine.runs(r.id);
 const fired=rows.filter(x=>x.outcome==='fired');
 assert.equal(fired.length,2);
 assert.equal(new Set(fired.map(x=>x.ticket_id)).size,1,'两次判定指向同一工单');
 assert.equal(events.length,2);assertContract(events[1]);
 // skipped_busy：前一次仍在处理，跳过本周期，落行不发事件。
 job1.state='queued';now+=900000;engine.tick();
 assert.equal(jobs.size,1);
 rows=engine.runs(r.id);
 assert.equal(rows.filter(x=>x.outcome==='skipped_busy').length,1);
 assert.equal(rows.find(x=>x.outcome==='skipped_busy').ticket_id,job1.id);
 assert.equal(events.length,2,'skipped_busy 不发通知事件');
 // skipped_stale：停机错过多期，不补发，落行并发 routine.blocked。
 engine.close();engine=open();
 job1.state='completed';now+=2700000;engine.tick();
 assert.equal(jobs.size,1);
 rows=engine.runs(r.id);
 assert.equal(rows.filter(x=>x.outcome==='skipped_stale').length,1);
 assert.equal(events.length,3);assertContract(events[2]);
 assert.equal(events[2].topic,'routine.blocked');
 assert.equal(events[2].payload.outcome,'skipped_stale');
 assert.equal(events[2].payload.ticketId,null);
 // 再次正常触发第二期任务。
 now=Date.parse(engine.recent()[0].nextAt);engine.tick();
 assert.equal(jobs.size,2);
 const job2=[...jobs.values()].find(x=>x!==job1);
 // paused_blocked：前次受阻，暂停待查，落行并发 routine.blocked。
 job2.state='interrupted';now+=900000;engine.tick();
 rows=engine.runs(r.id);
 assert.equal(rows.filter(x=>x.outcome==='paused_blocked').length,1);
 assert.equal(events.length,5);assertContract(events[4]);
 assert.equal(events[4].topic,'routine.blocked');
 assert.equal(events[4].payload.outcome,'paused_blocked');
 assert.equal(events[4].payload.ticketId,job2.id);
 assert.equal(engine.recent()[0].enabled,false);
 // 受阻暂停后不重跑：时钟大幅前进也不落行、不派单。
 now+=999999999;engine.tick();
 assert.equal(jobs.size,2);
 assert.equal(engine.runs(r.id).length,6);
 assert.throws(()=>engine.setEnabled(r.id,{enabled:true,confirmed:true}),/受阻/u);
 assert.equal(jobs.size,2,'前次受阻暂停不得自动重跑');
 // deliver_failed：投递未取得回执，落行、暂停并发 routine.blocked。
 const r2=engine.create({requestId:'r2',botId:bot.id,title:'投递失败例程',goal:'读取夹具',intervalMinutes:15});
 const s2=engine.setEnabled(r2.id,{enabled:true,confirmed:true});
 now=Date.parse(s2.nextAt);failSubmit=true;engine.tick();
 assert.equal(jobs.size,2);
 assert.equal(engine.runs(r2.id).filter(x=>x.outcome==='deliver_failed').length,1);
 assert.equal(engine.recent().find(x=>x.id===r2.id).enabled,false);
 assert.equal(events.length,6);assertContract(events[5]);
 assert.equal(events[5].topic,'routine.blocked');
 assert.equal(events[5].payload.outcome,'deliver_failed');
 assert.equal(events[5].payload.ticketId,null);
});

test('旧判定账（created_at 形状）升级为 outcome 账并保留旧行',async t=>{
 const d=await mkdtemp(join(tmpdir(),'crewbot-runsmig-'));
 const path=join(d,'m.sqlite');
 const legacy=new (await import('node:sqlite')).DatabaseSync(path,{timeout:5000});
 legacy.exec(`CREATE TABLE crew_routines(id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, bot TEXT NOT NULL, profile TEXT NOT NULL,
   title TEXT NOT NULL, goal TEXT NOT NULL, period INTEGER NOT NULL, due INTEGER NOT NULL, enabled INTEGER NOT NULL, last_task TEXT, receipt TEXT);
  CREATE TABLE crew_routine_runs(id TEXT PRIMARY KEY, routine_id TEXT NOT NULL REFERENCES crew_routines(id),
   ticket_id TEXT, due INTEGER NOT NULL, created_at TEXT NOT NULL);`);
 legacy.prepare('INSERT INTO crew_routines VALUES(?,?,?,?,?,?,?,?,1,?,?)').run('rold','req-old','arbitrary','p','旧例程','读取夹具',900000,0,'','旧回执');
 legacy.prepare('INSERT INTO crew_routine_runs VALUES(?,?,?,?,?)').run('run-old','rold','tk-old',1234,'2026-01-01T00:00:00.000Z');
 legacy.close();
 const engine=openRoutines({dbPath:path,crew:{submit:()=>{throw Error('不应投递');},get:()=>null},botFor:()=>null,clock:()=>0,pollMs:60000});
 try{
  const rows=engine.runs('rold');
  assert.equal(rows.length,1);
  assert.equal(rows[0].outcome,'fired');
  assert.equal(rows[0].fired_at,'2026-01-01T00:00:00.000Z');
  assert.equal(rows[0].ticket_id,'tk-old');
  assert.equal(rows[0].request_id,null);
  assert.equal(engine.recent()[0].runs[0].outcome,'fired');
 }finally{engine.close();await rm(d,{recursive:true,force:true});}
});

const token='crewbot-synthetic-long-token';
const bots=[
 {id:'a7',name:'例程员',backend:'api'},
 {id:'x9',name:'协作者',backend:'api'},
];
async function setup(t,options={}){
 const data=await mkdtemp(join(tmpdir(),'crewbot-routapi-'));
 let s;
 await (s=await startServer({dataDir:data,token,bots,...options}));
 t.after(async()=>{await s.close();await rm(data,{force:true,recursive:true});});
 async function req(path,body){
  const r=await fetch(s.url+path,{headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},
  ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  return [r.status,await r.json()];
 }
 return {data,req,close:async()=>{await s.close();}};
}

test('例程页面 API 全通：列表、新建、启停、最近判定（runs）',async t=>{
 const f=await setup(t,{crewModel:async({bot})=>({text:'合成回执 '+bot.id})});
 // 新建：默认暂停，runs 为空。
 const [n1,r]=await f.req('/api/routines',{requestId:randomUUID(),botId:'a7',title:'每刻盘点',goal:'读取夹具并汇报',intervalMinutes:15});
 assert.equal(n1,201);
 assert.equal(r.enabled,false);assert.equal(r.receipt,'新建时为暂停');assert.deepEqual(r.runs,[]);
 // 无效输入被拒。
 assert.equal((await f.req('/api/routines',{requestId:randomUUID(),botId:'a7',title:'',goal:'x',intervalMinutes:15}))[0],400);
 assert.equal((await f.req('/api/routines',{requestId:randomUUID(),botId:'nobody',title:'t',goal:'g',intervalMinutes:15}))[0],400);
 // 列表。
 const list=(await f.req('/api/routines'))[1].routines;
 assert.equal(list.length,1);assert.equal(list[0].id,r.id);
 // 启停：开启须显式确认；未知例程 404。
 assert.equal((await f.req('/api/routines/'+r.id+'/enabled',{enabled:true}))[0],400);
 assert.equal((await f.req('/api/routines/does-not-exist/enabled',{enabled:true,confirmed:true}))[0],404);
 assert.equal((await f.req('/api/routines/'+r.id+'/enabled',{enabled:true,confirmed:true}))[0],200);
 assert.equal((await f.req('/api/routines'))[1].routines[0].enabled,true);
 // 种一次历史判定（模拟过去某次 tick 已落档），页面 API 应原样带回。
 const seed=new (await import('node:sqlite')).DatabaseSync(join(f.data,'pangdun.sqlite'),{timeout:5000});
 seed.prepare('INSERT INTO crew_routine_runs(id,routine_id,request_id,ticket_id,due,fired_at,outcome) VALUES(?,?,?,?,?,?,?)')
  .run(randomUUID(),r.id,'routine:'+r.id+':0',null,0,'2026-01-02T03:04:05.000Z','skipped_stale');
 seed.close();
 let view=(await f.req('/api/routines'))[1].routines[0];
 assert.equal(view.runs.length,1);
 assert.equal(view.runs[0].outcome,'skipped_stale');
 assert.equal(view.runs[0].firedAt,'2026-01-02T03:04:05.000Z');
 assert.equal(view.runs[0].ticketId,null);
 // 暂停。
 assert.equal((await f.req('/api/routines/'+r.id+'/enabled',{enabled:false,confirmed:true}))[0],200);
 view=(await f.req('/api/routines'))[1].routines[0];
 assert.equal(view.enabled,false);
 assert.match(view.receipt,/已暂停/u);
});

test('协作完成后承办岗位 Bot 主动追问一次：bot_followup 落链、回执标注、不二次追问',async t=>{
 const f=await setup(t,{crewModel:async({bot})=>({text:'fixture result '+bot.id})});
 const [,room]=await f.req('/api/groups',{name:'讨论群',members:['a7','x9']});
 const b={roomId:room.id,requestId:randomUUID(),steps:[{botId:'a7',instruction:'只做核对'},{botId:'x9',instruction:'接着审查'}]};
 const [n,start]=await f.req('/api/team',b);assert.equal(n,202);
 let final;
 for(let i=0;i<150&&!final;i++){await nap(40);final=(await f.req('/api/team/'+start.id))[1].final;}
 assert.ok(final);assert.equal(final.status,'completed');
 // 回执标「Bot 主动」，承办岗位是最后一步的岗位。
 assert.equal(final.botFollowup.label,'Bot 主动');
 assert.equal(final.botFollowup.botId,'x9');
 // 追问工单出现在同群任务列表，编号唯一且只此一张。
 let tasks=[];
 for(let i=0;i<150&&tasks.length<3;i++){tasks=(await f.req('/api/work?room='+encodeURIComponent(room.id)))[1].tasks;if(tasks.length<3)await nap(40);}
 assert.equal(tasks.length,3);
 const fu=tasks.find(x=>x.requestId==='teamfollow:'+start.id);
 assert.ok(fu);assert.equal(fu.botId,'x9');assert.equal(fu.roomId,room.id);
 assert.match(fu.goal,/讨论/u);
 await f.close();
 const {DatabaseSync}=await import('node:sqlite');
 const db=new DatabaseSync(join(f.data,'pangdun.sqlite'),{readOnly:true});
 try{
  const links=db.prepare("SELECT from_id,to_id FROM ticket_links WHERE relation='bot_followup'").all();
  assert.equal(links.length,1,'每源单最多一次自动追问');
  assert.equal(links[0].from_id,final.botFollowup.ticketId);
  assert.equal(links[0].to_id,final.steps.at(-1).id,'追问链接到承办岗位的源工单');
 }finally{db.close();}
});
