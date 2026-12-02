import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {join,isAbsolute} from 'node:path';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {sha256} from './workspace.mjs';
import {runWatchdog} from './watchdog.mjs';
import {TICKETS_DDL} from '../ledger.mjs';

const idOK=/^[a-zA-Z0-9_-]{1,64}$/;
const now=()=>new Date().toISOString();
const err=(status,message)=>{throw Object.assign(Error(message),{status});};
const DDL=TICKETS_DDL;

export function openRouter({dbPath,artifactRoot,sources={},worker=runWatchdog}){
 const roots=new Map(Object.entries(sources));
 for(const [key,path] of roots) if(!idOK.test(key)||typeof path!=='string'||!isAbsolute(path))throw Error('代码分析来源应由管理员配置绝对路径与独立索引别名');
 const db=new DatabaseSync(dbPath,{timeout:5000});
 db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
 db.exec(DDL);
 // A1 启动反转：分析步骤是纯读，运行中重新排队自动续跑。
 db.prepare("UPDATE tickets SET state='queued',error=NULL,block_reason=NULL,updated_at=? WHERE kind='analysis' AND state IN ('running','stopping')").run(now());
 let closed=false,timer,active=0;
 const busy=new Set();
 const step=id=>db.prepare("SELECT * FROM tickets WHERE id=? AND kind='analysis'").get(id);
 const headOf=thread=>db.prepare("SELECT * FROM tickets WHERE kind='analysis' AND thread=? ORDER BY rowid LIMIT 1").get(thread);
 const stepsOf=thread=>db.prepare("SELECT * FROM tickets WHERE kind='analysis' AND thread=? ORDER BY rowid").all(thread);
 const stepView=r=>({id:r.id,kind:r.items?JSON.parse(r.items).kind??'manual':'manual',state:r.state,checkpoint:r.checkpoint?JSON.parse(r.checkpoint):null,error:r.error,created_at:r.created_at});
 const ticketResult=r=>{
  if(!r)return null;
  const head=headOf(r.thread);
  return {id:head.id,thread:r.thread,worker:r.worker,source:r.source,title:r.title,state:head.state,
   final:r.final?JSON.parse(r.final):null,
   events:stepsOf(r.thread).map(stepView)};
 };
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}};
 function validate({requestId,action,path=''}) {
  if(typeof requestId!=='string'||!/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId)||!['inventory','file'].includes(action)||typeof path!=='string'||path.length>512)err(400,'分析输入无效');
  return {action,path};
 }
 function initial({source,title,action,path,requestId}){
  if(!roots.has(source)||typeof title!=='string'||!title.trim()||title.length>140)err(400,'需选择已批准的代码来源');
  const body=validate({requestId,action,path});
  const out=tx(()=>{
   // 四入口防重（router 入口）：同 request_id 直接返回原工单；改来源/标题/输入一律 409。
   const prior=db.prepare("SELECT * FROM tickets WHERE request_id=? AND kind='analysis'").get(requestId);
   if(prior){
    const t=headOf(prior.thread);
    if(prior.source!==source||t.title!==title||prior.items!==JSON.stringify({action,path}))err(409,'请求编号已经用于别处');
    return ticketResult(prior);
   }
   if(db.prepare("SELECT count(*) n FROM tickets WHERE kind='analysis' AND state IN ('queued','running')").get().n>=120)err(409,'工作队列已满');
   const id=randomUUID(),thread=randomUUID(),wid='worker-'+id,stamp=now();
   db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,goal,state,items,worker,source,scope_hash,title,thread,created_at,updated_at)
    VALUES(?,?, 'analysis',?,?,'queued',?,?,?,?,?,?,?,?)`)
    .run(id,requestId,wid,title,JSON.stringify({action,path}),wid,source,sha256(roots.get(source)),title,thread,stamp,stamp);
   return ticketResult(step(id));
  });
  schedule();return out;
 }
 function onThread(thread,{kind='follow_up',action,path,requestId}){
  if(!['follow_up','file_changed'].includes(kind))err(400,'不支持的事件');
  const b=validate({requestId,action,path});
  const out=tx(()=>{
   const t=headOf(thread);
   if(!t)err(404,'没有 Worker 订阅此 Thread');
   const prior=db.prepare("SELECT * FROM tickets WHERE request_id=? AND kind='analysis'").get(requestId);
   if(prior){if(prior.thread!==thread||prior.items!==JSON.stringify({action,path,kind}))err(409,'请求冲突');return ticketResult(prior);}
   if(t.final)err(409,'Ticket 已结案，新事项请另开续办 Ticket');
   if(db.prepare("SELECT count(*) n FROM tickets WHERE kind='analysis' AND state IN ('queued','running')").get().n>=120)err(409,'工作队列已满');
   const id=randomUUID(),stamp=now();
   const last=stepsOf(thread).at(-1);
   db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,goal,state,items,worker,source,scope_hash,title,thread,created_at,updated_at)
    VALUES(?,?,'analysis',?,?,'queued',?,?,?,?,?,?,?,?)`)
    .run(id,requestId,t.worker,t.title+'（'+b.action+'）',JSON.stringify({action,path,kind}),t.worker,t.source,t.scope_hash,t.title,thread,stamp,stamp);
   db.prepare(`INSERT INTO ticket_links(from_id,to_id,relation,created_at) VALUES(?,?,?,?)`)
    .run(id,last.id,kind==='file_changed'?'bot_followup':'followup',stamp);
   return ticketResult(t);
  });
  schedule();return out;
 }
 function schedule(){if(!closed&&!timer)timer=setImmediate(()=>{timer=null;pump();});}
 function pump(){
  for(const e of db.prepare("SELECT * FROM tickets WHERE kind='analysis' AND state='queued' ORDER BY rowid LIMIT 120").all()){
   if(active>=2)break;
   if(busy.has(e.thread))continue;
   const root=roots.get(e.source);
   if(!root||sha256(root)!==e.scope_hash){
    db.prepare("UPDATE tickets SET state='blocked',block_reason='source_changed',error='已批准的读取来源缺失或变更' WHERE id=?").run(e.id);continue;
   }
   db.prepare("UPDATE tickets SET state='running',updated_at=? WHERE id=?").run(now(),e.id);
   const preceding=db.prepare(`SELECT to_id AS id FROM ticket_links WHERE from_id=? AND relation IN ('followup','bot_followup')`).get(e.id)?.id??null;
   active++;busy.add(e.thread);
   void run(e,root,preceding).catch(()=>{if(!closed)db.prepare("UPDATE tickets SET state='failed',error='读取、监管或产物回验未完成，不自动重跑' WHERE id=? AND state='running'").run(e.id);})
    .finally(()=>{active--;busy.delete(e.thread);schedule();});
  }
 }
 async function run(e,root,preceding){
  const req=JSON.parse(e.items), data=await worker({root,...req});
  if(closed)return;
  const content=JSON.stringify({schema:'crewbot-analysis/v1',ticket:e.thread,thread:e.thread,worker:e.worker,previous:preceding,input:e.id,...data},null,2)+'\n';
  const dir=join(artifactRoot,e.id), filename=e.id+'.json';
  await mkdir(dir,{recursive:true,mode:0o700});
  const path=join(dir,filename);
  await writeFile(path,content,{flag:'wx',mode:0o600});
  const digest=sha256(content);
  if(sha256(await readFile(path))!==digest)throw Error('write round trip failed');
  if(closed)return;
  const checkpoint={action:req.action,path:req.path,artifact:e.id+'/'+filename,sha256:digest,previous:preceding,
    seen:data.files?.length??data.clues?.length??0,coverage:data.complete===false?'sampled':'bounded',
    typing:data.typing??null,media:data.media??null,
    unknown:'未运行样本；动态调用与越过抽取边界的代码未核。'};
  db.prepare("UPDATE tickets SET state='completed',checkpoint=?,artifact=?,error=NULL,updated_at=? WHERE id=?").run(JSON.stringify(checkpoint),e.id+'/'+filename,now(),e.id);
 }
 // A1/router.finalize 扩展：blocked 也挡成功回执；partial 仅在用户显式
 // 「按现状结案」（acceptPartial）时产出，绝不自动产出。
 function finalize(id,expectedEvents=null,{acceptPartial=false}={}){
  return tx(()=>{
   const head=step(id);
   if(!head)err(404,'Ticket 不存在');
   const steps=stepsOf(head.thread);
   if(!steps.length)err(409,'仍有步骤未结束');
   const anchor=steps[0];
   if(anchor.final)return JSON.parse(anchor.final);
   if(steps.some(s=>['queued','running'].includes(s.state)))err(409,'仍有步骤未结束');
   const unfinished=steps.filter(s=>!['completed'].includes(s.state));
   if(unfinished.length&&!acceptPartial)err(409,'存在未完成或受阻的步骤，不能出成功回执；如需按现状结案，请显式确认');
   const signature=JSON.stringify(steps.map(stepView).map(x=>[x.id,x.state,x.checkpoint?.sha256??null]));
   if(expectedEvents&&signature!==expectedEvents)err(409,'验收期间 Ticket 有变化，请重新核对');
   const status=steps.every(s=>s.state==='completed')?'completed':steps.some(s=>s.state==='completed')?'partial':'blocked';
   const final={messageId:randomUUID(),ticketId:anchor.id,threadId:head.thread,sender:'router',time:now(),status,
    evidence:steps.map(s=>({eventId:s.id,state:s.state,checkpoint:s.checkpoint?JSON.parse(s.checkpoint):null,error:s.error}))};
   db.prepare('UPDATE tickets SET final=?,updated_at=? WHERE id=?').run(JSON.stringify(final),now(),anchor.id);
   return final;
  });
 }
 async function checkedFinalize(id,{acceptPartial=false}={}){
  const head=step(id);
  if(!head)err(404,'Ticket 不存在');
  const steps=stepsOf(head.thread);
  if(steps[0].final)return JSON.parse(steps[0].final);
  const views=steps.map(stepView);
  for(const event of views){
   if(event.state!=='completed')continue;
   await artifact(head.id,event.id);
  }
  const signature=JSON.stringify(views.map(x=>[x.id,x.state,x.checkpoint?.sha256??null]));
  return finalize(steps[0].id,signature,{acceptPartial});
 }
 async function artifact(ticketId,eventId){
  const e=step(eventId);
  if(!e||e.state!=='completed'||!e.artifact)err(404,'未找到已核产物');
  // ticketId 可以是链头工单 id，也可以是步骤自身 id；两者必须属于同一线程。
  const anchor=step(ticketId);
  if(!anchor||anchor.thread!==e.thread)err(404,'未找到已核产物');
  const cp=JSON.parse(e.checkpoint),raw=await readFile(join(artifactRoot,e.artifact));
  if(sha256(raw)!==cp.sha256)err(409,'产物校验失败');
  return JSON.parse(raw);
 }
 schedule();
 return {
   sources:()=>[...roots.keys()],initial,onThread,artifact,finalize,checkedFinalize,get:id=>{const s=step(id);return s?ticketResult(s):null;},
   recent:()=>db.prepare("SELECT * FROM tickets WHERE kind='analysis' AND rowid IN (SELECT MIN(rowid) FROM tickets WHERE kind='analysis' GROUP BY thread) ORDER BY rowid DESC LIMIT 50").all().map(ticketResult),
   close(){if(closed)return;closed=true;clearImmediate(timer);db.prepare("UPDATE tickets SET state='queued',error=NULL,block_reason=NULL,updated_at=? WHERE kind='analysis' AND state IN ('running','stopping')").run(now());db.close();},
 };
}
