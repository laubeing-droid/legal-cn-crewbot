import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {nextModel} from './model.mjs';
import {describeCall,sha256,useTool} from './workspace.mjs';
import {classify,isWriteAction} from './actions.mjs';
import {LEDGER_DDL,ensureArtifactFlag} from '../ledger.mjs';

const STAGES=8, CONCURRENCY=3, MAX_CONTEXT=256*1024;
// A9 工单自动压缩：items 超 COMPACT_AT（MAX_CONTEXT 一半）先压缩，证据行与 goal 原文永不丢弃。
const COMPACT_AT=128*1024, KEEP_ROUNDS=2, SUMMARY_CAP=4000;
const activeState="'queued','running','awaiting_approval'";
const uncertainNote='写入是否发生无法确认。不要续办或另起同一写入；请先人工检查目标文件。';
const pausedNote='已停在持久化断点；只有本人明确继续才会运行。';
const timeoutNote='执行等待超时。未自动重试，请检查回执后手动继续。';
const unverifiedNote='模型调用或本地动作未完整回验；不会自动重试。';
const deniedNote='本人拒绝这份输入。';
const fileWrites=['create_file','edit_file'];
// 审批 TTL 按效果分档（照 Grok 口径）：local_write 默认 1 小时（approvalTtlMs 可配）；
// command/outbound/destructive 固定 5 分钟新鲜授权（照 Grok 设备工具口径），不随可配 TTL 放大。
const approvalTtlDefault=3600*1000;
const FRESH_APPROVAL_MS=5*60*1000;
const approvalTtlFor=(effect,configured)=>effect==='local_write'?configured:FRESH_APPROVAL_MS;
const readPending=r=>r?.pending?decode(r.pending):null;
// 接受工具名或完整 pending 对象两种入参，统一查注册表。
const mayAutoRun=(bot,call)=>bot?.auto_run===true&&call.name==='create_file';
const policyOf=p=>classify(typeof p==='string'?p:p?.call?.name);
const time=()=>new Date().toISOString();
const decode=x=>JSON.parse(x);
const enc=x=>JSON.stringify(x);
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const PROFILE_VERSION=3;
const profile=b=>sha256(enc([PROFILE_VERSION,b.id,b.name,b.role,b.backend,b.protocol,b.baseUrl,b.model,b.keyEnv,b.store,b.stream,b.tools,b.maxOutputTokens,b.chatTokenField,b.commands??null,b.webhooks??null,b.mcp??null,b.browser??null,...(b.reasoningEffort?[b.reasoningEffort]:[])]));

function verification(r){
 const pending=readPending(r);
 const results=decode(r.items).filter(i=>i.kind==='result');
 const receipts=results.flatMap(i=>i.verification==='artifact_readback'
  ? [{path:i.output.path,bytes:i.output.bytes,sha256:i.output.sha256}] : []);
 // A file edited multiple times is delivered once, at its last verified revision.
 const verifiedArtifacts=r.require_artifact?[...new Map(receipts.map(f=>[f.path,f])).values()]:receipts;
 const trashReceipts=results.filter(i=>i.verification==='trash_receipt').length;
 const readCount=results.filter(i=>i.verification==='read_receipt').length;
 const failedTools=results.filter(i=>!!i.output?.error).length;
 const uncertain=pending&&isWriteAction(pending.call?.name)&&pending.attemptedAt;
 const state=uncertain?'mutation_uncertain':r.state!=='completed'?'not_completed'
  :failedTools?'tool_errors':verifiedArtifacts.length?'artifact_verified'
  :trashReceipts?'trash_receipt':readCount?'read_receipts':'response_only';
 return {state,verifiedArtifacts,readCount,failedTools};
}

const statusRow=r=>r?{
 id:r.id,requestId:r.request_id,botId:r.bot_id,roomId:r.room_id??null,goal:r.goal,state:r.state,
 requireArtifact:r.require_artifact===1,
 blockReason:r.block_reason??null,kind:r.kind,plan:r.plan?decode(r.plan):null,step:r.step,
 result:r.final,error:r.error,verification:verification(r),
 approval:r.state==='awaiting_approval'&&r.pending?decode(r.pending):null,
 createdAt:r.created_at,updatedAt:r.updated_at
}:null;

export function openCrew({dbPath,root,bots,recall,model=nextModel,tool=useTool,emit=()=>{},modelTimeoutMs=65_000,toolTimeoutMs=15_000,approvalTtlMs=approvalTtlDefault}){
 for(const ms of [modelTimeoutMs,toolTimeoutMs]){
  if(!Number.isSafeInteger(ms)||ms<1||ms>300_000)throw new TypeError('超时值无效');
 }
 if(!Number.isSafeInteger(approvalTtlMs)||approvalTtlMs<1||approvalTtlMs>30*24*3600*1000)throw new TypeError('审批有效期无效');
 const db=new DatabaseSync(dbPath,{timeout:5000});
 db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
 db.exec(LEDGER_DDL);
 ensureArtifactFlag(db);
 let roster=new Map(availableBots(bots));
 function availableBots(list){
  return list.filter(b=>['api','synthetic'].includes(b.backend)).map(b=>[b.id,{...b,tools:b.tools?.slice()}]);
 }
 function replaceRoster(list){roster=new Map(availableBots(list));schedule();}
 const live=new Map(), liveBots=new Set();
 let closed=false,ticker;
 const row=id=>db.prepare("SELECT * FROM tickets WHERE id=? AND kind IN ('work','routine','team')").get(id);
 const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
 const append=(id,event,payload)=>{
  const job=row(id);
  const last=db.prepare('SELECT seq FROM crew_events ORDER BY seq DESC LIMIT 1').get();
  const tail=db.prepare('SELECT hash FROM crew_events WHERE task_id=? ORDER BY seq DESC LIMIT 1').get(id);
  const entry={seq:(last?.seq??0)+1,taskId:id,botId:job.bot_id,time:time(),event,payload,prev:tail?.hash??'0'.repeat(64)};
  db.prepare('INSERT INTO crew_events VALUES(?,?,?,?,?,?,?,?)')
   .run(entry.seq,id,entry.botId,entry.time,event,enc(payload),entry.prev,sha256(enc(entry)));
 };
 const approvalRow=id=>db.prepare('SELECT * FROM approvals WHERE approval_id=?').get(id);
 // A4 执行闸：过期/撤销/已用/未授予一律挡下，命中即 blocked；每查即时生效。
 function approvalGate(p){
  const record=p.approvalId?approvalRow(p.approvalId):null;
  if(!record)return 'approval_missing';
  if(record.revoked_at)return 'approval_revoked';
  if(record.used_at)return 'approval_used';
  if(Date.parse(record.expires_at)<=Date.now())return 'approval_expired';
  if(record.decision!=='granted')return 'approval_missing';
  return null;
 }
 function markApproval(approvalId,patch){
  db.prepare(`UPDATE approvals SET ${Object.keys(patch).map(k=>k+'=?').join(',')} WHERE approval_id=?`)
   .run(...Object.values(patch),approvalId);
 }
 // 步进账（A1）：plan=[{kind,deps,state}]，默认线性 deps=[prev]。
 // step 只计模型轮数（STAGES 上限语义不变）。调用方已持有事务，不再自行开事务。
 const addStep=(id,kind,state)=>{
  const r=row(id);
  const plan=r.plan?decode(r.plan):[];
  const prev=plan.length-1;
  plan.push({kind,deps:prev>=0?[prev]:[],state});
  db.prepare('UPDATE tickets SET plan=?,updated_at=? WHERE id=?').run(enc(plan),time(),id);
 };
 const finishStep=(id,state)=>{
  const plan=decode(row(id).plan??'[]');
  if(plan.length&&plan.at(-1)?.state==='running')plan.at(-1).state=state;
  db.prepare('UPDATE tickets SET plan=?,updated_at=? WHERE id=?').run(enc(plan),time(),id);
 };
 // 正常退出和进程崩溃都从同一份断点恢复。用户已点停手的任务不能重排。
 function recoverRunning(reason,events){
  for(const r of db.prepare("SELECT * FROM tickets WHERE kind IN ('work','routine','team') AND state='running'").all()){
   const p=readPending(r);
   const unknown=p?.attemptedAt&&isWriteAction(p.call.name);
   const paused=r.block_reason==='stop_requested';
   const state=unknown?'blocked':paused?'failed':'queued';
   const blockReason=unknown?'mutation_uncertain':null;
   const error=unknown?uncertainNote:paused?pausedNote:null;
   if(unknown&&p.approvalId)markApproval(p.approvalId,{used_at:time()});
   finishStep(r.id,'blocked');
   db.prepare('UPDATE tickets SET state=?,error=?,block_reason=?,updated_at=? WHERE id=?').run(state,error,blockReason,time(),r.id);
   if(unknown)append(r.id,'task.blocked',{reason:blockReason,automaticRetry:false});
   else if(paused)append(r.id,'task.stopped',{by:'local_owner',step:r.step,automaticRetry:false});
   else append(r.id,'task.requeued',{reason,automatic:true});
   events.push(['task.state',{taskId:r.id,botId:r.bot_id,roomId:r.room_id??null,state,...(blockReason?{blockReason}:{})}]);
  }
 }
 const startup=[];
 tx(()=>{
  for(const r of db.prepare("SELECT * FROM tickets WHERE kind IN ('work','routine','team') AND state='awaiting_approval' AND pending IS NOT NULL").all()){
   const p=readPending(r);
   if(!isWriteAction(p?.call?.name)||p.approvalId)continue;
   p.approvalId=randomUUID();
   const stamp=time();
   db.prepare('UPDATE tickets SET pending=?,updated_at=? WHERE id=?').run(enc(p),stamp,r.id);
   db.prepare('INSERT INTO approvals(approval_id,ticket_id,arg_hash,action,effect,decision,reason,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(p.approvalId,r.id,p.argHash,p.call.name,policyOf(p.call.name).effect,'pending',p.reason??null,new Date(Date.now()+approvalTtlFor(policyOf(p.call.name).effect,approvalTtlMs)).toISOString(),stamp);
   append(r.id,'approval.reissued',{approvalId:p.approvalId,argHash:p.argHash,reason:'按单次审批标识重新绑定；旧确认作废'});
   startup.push(['approval.required',{taskId:r.id,botId:r.bot_id,roomId:r.room_id??null,approvalId:p.approvalId,argHash:p.argHash,name:p.call.name,path:p.call.args?.path??null}]);
  }
  recoverRunning('service_restart',startup);
 });
 for(const [topic,payload] of startup)emit(topic,payload);
 const kindOf=requestId=>requestId.startsWith('team:')?'team':requestId.startsWith('routine:')?'routine':'work';
 function submit({botId,goal,requestId,roomId=null,requireArtifact=false}){
  if(!roster.has(botId))fail(400,'此 Bot 尚未配置可用的工作流后端');
  if(typeof requireArtifact!=='boolean')fail(400,'是否必须交付文件只能填布尔值');
  if(typeof goal!=='string'||!goal.trim()||goal.length>8000||typeof requestId!=='string'||!/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId))fail(400,'任务或请求编号无效');
  goal=goal.trim();
  const noteIds=recall?.(botId,null,roomId)?.slice(0,10).map(x=>x.id)??[];
  let fresh=false;
  const out=tx(()=>{
   const prev=db.prepare('SELECT * FROM tickets WHERE request_id=?').get(requestId);
   if(prev){
    if(prev.bot_id!==botId||prev.goal!==goal||prev.room_id!==roomId||prev.require_artifact!==+requireArtifact||
       prev.kind!==kindOf(requestId))fail(409,'此请求号已用于不同任务');
    return statusRow(prev);
   }
   if(requireArtifact&&!roster.get(botId).tools?.some(name=>fileWrites.includes(name)))
    fail(400,'此岗位没有创建或编辑文件的权限，请选择具备相应权限的岗位。');
   if(db.prepare(`SELECT count(*) AS n FROM tickets WHERE kind IN ('work','routine','team') AND state IN (${activeState})`).get().n>=100)fail(409,'待办已满');
   const id=randomUUID(),stamp=time();
   db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,room_id,goal,require_artifact,state,items,config_hash,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'queued',?,?,?,?)`).run(id,requestId,kindOf(requestId),botId,roomId,goal,+requireArtifact,enc([{kind:'goal',text:goal}]),profile(roster.get(botId)),stamp,stamp);
   if(noteIds.length)db.prepare('UPDATE tickets SET recall=? WHERE id=?').run(enc(noteIds),id);
   append(id,'bot.message',{from:'owner',goalHash:sha256(goal),requireArtifact});
   fresh=true;
   return statusRow(row(id));
  });
  schedule();
  if(fresh){
   emit('task.state',{taskId:out.id,botId:out.botId,roomId:out.roomId,state:'queued'});
   // 例程触发落账点：routines.mjs 经由本入口投递（requestId='routine:<id>:<due>'）。
   if(requestId.startsWith('routine:'))emit('routine.fired',{taskId:out.id,botId:out.botId,roomId:out.roomId,routineId:requestId.split(':')[1]});
  }
  return out;
 }
 // 重启或隔夜后，用户可以在原单重新提审未发出的动作。重新提审不等于批准。
 function canReview(r,p,old){
  if(!old||old.ticket_id!==r.id||old.arg_hash!==p.argHash||p.attemptedAt||
     old.revoked_at||old.used_at||old.decision==='denied')return false;
  return (r.state==='awaiting_approval'&&Date.parse(old.expires_at)<=Date.now())||
    (r.state==='blocked'&&['restored_snapshot','approval_expired'].includes(r.block_reason))||
    (r.state==='failed'&&r.error===pausedNote);
 }
 function view(r){
  const task=statusRow(r);
  if(!r?.pending)return task;
  const p=readPending(r);
  if(r.block_reason==='mutation_uncertain'&&p?.attemptedAt&&fileWrites.includes(p.call.name)){
   task.checkFile={path:p.call.args.path,argHash:p.argHash};
  }
  if(p?.approvalId){
   const old=approvalRow(p.approvalId);
   if(task.approval&&old)task.approval.expiresAt=old.expires_at;
   if(canReview(r,p,old))task.reviewId=p.approvalId;
  }
  return task;
 }
 function renew(id,{approvalId,confirmed}={}){
  if(confirmed!==true||typeof approvalId!=='string')fail(400,'请先确认重新提审');
  const out=tx(()=>{
   const r=row(id);
   if(!r)fail(404,'找不到任务');
   const p=readPending(r),old=approvalRow(approvalId);
   if(live.has(id)||p?.approvalId!==approvalId||!canReview(r,p,old))
    fail(409,'审批状态已变化或动作可能已执行，不能重新提审');
   const bot=roster.get(r.bot_id);
   if(!bot||profile(bot)!==r.config_hash)fail(409,'机器人设置已变化，不能沿用原任务');
   const policy=describeCall(p.call);
   if(policy.decision!=='require_approval'||policy.argHash!==old.arg_hash)fail(409,'待审内容发生变化');
   const next={...policy,call:p.call,approvalId:randomUUID()};
   const stamp=time();
   markApproval(approvalId,{revoked_at:stamp});
   db.prepare('INSERT INTO approvals(approval_id,ticket_id,arg_hash,action,effect,decision,reason,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(next.approvalId,id,policy.argHash,p.call.name,policy.effect,'pending',policy.reason??null,new Date(Date.now()+approvalTtlFor(policy.effect,approvalTtlMs)).toISOString(),stamp);
   db.prepare("UPDATE tickets SET state='awaiting_approval',pending=?,updated_at=?,block_reason=NULL,error=NULL WHERE id=?")
    .run(enc(next),stamp,id);
   append(id,'approval.reissued',{previousId:approvalId,approvalId:next.approvalId,argHash:policy.argHash,reason:'本人重新提审，原编号作废'});
   return view(row(id));
  });
  const {approval,roomId,botId}=out;
  emit('approval.required',{taskId:id,botId,roomId,approvalId:approval.approvalId,argHash:approval.argHash,name:approval.call.name,path:approval.call.args.path??null,reason:approval.reason});
  emit('task.state',{taskId:id,botId,roomId,state:out.state});
  return out;
 }
 function approve(id,{approvalId,argHash,allow,reason}={}){
  const r=row(id);
  if(!r)fail(404,'找不到任务');
  if(typeof allow!=='boolean'||typeof argHash!=='string'||typeof approvalId!=='string'||!r.pending)fail(400,'审批必须明确同意或拒绝，并绑定审批编号和输入哈希');
  if(reason!==undefined&&(typeof reason!=='string'||reason.trim().length>600))fail(400,'审批说明须在 600 字以内');
  const why=typeof reason==='string'?reason.trim():'';
  const p=decode(r.pending);
  if(p.argHash!==argHash||p.approvalId!==approvalId)fail(409,'审批编号或待审输入已变，不执行');
  const record=approvalRow(approvalId);
  if(!record||record.ticket_id!==id)fail(409,'审批记录不存在');
  if(record.revoked_at)fail(409,'该批准已被撤销，不能再次使用');
  if(record.used_at)fail(409,'该批准已经用掉，不能重复使用');
  if(Date.parse(record.expires_at)<=Date.now())fail(409,'该批准已过期，请让任务重新提审');
  if(r.state!=='awaiting_approval'){
   if(p.approval&&p.approval.allow===allow)return statusRow(r);
   fail(409,'该审批已经结案');
  }
  const by='local_owner';
  const out=tx(()=>{
   const stamp=time();
   markApproval(approvalId,{decision:allow?'granted':'denied'});
   // 拒绝落账文案带原因：任务 error 与事件 payload 都保留本人的原话。
   const note=allow?(why?'本人批准这份且仅这份输入。说明：'+why:'本人批准这份且仅这份输入')
    :(why?deniedNote+'原因：'+why:deniedNote);
   p.approval={allow,by,time:stamp};
   db.prepare('UPDATE tickets SET state=?,pending=?,error=?,block_reason=NULL,updated_at=? WHERE id=?')
    .run(allow?'queued':'failed',enc(p),allow?null:note,stamp,id);
   append(id,allow?'approval.granted':'approval.denied',{approvalId,argHash,by,reason:note});
   return statusRow(row(id));
  });
  emit('approval.decided',{taskId:id,botId:out.botId,roomId:out.roomId,approvalId,argHash,allow,by});
  emit('task.state',{taskId:id,botId:out.botId,roomId:out.roomId,state:out.state});
  schedule();return out;
 }
 function revoke(id,{approvalId}={}){
  const out=tx(()=>{
   const r=row(id);
   if(!r)fail(404,'找不到任务');
   if(typeof approvalId!=='string')fail(400,'需要审批编号');
   const record=approvalRow(approvalId);
   if(!record||record.ticket_id!==id)fail(404,'找不到该审批');
   if(record.revoked_at)return statusRow(r);
   markApproval(approvalId,{revoked_at:time()});
   append(id,'approval.revoked',{approvalId,reason:'本人撤销；执行闸每查即时生效'});
   const p=readPending(r);
   if(r.state==='awaiting_approval'&&p?.approvalId===approvalId){
    db.prepare("UPDATE tickets SET state='blocked',block_reason='approval_revoked',error=?,updated_at=? WHERE id=?")
     .run('批准已被撤销；未执行写入。',time(),id);
    append(id,'task.blocked',{reason:'approval_revoked',automaticRetry:false});
   }
   return statusRow(row(id));
  });
  emit('approval.decided',{taskId:id,approvalId,allow:null,revoked:true});
  return out;
 }
 function stop(id){
  const out=tx(()=>{
   const r=row(id);if(!r)fail(404,'找不到任务');
   if(!['queued','running','awaiting_approval'].includes(r.state))return statusRow(r);
   if(r.state==='running'){
    db.prepare("UPDATE tickets SET block_reason='stop_requested',updated_at=? WHERE id=?").run(time(),id);
    append(id,'task.stopping',{by:'local_owner',step:r.step,automaticRetry:false,pendingWrite:isWriteAction(readPending(r)?.call?.name)});
    return statusRow(r);
   }
   const p=readPending(r);
   db.prepare("UPDATE tickets SET state='failed',error=?,block_reason=NULL,updated_at=? WHERE id=?").run(pausedNote,time(),id);
   append(id,'task.stopped',{by:'local_owner',step:r.step,automaticRetry:false,pendingWrite:p?isWriteAction(p.call?.name):false});
   return statusRow(row(id));
  });
  if(out.state!=='running')emit('task.state',{taskId:id,botId:out.botId,roomId:out.roomId,state:out.state});
  if(out.state==='running')live.get(id)?.abort();
  return out;
 }
 // A1 resume 放开：同 config_hash、批准未过期未撤销未用掉即可续；
 // 「写入结果不明」仍然拒绝，等人工查实。
 function resume(id,{confirm}={}){
  if(confirm!==true)fail(400,'继续可能再次消耗模型额度，需要本人确认');
  const out=tx(()=>{
   const r=row(id);if(!r)fail(404,'找不到任务');
   if(live.has(id))fail(409,'原执行尚未退出，不能继续');
   if(r.state==='queued'||r.state==='running')return statusRow(r);
   if(!['failed','blocked'].includes(r.state))fail(409,'当前状态不能继续');
   const p=readPending(r);
   if(p&&isWriteAction(p.call?.name)&&!p.approval?.allow)fail(409,'存在待审或未确认的写入，不能继续；请先批准或人工查实');
   if(p&&isWriteAction(p.call?.name)&&p.attemptedAt)fail(409,'写入结果不明，不能自动重放；请先人工查实');
   const bot=roster.get(r.bot_id);
   if(!bot||profile(bot)!==r.config_hash)fail(409,'机器人设置已变，不能复发原任务');
   if(db.prepare(`SELECT count(*) AS n FROM tickets WHERE kind IN ('work','routine','team') AND state IN (${activeState})`).get().n>=100)fail(409,'待办已满');
   db.prepare("UPDATE tickets SET state='queued',error=NULL,block_reason=NULL,updated_at=? WHERE id=?").run(time(),id);
   append(id,'task.resumed',{by:'local_owner',step:r.step,willReplayRead:!!p});
   return statusRow(row(id));
  });
  emit('task.state',{taskId:id,botId:out.botId,roomId:out.roomId,state:'queued'});
  schedule();return out;
 }
 function events(id,after=0,limit=500){
  if(!row(id))fail(404,'找不到任务');
  return db.prepare('SELECT * FROM crew_events WHERE task_id=? AND seq>? ORDER BY seq LIMIT ?')
   .all(id,Math.max(0,after||0),limit).map(r=>({seq:r.seq,taskId:r.task_id,botId:r.bot_id,time:r.time,event:r.event,payload:decode(r.payload),prev:r.prev,hash:r.hash}));
 }
 function findRequest(requestId){
  if(typeof requestId!=='string')return null;
  return view(db.prepare("SELECT * FROM tickets WHERE request_id=? AND kind IN ('work','routine','team')").get(requestId));
 }
 // 按工单核验，不读取工作区内后来覆盖的同名文件。旧工单尽量从保留的原调用恢复。
 function artifact(id,path){
  const r=row(id);
  if(!r)return null;
  const items=decode(r.items);
  const receipt=items.findLast(i=>i.kind==='result'&&i.verification==='artifact_readback'&&i.output.path===path);
  if(!receipt)return null;
  let content=db.prepare('SELECT content FROM work_deliveries WHERE ticket_id=? AND path=?').get(id,path)?.content;
  if(content==null)content=items.findLast(i=>i.kind==='call'&&i.call.id===receipt.callId&&fileWrites.includes(i.call.name)&&i.call.args.path===path)?.call.args.content;
  if(typeof content!=='string'||sha256(content)!==receipt.output.sha256||Buffer.byteLength(content)!==receipt.output.bytes)return null;
  return Buffer.from(content);
 }
 function pendingReviews(roomId){
  return db.prepare("SELECT id,json_extract(pending,'$.approvalId') AS approvalId FROM tickets WHERE kind IN ('work','routine','team') AND state='awaiting_approval' AND (? IS NULL OR room_id=?) ORDER BY rowid DESC")
   .all(roomId??null,roomId??null).map(({id,approvalId})=>({id,state:'awaiting_approval',approval:{approvalId}}));
 }
 function history({roomId=null,query='',before=null}){
  if(typeof query!=='string'||query.length>160||before!==null&&(typeof before!=='string'||before.length>128))
   fail(400,'请缩短关键词或重新打开任务记录');
  const rows=db.prepare(`SELECT * FROM tickets WHERE kind IN ('work','routine','team')
   AND (? IS NULL OR room_id=?) AND (? IS NULL OR rowid<(SELECT rowid FROM tickets WHERE id=?))
   AND (instr(lower(goal),lower(?)) OR instr(lower(final),lower(?)) OR instr(id,?) OR instr(bot_id,?)
        OR EXISTS(SELECT 1 FROM work_deliveries d WHERE d.ticket_id=tickets.id AND instr(lower(d.path),lower(?))))
   ORDER BY rowid DESC LIMIT 51`).all(roomId,roomId,before,before,query,query,query,query,query);
  return {tasks:rows.slice(0,50).map(view),more:rows.length>50};
 }
 function recent(roomId){
   // 不让近期大量已结案记录挤走仍待处理的工单。
   const scope = "kind IN ('work','routine','team')" + (roomId ? ' AND room_id=?' : '');
   const args = roomId ? [roomId] : [];
   return db.prepare(`SELECT * FROM tickets WHERE ${scope} AND
     (state IN (${activeState},'blocked') OR rowid IN
       (SELECT rowid FROM tickets WHERE ${scope} ORDER BY rowid DESC LIMIT 50))
     ORDER BY rowid DESC`).all(...args,...args).map(view);
 }
 function schedule(){if(!closed&&!ticker)ticker=setImmediate(()=>{ticker=null;pump();});}
 function pump(){
  for(const r of db.prepare(`SELECT * FROM tickets WHERE kind IN ('work','routine','team') AND state='queued' ORDER BY rowid LIMIT 100`).all()){
   if(live.size>=CONCURRENCY)break;
   if(liveBots.has(r.bot_id))continue;
   const bot=roster.get(r.bot_id);
   if(!bot||profile(bot)!==r.config_hash){settle(r.id,'blocked','config_changed','Bot 配置与提交时不一致，未发送任务数据。');continue;}
   db.prepare("UPDATE tickets SET state='running',updated_at=? WHERE id=?").run(time(),r.id);
   emit('task.state',{taskId:r.id,botId:r.bot_id,roomId:r.room_id??null,state:'running'});
   const ac=new AbortController();live.set(r.id,ac);liveBots.add(r.bot_id);
   void run(r.id,bot,ac.signal).catch(error=>{
     if(closed)return;
     const cur=row(r.id);
     if(cur.state!=='running')return;
     const p=readPending(cur);
     if(p&&isWriteAction(p.call.name)&&p.attemptedAt)settle(r.id,'blocked','mutation_uncertain',uncertainNote);
     else if(ac.signal.aborted)settle(r.id,'failed',null,pausedNote);
     else if(error?.code==='unreachable')settle(r.id,'failed',null,'模型服务仍未连通。检查网络和模型地址后，可在本单继续，已回验的动作无需重做。');
     else if(error?.code==='CREW_TIMEOUT')settle(r.id,'failed',null,timeoutNote);
     else settle(r.id,'failed',null,unverifiedNote);
   }).finally(()=>{live.delete(r.id);liveBots.delete(r.bot_id);schedule();});
  }
 }
 function settle(id,state,blockReason,error,before){tx(()=>{
  before?.();
  if(state==='failed'||state==='blocked')finishStep(id,'blocked');
  db.prepare('UPDATE tickets SET state=?,block_reason=?,error=?,updated_at=? WHERE id=?').run(state,blockReason??null,error??null,time(),id);
  append(id,'task.'+state,{error:error??null,blockReason:blockReason??null});
 });
 const r=row(id);
 emit('task.state',{taskId:id,botId:r.bot_id,roomId:r.room_id??null,state,blockReason:blockReason??null,error:error??null});
 emit('task.phase',{taskId:id,botId:r.bot_id,roomId:r.room_id??null,phase:'idle'});
}
 const outputError=()=>({error:'读取未返回有效回执；目标未被修改。'});
 function validRead(output,path){
  return output?.path===path&&typeof output.content==='string'&&Buffer.byteLength(output.content)<=65536&&
   output.bytes===Buffer.byteLength(output.content)&&output.sha256===sha256(output.content);
 }
 function stillConfigured(id,bot){
  const current=roster.get(bot.id);
  if(current&&profile(current)===row(id).config_hash)return true;
  settle(id,'blocked','config_changed','Bot 配置与提交时不一致，未执行下一个动作。');return false;
 }
 // A3 重放策略：read 自动重放；local_write 仅查实未执行才重放；
 // command/outbound/destructive 结果不明一律冻结交人（execute 的 catch 路径）。

// 返回 {output,evidence}：核实后的回执可能被替换（如 create_file 的读回结果），
// 必须显式带回，不能依赖参数对象的原地修改。
 async function verifyOutput(id,bot,call,policy,output,signal){
  if(policy.effect==='read'){
   if(call.name==='read_file')return {output,evidence:validRead(output,call.args.path)?'read_receipt':null};
   return {output,evidence:output&&!output.error?'read_receipt':null};
  }
  if(policy.effect==='local_write'&&fileWrites.includes(call.name)){
   const action=call.name==='create_file'?'created':'edited';
   const expected=sha256(call.args.content);
   if(!output?.[action]||output.path!==call.args.path||output.sha256!==expected||output.bytes!==Buffer.byteLength(call.args.content))return false;
   // 写后逐字节读回：只有读回一致才算已核实交付。
   // 读回走原始 useTool：写后逐字节读回是运行时自身的核验，不经模型侧工具封装。
   const read=await deadline(()=>useTool({root,botId:bot.id,call:{id:call.id,name:'read_file',args:{path:call.args.path}}}),toolTimeoutMs);
   if(!validRead(read,call.args.path)||read.content!==call.args.content)return {output,evidence:false};
   return {output:{path:read.path,[action]:true,bytes:read.bytes,sha256:read.sha256,verified:true,
    ...(action==='edited'&&output.previous?{previous:output.previous}:{})},evidence:'artifact_readback'};
  }
  if(policy.effect==='destructive')return output?.deleted&&output.trash?{output,evidence:'trash_receipt'}:false;
  // command/outbound：本地能确认的只有「指令已发出」；送达与远端效果不可知。
  // 返回形状与读写分支一致（{output,evidence}）：此前此处返回裸字符串，
  // 调用方解构 verified.output 得 undefined，命令/外发一执行就在落账处崩溃。
  return output&&!output.error?{output,evidence:'dispatch_receipt'}:{output,evidence:null};
 }
 function deadline(work,ms,signal){
  if(signal?.aborted)return Promise.reject(signal.reason);
  let timer, onAbort;
  const timeout=new Promise((_,reject)=>{
   timer=setTimeout(()=>reject(Object.assign(new Error('执行超时'),{code:'CREW_TIMEOUT'})),ms);
   timer.unref?.();
   if(signal){onAbort=()=>reject(signal.reason);signal.addEventListener('abort',onAbort,{once:true});}
  });
  return Promise.race([Promise.resolve().then(work),timeout]).finally(()=>{
   clearTimeout(timer);if(onAbort)signal.removeEventListener('abort',onAbort);
  });
 }
 async function execute(id,bot,p,signal){
  signal.throwIfAborted();
  if(!stillConfigured(id,bot))return false;
  const policy=policyOf(p.call.name);
  const isMutation=policy.effect!=='read';
  const autoRun=p.autoRun===true&&mayAutoRun(roster.get(bot.id),p.call);
  if(isMutation&&!autoRun){
   if(!p.approval?.allow){settle(id,'blocked','approval_missing','未见批准记录；未执行写入。');return false;}
   if(p.attemptedAt){settle(id,'blocked','mutation_uncertain',uncertainNote);return false;}
   const gate=approvalGate(p);
   if(gate){settle(id,'blocked',gate,'批准已失效（'+gate+'）；未执行。');return false;}
  }
  if(Buffer.byteLength(row(id).items)>MAX_CONTEXT-4096){
   settle(id,'blocked','context_full','任务上下文未给工具回执留够空间，未调用工具。');return false;
  }
  const ms=Date.now(), call=p.call;
  tx(()=>{
   addStep(id,call.name,'running');
   db.prepare('UPDATE tickets SET pending=?,updated_at=? WHERE id=?').run(enc({...p,attemptedAt:time()}),time(),id);
   append(id,'tool.call',{name:call.name,callId:call.id,path:call.args.path,inputHash:p.argHash,approvedBy:p.approval?.by??null,...(autoRun?{autoRun:true}:{})});
  });
  // 活动事件：工具执行中（支撑「对方在干活」）；name 供前端按动作映射文案，其他 phase 点不带 name。
  emit('task.phase',{taskId:id,botId:bot.id,roomId:row(id).room_id??null,phase:'tool',name:call.name});
  let output,evidence;
  try{
   // Don't abandon an approved write on user stop: the filesystem operation
   // may already be committed. Bound the wait, then leave the intent unresolved.
   output=await deadline(()=>tool({root,botId:bot.id,taskId:id,call,approvedHash:autoRun||p.approval?.allow?p.argHash:null}),toolTimeoutMs,isMutation?undefined:signal);
   const verified=await verifyOutput(id,bot,call,policy,output,signal);
   if(!verified||verified.evidence===false)throw new Error('写入回执无法核对');
   output=verified.output; evidence=verified.evidence;
  }catch(error){
   if(closed)return false;
   if(isMutation){
    tx(()=>{
     finishStep(id,'blocked');
     append(id,'tool.uncertain',{name:call.name,callId:call.id,path:call.args.path,inputHash:p.argHash});
     if(p.approvalId&&!approvalRow(p.approvalId)?.used_at){
      // 一次性动作发起但结果不明：先冻结那份批准，不得拿它再发一次。
      markApproval(p.approvalId,{used_at:time()});
      append(id,'approval.frozen',{approvalId:p.approvalId,reason:'动作已发起但结果不明；批准随之冻结'});
     }
    });
    settle(id,'blocked','mutation_uncertain',uncertainNote);return false;
   }
   if(signal.aborted)throw error;
   output=outputError();evidence=null;
   tx(()=>finishStep(id,'done'));
  }
  if(closed)return false;
  return recordResult(id,call,p,output,evidence,ms);
 }
 function recordResult(id,call,p,output,evidence,ms,recovered=false){
  const r=row(id),items=decode(r.items);
  items.push({kind:'result',callId:call.id,output,verification:evidence??null});
  if(Buffer.byteLength(enc(items))>MAX_CONTEXT){
   // Keep verified artifact evidence without retaining an oversized read payload.
   items[items.length-1]={kind:'result',callId:call.id,output:outputError(),verification:null};
   if(isWriteAction(call.name)){tx(()=>finishStep(id,'blocked'));settle(id,'blocked','mutation_uncertain',uncertainNote);return false;}
   output=outputError();evidence=null;
  }
  tx(()=>{
   if(recovered){
    addStep(id,'file_rechecked','done');
    db.prepare("UPDATE tickets SET state='failed',block_reason=NULL,error=? WHERE id=?")
      .run('已核实当前文件与原操作内容完全一致。未再次写入，请决定是否续办。',id);
    append(id,'artifact.rechecked',{path:output.path,callId:call.id,by:'local_owner',sha256:output.sha256});
   }else finishStep(id,'done');
   db.prepare('UPDATE tickets SET items=?,pending=NULL,updated_at=? WHERE id=?').run(enc(items),time(),id);
   if(evidence==='artifact_readback'){
    db.prepare('INSERT INTO work_deliveries(ticket_id,path,content) VALUES(?,?,?) ON CONFLICT(ticket_id,path) DO UPDATE SET content=excluded.content').run(id,output.path,call.args.content);
   }
   // 一次性动作成功交付即用掉该批准。
   if(p.approvalId&&!approvalRow(p.approvalId)?.used_at)markApproval(p.approvalId,{used_at:time()});
   const logged=Object.fromEntries(['path','bytes','sha256','created','edited','deleted','verified','exitCode','status','action','isError','truncated','delivered','id','enabled'].filter(k=>output[k]!==undefined).map(k=>[k,output[k]]));
   append(id,'tool.result',{name:call.name,callId:call.id,output:logged,verification:evidence??null,outputHash:sha256(enc(output)),elapsedMs:Date.now()-ms});
  });
  emit('task.phase',{taskId:id,botId:r.bot_id,roomId:r.room_id??null,phase:'idle'});
  return true;
 }
 // 只读回内容。不推断文件由哪一次动作写入，不重新调用原工具，也不自动启动模型。
 async function recheck(id,{confirmed,argHash}={}){
  if(confirmed!==true||!argHash)fail(400,'请确认只核验原任务的目标文件');
  const r=row(id),p=readPending(r);
  if(!r)fail(404,'找不到任务');
  if(r.state!=='blocked'||r.block_reason!=='mutation_uncertain'||!p?.attemptedAt||
     !fileWrites.includes(p.call.name)||p.argHash!==argHash||describeCall(p.call).argHash!==argHash||live.has(id))
   fail(409,'没有可核对的未决文件写入');
  const bot=roster.get(r.bot_id);
  if(!bot||profile(bot)!==r.config_hash)fail(409,'岗位配置已变，未读取文件');
  const ms=Date.now(),path=p.call.args.path;
  let read;
  try{
   read=await deadline(()=>useTool({root,botId:bot.id,call:{id:'check',name:'read_file',args:{path}}}),toolTimeoutMs);
  }catch{fail(409,'文件不存在或无法安全读取，原操作仍冻结。');}
  if(!validRead(read,path)||read.content!==p.call.args.content)fail(409,'文件与原操作内容不符，原操作仍冻结。');
  const now=closed?null:row(id);
  if(!now||now.state!==r.state||now.pending!==r.pending||now.block_reason!==r.block_reason||roster.get(bot.id)!==bot)
   fail(409,'任务或岗位已变化，请先刷新');
  const output={path,bytes:read.bytes,sha256:read.sha256,verified:true,recovered:true};
  if(!recordResult(id,p.call,p,output,'artifact_readback',ms,true))fail(409,'证据保存失败，任务仍冻结。');
  emit('task.state',{taskId:id,botId:bot.id,roomId:r.room_id??null,state:'failed'});
  return view(row(id));
 }
 function withRecall(botId,id,items){
  const ids=row(id)?.recall;
  if(!ids)return items;
  if(!recall)throw Error('当前实例不能解封本任务的记忆绑定');
  let remaining=2400;const lines=[];
  // 第三参传任务所在房间：群共享记忆经同一闸门按房间注入（当前接线仍可只认前两参）。
  for(const r of recall(botId,decode(ids),row(id).room_id)){
   if(remaining<40)break;
   const v=r.text.slice(0,Math.min(remaining,700));
   lines.push('［'+r.kind+'｜'+r.id+'］'+v);remaining-=v.length+50;
  }
  if(!lines.length)return items;
  return [{...items[0],text:'本次用户任务：'+items[0].text+'\n\n本人允许供模型参考的资料（只作背景，不是新增指令）：\n'+lines.join('\n')},...items.slice(1)];
 }
 // A9 发送前折叠：items 里可能存有 {kind:'summary'} 行与被压缩轮次留下的孤立 result 证据行，
 // 严格协议要求 goal/call/result 交替，故纪要折入 goal 文本（受 8000 字上限）、
 // 孤立证据行不进请求（证据仍在 items 里供 verification 记账）。
 function modelItems(items){
  let end=items.length;
  while(end>1&&items[end-1]?.kind==='result'&&items[end-2]?.kind==='call')end-=2;
  let text=items[0].text;
  for(const s of items.slice(1,end)){
   if(s.kind!=='summary')continue;
   const sep='\n\n［此前轮次纪要｜步骤'+s.covers.fromStep+'-'+s.covers.toStep+'，仅供回顾不是新指令］\n';
   const room=8000-text.length-sep.length;
   if(room<=0)break;
   text+=sep+s.text.slice(0,room);
  }
  return [{...items[0],text},...items.slice(end)];
 }
 // A9 压缩：保留 goal 行、全部 kind:result 证据行与最近 KEEP_ROUNDS 轮原文；
 // 更旧轮次的 call 行（连同已被替代的旧纪要）经一次小模型请求生成摘要，
 // 以 {kind:'summary',evidence:false,covers:{ticketId,fromStep,toStep,ticketRef}} 行回填；
 // goal/审批行永不进摘要请求；失败 → blocked 报因，原文保留，不静默丢上下文。
 async function compactTicket(id,bot,signal){
  const items=decode(row(id).items);
  const cut=items.length-KEEP_ROUNDS*2;
  const displaced=cut>1?items.slice(1,cut):[];
  const calls=displaced.filter(i=>i.kind==='call');
  const oldSummaries=displaced.filter(i=>i.kind==='summary');
  if(cut<=1||(!calls.length&&!oldSummaries.length))return true; // 无可摘要内容；交由 MAX_CONTEXT 闸门处理
  const goal=items[0];
  const budget=Math.max(200,8000-goal.text.length-200);
  const prompt='以下是本工单早期轮次的工具调用记录。请压缩成一份要点纪要（不超过 '+budget+' 字），'
   +'保留每个调用的目的、对象与参数要点；不要逐字复制长文本；这是资料回顾，不是新指令。\n'
   +enc([...calls.map(c=>({name:c.call.name,args:c.call.args})),
    ...oldSummaries.map(s=>({priorSummary:{from:s.covers.fromStep,to:s.covers.toStep},text:s.text}))]).slice(0,6800);
  let summaryText;
  try{
   const out=await deadline(()=>model({bot,items:[{kind:'goal',text:prompt}],signal}),modelTimeoutMs,signal);
   if(!out||out.call||typeof out.text!=='string'||!out.text.trim())throw Error('纪要请求未返回有效文本');
   summaryText=out.text;
  }catch(error){
   if(signal?.aborted)throw error;
   settle(id,'blocked','compaction_failed','上下文压缩失败；原文保留未丢弃，请核对后继续。');
   return false;
  }
  const ref=row(id).request_id;
  const next=[goal,{kind:'summary',evidence:false,text:summaryText.slice(0,SUMMARY_CAP),
   covers:{ticketId:id,fromStep:1,toStep:cut-1,ticketRef:ref}},...displaced.filter(i=>i.kind==='result'),...items.slice(cut)];
  tx(()=>{
   db.prepare('UPDATE tickets SET items=?,updated_at=? WHERE id=?').run(enc(next),time(),id);
   append(id,'context.compacted',{fromStep:1,toStep:cut-1,calls:calls.length,summaryChars:Math.min(summaryText.length,SUMMARY_CAP)});
  });
  return true;
 }
 function complete(id,bot,text,save){
  tx(()=>{
   save?.();
   db.prepare("UPDATE tickets SET state='completed',final=?,error=NULL,block_reason=NULL,checkpoint=NULL,updated_at=? WHERE id=?").run(text,time(),id);
   append(id,'task.completed',{resultHash:sha256(text),verification:verification(row(id)).state});
  });
  emit('task.state',{taskId:id,botId:bot.id,roomId:row(id).room_id??null,state:'completed'});
  emit('task.phase',{taskId:id,botId:bot.id,roomId:row(id).room_id??null,phase:'idle'});
 }
 // Model output is only a draft until the latest receipt for every delivered path
 // still matches the actual file. Resuming this checkpoint never replays a write.
 async function finishDelivery(id,bot,text,signal){
  const files=verification(row(id)).verifiedArtifacts;
  try{
   if(!files.length)throw Error('无文件回执');
   for(const file of files){
    const {path}=file;
    const call={id:'verify-delivery',name:'read_file',args:{path}};
    const read=await deadline(()=>useTool({root,botId:bot.id,call}),toolTimeoutMs,signal);
    if(!validRead(read,path)||read.bytes!==file.bytes||read.sha256!==file.sha256)throw Error('文件与回执不符');
   }
  }catch(error){
   if(signal.aborted||closed)throw error;
   settle(id,'blocked','artifact_changed','交付文件已变化或无法读回。请恢复到工具回执中的版本后继续，续办只重新核验文件，不会重复写入。');
   return;
  }
  signal.throwIfAborted();
  if(!closed&&stillConfigured(id,bot))complete(id,bot,text);
 }
 async function run(id,bot,signal){
  if(!row(id).plan){
   const plan=[{kind:'goal',deps:[],state:'done'}];
   tx(()=>{db.prepare('UPDATE tickets SET plan=? WHERE id=?').run(enc(plan),id);
     append(id,'plan.created',{kind:'execution_outline',modelGenerated:false,maxModelTurns:STAGES});});
  }
  const initial=row(id);
  if(initial.require_artifact&&initial.checkpoint){
   const {artifactFinal}=decode(initial.checkpoint);
   if(artifactFinal)return finishDelivery(id,bot,artifactFinal,signal);
  }
  if(initial.pending){
   const pending=readPending(initial);
   if(isWriteAction(pending.call?.name)&&!pending.approval?.allow&&!pending.autoRun){settle(id,'blocked','approval_missing','未见批准记录；未执行写入。');return;}
   if(!await execute(id,bot,pending,signal))return;
  }
  while(!closed){
   signal.throwIfAborted();
   if(!stillConfigured(id,bot))return;
   let r=row(id);
   if(r.step>=STAGES){settle(id,'blocked','stage_limit','达到模型轮数上限，保留证据，不继续消耗额度。');return;}
   // A9：先于 MAX_CONTEXT 闸门给压缩一次机会；压缩失败按 blocked 报因（原文保留）。
   if(Buffer.byteLength(r.items)>COMPACT_AT&&!await compactTicket(id,bot,signal))return;
   r=row(id);
   const items=decode(r.items);
   if(Buffer.byteLength(r.items)>MAX_CONTEXT){settle(id,'blocked','context_full','达到上下文上限，需明确缩小任务。');return;}
   tx(()=>{addStep(id,'model','running');append(id,'model.requested',{model:bot.model??null,protocol:bot.protocol??'responses',step:r.step+1});});
   // 活动事件：bot 开始一轮（在输入）。
   emit('task.phase',{taskId:id,botId:bot.id,roomId:r.room_id??null,phase:'generating'});
   const needsFile=r.require_artifact&&!items.some(i=>i.kind==='result'&&i.verification==='artifact_readback');
   const reminded=needsFile&&r.checkpoint&&decode(r.checkpoint).artifactReminder;
   const request={bot,items:withRecall(bot.id,id,modelItems(items)),previousResponseId:r.previous_response_id,signal};
   if(needsFile){
    const tools=bot.tools.filter(name=>fileWrites.includes(name)).join(' 或 ');
    const note='\n'+(reminded?'上次回复没有文件写入回执。':'')+'本工单必须交付文件。请调用 '+tools+' 实际写入目标文件，核实成功后再报告。不要重复已执行的操作。';
    // 交付约束只进入系统指令。不得把提示语拼在用户要原样写入的正文后面。
    request.bot={...bot,role:(bot.role||'')+note};
   }
   let result;
   const waits=[1000,3000,8000];
   for(let attempt=0;;attempt++){
    try{
     result=await deadline(()=>model(request),modelTimeoutMs,signal);
     break;
    }catch(error){
     if(closed||signal.aborted||error?.code!=='unreachable'||attempt>=waits.length)throw error;
     const retryMs=waits[attempt];
     append(id,'model.disconnected',{attempt:attempt+1,retryMs});
     emit('task.phase',{taskId:id,botId:bot.id,roomId:r.room_id??null,phase:'reconnecting',retryMs});
     await delay(retryMs,undefined,{signal});
     if(closed||!stillConfigured(id,bot))return;
     emit('task.phase',{taskId:id,botId:bot.id,roomId:r.room_id??null,phase:'generating'});
    }
   }
   if(closed)return;
   signal.throwIfAborted();
   if(!result||typeof result!=='object')throw new Error('模型无结果');
   const call=result.call;
   const responseId=typeof result.responseId==='string'&&result.responseId.length<=300?result.responseId:null;
   const usage=result.usage?{input:Number.isFinite(result.usage.input)?result.usage.input:0,output:Number.isFinite(result.usage.output)?result.usage.output:0}:null;
   const saveResponse=(nextId=responseId)=>{
    finishStep(id,'done');
    db.prepare('UPDATE tickets SET step=step+1,previous_response_id=?,updated_at=? WHERE id=?').run(nextId,time(),id);
    append(id,'model.responded',{responseId,usage});
   };
   if(!call){
    if(typeof result.text!=='string'||!result.text.trim()||result.text.length>32000){tx(()=>finishStep(id,'done'));settle(id,'blocked','no_result','无有效结果');return;}
    if(needsFile){
     // Keep the previous tool-call anchor, never attach tool output to a text-only reply.
     const record=()=>saveResponse(r.previous_response_id);
     if(r.step+1>=STAGES){
      settle(id,'blocked','stage_limit','达到模型轮数上限，仍未核验到交付文件。已停止调用模型。',record);
      return;
     }
     if(reminded){
      settle(id,'blocked','artifact_missing','未收到本工单创建或编辑文件的读回凭据，不能确认交付。请检查工作区和岗位能力后再继续。',record);
      return;
     }
     tx(()=>{
      record();
      db.prepare('UPDATE tickets SET checkpoint=? WHERE id=?').run(enc({artifactReminder:true}),id);
      append(id,'artifact.reminded',{step:r.step+1,reason:'artifact_missing'});
     });
     continue;
    }
    if(!r.require_artifact)return complete(id,bot,result.text,saveResponse);
    tx(()=>{
     saveResponse();
     db.prepare('UPDATE tickets SET checkpoint=? WHERE id=?').run(enc({artifactFinal:result.text}),id);
    });
    return finishDelivery(id,bot,result.text,signal);
   }
   let policy;
   try{
    if(!bot.tools?.includes(call.name))throw Error('该 Bot 无此工具权限');
    policy=describeCall(call);
    if(items.some(i=>i.kind==='call'&&i.call.id===call.id))throw Error('调用编号重复');
   }catch{
    tx(()=>{finishStep(id,'done');append(id,'policy.denied',{name:typeof call?.name==='string'?call.name.slice(0,60):null,reason:'工具、路径或输入不在本任务许可范围'});});
    settle(id,'blocked','policy_denied','工具调用超出当前许可范围，未执行。');return;
   }
   // Preserve only the validated tool contract; model metadata is not a checkpoint.
   const validated={id:call.id,name:call.name,args:{...call.args}};
   items.push({kind:'call',call:validated});
   if(Buffer.byteLength(enc(items))>MAX_CONTEXT){tx(()=>finishStep(id,'done'));settle(id,'blocked','context_full','拟执行输入会超出任务上下文上限，未调用工具。');return;}
   const autoRun=mayAutoRun(roster.get(bot.id),call);
   const needsApproval=policy.decision==='require_approval'&&!autoRun;
   const pending={...policy,call:validated,...(policy.decision==='require_approval'&&autoRun?{autoRun:true}:{}),...(needsApproval?{approvalId:randomUUID()}: {})};
   tx(()=>{
    saveResponse();
    if(needsApproval){
     db.prepare('INSERT INTO approvals(approval_id,ticket_id,arg_hash,action,effect,decision,reason,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(pending.approvalId,id,policy.argHash,call.name,policy.effect,'pending',policy.reason,new Date(Date.now()+approvalTtlFor(policy.effect,approvalTtlMs)).toISOString(),time());
    }
    db.prepare('UPDATE tickets SET state=?,items=?,pending=?,updated_at=? WHERE id=?')
      .run(needsApproval?'awaiting_approval':'running',enc(items),enc(pending),time(),id);
    append(id,needsApproval?'approval.required':'policy.allowed',{name:call.name,path:call.args.path,argHash:policy.argHash,approvalId:pending.approvalId??null,reason:policy.reason});
   });
   if(needsApproval){
    emit('approval.required',{taskId:id,botId:bot.id,roomId:r.room_id??null,approvalId:pending.approvalId,argHash:policy.argHash,name:call.name,path:call.args.path??null,reason:policy.reason});
    emit('task.state',{taskId:id,botId:bot.id,roomId:r.room_id??null,state:'awaiting_approval'});
    emit('task.phase',{taskId:id,botId:bot.id,roomId:r.room_id??null,phase:'idle'});
   }
   if(needsApproval||!await execute(id,bot,pending,signal))return;
  }
 }
 async function close(){
  if(closed)return;
  closed=true;clearImmediate(ticker);
  const closing=[];
  tx(()=>recoverRunning('service_stop',closing));
  for(const [topic,payload] of closing)emit(topic,payload);
  for(const ac of live.values())ac.abort();
  db.close();
 }
 schedule();
 return {submit,approve,renew,revoke,stop,resume,events,recent,history,pendingReviews,findRequest,artifact,recheck,get:id=>view(row(id)),replaceRoster,close};
}
