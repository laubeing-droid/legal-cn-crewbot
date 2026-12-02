import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {sha256} from './workspace.mjs';
const fail=(status,text)=>{throw Object.assign(Error(text),{status});};
const working=new Set(['queued','running','awaiting_approval']);
const terminalUncertain=new Set(['interrupted','blocked','denied','failed','stopped']);
export function openRoutines({dbPath,crew,botFor,clock=Date.now,pollMs=5000}){
 const db=new DatabaseSync(dbPath,{timeout:5000});
 db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
 db.exec(`CREATE TABLE IF NOT EXISTS crew_routines (
  id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, bot TEXT NOT NULL, profile TEXT NOT NULL,
  title TEXT NOT NULL, goal TEXT NOT NULL, period INTEGER NOT NULL, due INTEGER NOT NULL, enabled INTEGER NOT NULL,
  last_task TEXT, receipt TEXT
 );
 CREATE TABLE IF NOT EXISTS crew_routine_runs (
  id TEXT PRIMARY KEY, routine_id TEXT NOT NULL REFERENCES crew_routines(id),
  ticket_id TEXT, due INTEGER NOT NULL, created_at TEXT NOT NULL
 );`);
 const find=id=>db.prepare('SELECT * FROM crew_routines WHERE id=?').get(id);
 const view=r=>r?{id:r.id,botId:r.bot,title:r.title,goal:r.goal,intervalMinutes:r.period/60000,nextAt:new Date(r.due).toISOString(),
  enabled:!!r.enabled,latestTaskId:r.last_task,receipt:r.receipt}:null;
 const profile=b=>sha256(JSON.stringify(b));
 function create({requestId,botId,title,goal,intervalMinutes}){
  const b=botFor(botId);
  if(!b||!['api','synthetic'].includes(b.backend)||typeof requestId!=='string'||!/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId)||
    typeof title!=='string'||!title.trim()||title.length>120||typeof goal!=='string'||!goal.trim()||goal.length>4000||
    !Number.isInteger(intervalMinutes)||intervalMinutes<15||intervalMinutes>10080)fail(400,'例程需要可用的 Bot、交付目标与 15–10080 分钟间隔');
  const period=intervalMinutes*60000,existing=db.prepare('SELECT * FROM crew_routines WHERE request=?').get(requestId);
  if(existing){
   if(existing.bot!==botId||existing.title!==title||existing.goal!==goal||existing.period!==period)fail(409,'请求编号已用于不同例程');
   return view(existing);
  }
  if(db.prepare('SELECT count(*) n FROM crew_routines').get().n>=100)fail(409,'例程数量已达上限');
  const id=randomUUID();
  db.prepare('INSERT INTO crew_routines VALUES(?,?,?,?,?,?,?,?,0,NULL,?)').run(id,requestId,botId,profile(b),title,goal,period,clock()+period,'新建时为暂停');
  return view(find(id));
 }
 function setEnabled(id,{enabled,confirmed}){
  const r=find(id);
  if(!r)fail(404,'找不到例程');
  if(typeof enabled!=='boolean'||(enabled&&confirmed!==true))fail(400,'开启例程须明确确认自动发任务与可能的模型费用');
  if(!!r.enabled===enabled)return view(r);
  const bot=botFor(r.bot);
  if(enabled&&(!bot||profile(bot)!==r.profile))fail(409,'岗位配置发生变化，需要另建或重新审核');
  const prev=r.last_task&&crew.get(r.last_task);
  if(enabled&&prev&&terminalUncertain.has(prev.state))fail(409,'先处理上次受阻任务，不自动重跑');
  db.prepare('UPDATE crew_routines SET enabled=?,due=?,receipt=? WHERE id=?').run(+enabled,clock()+r.period,enabled?'启用，下一周期检查':'已暂停，不影响已经开始的任务',id);
  return view(find(id));
 }
 function tick(){
  const now=clock();
  for(const r of db.prepare('SELECT * FROM crew_routines WHERE enabled=1 AND due<=? ORDER BY due LIMIT 25').all(now)){
   const bot=botFor(r.bot),last=r.last_task&&crew.get(r.last_task);
   const next=r.due+(Math.floor((now-r.due)/r.period)+1)*r.period;
   if(!bot||profile(bot)!==r.profile||(last&&terminalUncertain.has(last.state))){
    db.prepare("UPDATE crew_routines SET enabled=0,receipt='岗位变化或前次受阻，暂停待查' WHERE id=?").run(r.id);continue;
   }
   if(last&&working.has(last.state)){
    db.prepare("UPDATE crew_routines SET due=?,receipt='前一次仍在处理，跳过本周期' WHERE id=?").run(next,r.id);continue;
   }
   if(now-r.due>=r.period){
    db.prepare("UPDATE crew_routines SET due=?,receipt='停机错过多期，不补发旧任务' WHERE id=?").run(next,r.id);continue;
   }
   try{
    const job=crew.submit({botId:r.bot,goal:r.goal,requestId:'routine:'+r.id+':'+r.due});
    db.prepare("INSERT INTO crew_routine_runs(id,routine_id,ticket_id,due,created_at) VALUES(?,?,?,?,?)")
     .run(randomUUID(),r.id,job.id,r.due,new Date(now).toISOString());
    db.prepare("UPDATE crew_routines SET due=?,last_task=?,receipt='投递成功，查看任务回执' WHERE id=?").run(next,job.id,r.id);
   }catch{
    db.prepare("UPDATE crew_routines SET enabled=0,receipt='未取得投递回执，已暂停' WHERE id=?").run(r.id);
   }
  }
 }
 const timer=setInterval(tick,pollMs).unref();
 return {create,setEnabled,tick,recent:()=>db.prepare('SELECT * FROM crew_routines ORDER BY rowid DESC LIMIT 100').all().map(view),
  runs:routineId=>db.prepare('SELECT * FROM crew_routine_runs WHERE routine_id=? ORDER BY rowid DESC LIMIT 50').all(routineId),
  close(){clearInterval(timer);db.close();}};
}
