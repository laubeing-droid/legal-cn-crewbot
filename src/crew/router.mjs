import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {join,isAbsolute} from 'node:path';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {sha256} from './workspace.mjs';
import {runWatchdog} from './watchdog.mjs';

const idOK=/^[a-zA-Z0-9_-]{1,64}$/;
const now=()=>new Date().toISOString();
const err=(status,message)=>{throw Object.assign(Error(message),{status});};
const DDL=`
CREATE TABLE IF NOT EXISTS ticket_finals(ticket TEXT PRIMARY KEY REFERENCES tickets(id), id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tickets(id TEXT PRIMARY KEY,thread TEXT UNIQUE NOT NULL,worker TEXT NOT NULL,source TEXT NOT NULL,scope_hash TEXT NOT NULL,title TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ticket_inputs(id TEXT PRIMARY KEY,request TEXT UNIQUE NOT NULL,ticket TEXT NOT NULL REFERENCES tickets(id),kind TEXT NOT NULL,input TEXT NOT NULL,
 state TEXT NOT NULL,checkpoint TEXT,artifact TEXT,error TEXT,created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS ticket_subscriptions ON tickets(thread);
CREATE INDEX IF NOT EXISTS input_queue ON ticket_inputs(state);
`;

export function openRouter({dbPath,artifactRoot,sources={},worker=runWatchdog}){
 const roots=new Map(Object.entries(sources));
 for(const [key,path] of roots) if(!idOK.test(key)||typeof path!=='string'||!isAbsolute(path))throw Error('代码分析来源应由管理员配置绝对路径与独立索引别名');
 const db=new DatabaseSync(dbPath,{timeout:5000});
 db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
 db.exec(DDL);
 db.prepare("UPDATE ticket_inputs SET state='interrupted',error='Worker 结果未知；不自动重跑' WHERE state='running'").run();
 let closed=false,timer,active=0;
 const busy=new Set();
 const ticket=id=>db.prepare('SELECT * FROM tickets WHERE id=?').get(id);
 const input=id=>db.prepare('SELECT * FROM ticket_inputs WHERE id=?').get(id);
 const ticketResult=r=>{
  if(!r)return null;
  const {scope_hash,...safe}=r;
  return {...safe,final:JSON.parse(db.prepare('SELECT payload FROM ticket_finals WHERE ticket=?').get(r.id)?.payload??'null'),events:db.prepare("SELECT id,kind,state,checkpoint,error,created_at FROM ticket_inputs WHERE ticket=? ORDER BY rowid LIMIT 200").all(r.id).map(e=>({...e,checkpoint:e.checkpoint?JSON.parse(e.checkpoint):null}))};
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
   const prior=db.prepare('SELECT * FROM ticket_inputs WHERE request=?').get(requestId);
   if(prior){
    const t=ticket(prior.ticket);
    if(prior.kind!=='manual'||t.source!==source||t.title!==title||prior.input!==JSON.stringify(body))err(409,'请求编号已经用于别处');
    return ticketResult(t);
   }
   if(db.prepare("SELECT count(*) n FROM ticket_inputs WHERE state IN ('queued','running')").get().n>=120)err(409,'工作队列已满');
   const id=randomUUID(),thread=randomUUID(),wid='worker-'+id,stamp=now();
   db.prepare('INSERT INTO tickets VALUES(?,?,?,?,?,?,?)').run(id,thread,wid,source,sha256(roots.get(source)),title,stamp);
   db.prepare(`INSERT INTO ticket_inputs(id, request,ticket,kind,input,state,created_at) VALUES(?,?,?,'manual',?,'queued',?)`)
    .run(randomUUID(),requestId,id,JSON.stringify(body),stamp);
   return ticketResult(ticket(id));
  });
  schedule();return out;
 }
 function onThread(thread,{kind='follow_up',action,path,requestId}){
  if(!['follow_up','file_changed'].includes(kind))err(400,'不支持的事件');
  const b=validate({requestId,action,path});
  const out=tx(()=>{
   const t=db.prepare('SELECT * FROM tickets WHERE thread=?').get(thread);
   if(!t)err(404,'没有 Worker 订阅此 Thread');
   const prev=db.prepare('SELECT * FROM ticket_inputs WHERE request=?').get(requestId);
   if(prev){if(prev.ticket!==t.id||prev.input!==JSON.stringify(b)||prev.kind!==kind)err(409,'请求冲突');return ticketResult(t);}
   if(db.prepare('SELECT 1 FROM ticket_finals WHERE ticket=?').get(t.id))err(409,'Ticket 已结案，新事项请另开续办 Ticket');
   if(db.prepare("SELECT count(*) n FROM ticket_inputs WHERE state IN ('queued','running')").get().n>=120)err(409,'工作队列已满');
   db.prepare(`INSERT INTO ticket_inputs(id, request,ticket,kind,input,state,created_at) VALUES(?,?,?,?,?,'queued',?)`)
    .run(randomUUID(),requestId,t.id,kind,JSON.stringify(b),now());
   return ticketResult(t);
  });
  schedule();return out;
 }
 function schedule(){if(!closed&&!timer)timer=setImmediate(()=>{timer=null;pump();});}
 function pump(){
  for(const e of db.prepare("SELECT * FROM ticket_inputs WHERE state='queued' ORDER BY rowid LIMIT 120").all()){
   if(active>=2)break;
   if(busy.has(e.ticket))continue;
   const t=ticket(e.ticket),root=roots.get(t.source);
   if(!root||sha256(root)!==t.scope_hash){
    db.prepare("UPDATE ticket_inputs SET state='blocked',error='已批准的读取来源缺失或变更' WHERE id=?").run(e.id);continue;
   }
   db.prepare("UPDATE ticket_inputs SET state='running' WHERE id=?").run(e.id);
   const preceding=db.prepare("SELECT id FROM ticket_inputs WHERE ticket=? AND state='completed' ORDER BY rowid DESC LIMIT 1").get(e.ticket)?.id??null;
   active++;busy.add(e.ticket);
   void run(e,t,root,preceding).catch(()=>{if(!closed)db.prepare("UPDATE ticket_inputs SET state='interrupted',error='读取、监管或产物回验未完成，不自动重跑' WHERE id=?").run(e.id);})
    .finally(()=>{active--;busy.delete(e.ticket);schedule();});
  }
 }
 async function run(e,t,root,preceding){
  const req=JSON.parse(e.input), data=await worker({root,...req});
  if(closed)return;
  const content=JSON.stringify({schema:'crewbot-analysis/v1',ticket:t.id,thread:t.thread,worker:t.worker,previous:preceding,input:e.id,...data},null,2)+'\n';
  const dir=join(artifactRoot,t.id), filename=e.id+'.json';
  await mkdir(dir,{recursive:true,mode:0o700});
  const path=join(dir,filename);
  await writeFile(path,content,{flag:'wx',mode:0o600});
  const digest=sha256(content);
  if(sha256(await readFile(path))!==digest)throw Error('write round trip failed');
  if(closed)return;
  const checkpoint={action:req.action,path:req.path,artifact:filename,sha256:digest,previous:preceding,
    seen:data.files?.length??data.clues?.length??0,coverage:data.complete===false?'sampled':'bounded',
    unknown:'未运行样本；动态调用与越过抽取边界的代码未核。'};
  db.prepare("UPDATE ticket_inputs SET state='completed',checkpoint=?,artifact=? WHERE id=?").run(JSON.stringify(checkpoint),filename,e.id);
 }
 function finalize(id,expectedEvents=null){
  return tx(()=>{
   const t=ticket(id);
   if(!t)err(404,'Ticket 不存在');
   const previous=db.prepare('SELECT payload FROM ticket_finals WHERE ticket=?').get(id);
   if(previous)return JSON.parse(previous.payload);
   const tasks=ticketResult(t).events;
   if(!tasks.length||db.prepare("SELECT 1 FROM ticket_inputs WHERE ticket=? AND state IN ('queued','running')").get(id))err(409,'仍有步骤未结束');
   if(expectedEvents&&JSON.stringify(tasks.map(x=>[x.id,x.state,x.checkpoint?.sha256??null]))!==expectedEvents)err(409,'验收期间 Ticket 有变化，请重新核对');
   const registry=db.prepare('SELECT count(*) n FROM ticket_inputs WHERE ticket=?').get(id).n;
   if(tasks.length!==registry)err(409,'阶段证据超过当前可验收范围');
   const final={messageId:randomUUID(),ticketId:id,threadId:t.thread,sender:'router',time:now(),
    status:tasks.every(e=>e.state==='completed')?'completed':tasks.some(e=>e.state==='completed')?'partial':'blocked',
    evidence:tasks.map(e=>({eventId:e.id,state:e.state,checkpoint:e.checkpoint,error:e.error}))};
   db.prepare('INSERT INTO ticket_finals VALUES(?,?,?)').run(id,final.messageId,JSON.stringify(final));
   return final;
  });
 }
 async function checkedFinalize(id){
  const result=ticketResult(ticket(id));
  if(!result)err(404,'Ticket 不存在');
  if(result.final)return result.final;
  const signature=JSON.stringify(result.events.map(x=>[x.id,x.state,x.checkpoint?.sha256??null]));
  for(const event of result.events){
   if(event.state!=='completed')continue;
   await artifact(id,event.id);
  }
  return finalize(id,signature);
 }
 async function artifact(ticketId,eventId){
  const e=input(eventId);
  if(!e||e.ticket!==ticketId||e.state!=='completed'||!e.artifact)err(404,'未找到已核产物');
  const cp=JSON.parse(e.checkpoint),raw=await readFile(join(artifactRoot,ticketId,e.artifact));
  if(sha256(raw)!==cp.sha256)err(409,'产物校验失败');
  return JSON.parse(raw);
 }
 schedule();
 return {
   sources:()=>[...roots.keys()],initial,onThread,artifact,finalize,checkedFinalize,get:id=>ticketResult(ticket(id)),
   recent:()=>db.prepare('SELECT * FROM tickets ORDER BY rowid DESC LIMIT 50').all().map(ticketResult),
   close(){if(closed)return;closed=true;clearImmediate(timer);db.prepare("UPDATE ticket_inputs SET state='interrupted',error='服务停止，等待人工核对' WHERE state='running'").run();db.close();},
 };
}
