import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {openCrew} from '../src/crew/runtime.mjs';
import {createCore} from '../src/core.mjs';

const chief={id:'chief',name:'合成岗位',backend:'synthetic',tools:['create_file']};
const bots=[chief];
const decision=(approval,allow=true)=>({approvalId:approval.approvalId,argHash:approval.argHash,allow});
const until=async predicate=>{
 for(let i=0;i<1000;i++){const x=predicate();if(x)return x;await sleep(5);}
 throw new Error('未达到预期状态');
};
const state=(c,id,value)=>until(()=>{const r=c.get(id);return r.state===value&&r;});
// 每轮 call 行约 40KB：3 轮(约121K)不触线，4 轮(约161K)触发，压缩后回落到阈值以下
const bigContent='x'.repeat(40000);
async function fixture(t,opts={}){
 const root=await mkdtemp(join(tmpdir(),'crew-compaction-'));
 const dbPath=join(root,'test.sqlite');
 const apps=[];
 t.after(async()=>{for(const a of apps)await a.close();await rm(root,{recursive:true,force:true});});
 const boot=(over={})=>{const c=openCrew({dbPath,root,bots,...opts,...over});apps.push(c);return c;};
 return {root,dbPath,boot};
}
const rawItems=(dbPath,id)=>{
 const db=new DatabaseSync(dbPath,{readOnly:true});
 try{return JSON.parse(db.prepare('SELECT items FROM tickets WHERE id=?').get(id).items);}
 finally{db.close();}
};

test('工单超 128KiB 自动压缩：summary 行回填、证据与最近两轮保留、goal/审批不进摘要、summary 不作证据、covers 可回定位',async t=>{
 let round=0;const modelCalls=[];
 const {dbPath,boot}=await fixture(t,{model:async({items})=>{
  modelCalls.push(items);
  if(items[0].text.startsWith('以下是本工单早期轮次'))return {text:'纪要：最早两轮写入均已批准并交付。'};
  round++;
  if(round<=4)return {call:{id:'w'+round,name:'create_file',args:{path:'big'+round+'.txt',content:bigContent}}};
  return {text:'全部写入完成'};
 }});
 const c=boot();
 const a=c.submit({botId:'chief',goal:'合成任务',requestId:'compact-ok'});
 for(let i=0;i<4;i++)c.approve(a.id,decision((await state(c,a.id,'awaiting_approval')).approval));
 const done=await state(c,a.id,'completed');
 assert.equal(done.verification.state,'artifact_verified');
 assert.equal(done.verification.verifiedArtifacts.length,4,'四条 kind:result 证据行全部保留');
 assert.equal(modelCalls.filter(x=>x.length===1&&x[0].text.startsWith('以下是本工单早期轮次')).length,1,'一次小模型请求');
 // items 结构：goal、summary、被压缩轮次的证据行、最近 2 轮原文
 const items=rawItems(dbPath,a.id);
 assert.deepEqual(items.map(i=>i.kind),
  ['goal','summary','result','result','call','result','call','result']);
 assert.equal(items[0].text,'合成任务','goal 行原文保留');
 assert.equal(items[1].evidence,false,'summary 永不作证据');
 assert.deepEqual(items[1].covers,{ticketId:a.id,fromStep:1,toStep:4,ticketRef:'compact-ok'});
 assert.ok(items[1].text.length<=4000);
 const results=items.filter(i=>i.kind==='result');
 assert.ok(results.every(r=>r.verification==='artifact_readback'));
 assert.deepEqual(items.slice(-4).map(i=>i.call?.id),['w3',undefined,'w4',undefined],'最近 2 轮原文保留');
 // 摘要请求只含被压缩轮次的 call 行；goal 与审批字段永不进摘要
 const compactCall=modelCalls.find(x=>x.length===1&&x[0].text.startsWith('以下是本工单早期轮次'));
 assert.match(compactCall[0].text,/big1\.txt/);
 assert.doesNotMatch(compactCall[0].text,/合成任务/,'goal 行不进摘要');
 assert.doesNotMatch(compactCall[0].text,/approvalId|argHash/,'审批字段不进摘要');
 // 发送前折叠：末轮模型输入 = goal+纪要 + 最近两轮，结构严格交替，孤立证据行不进请求
 const last=modelCalls.at(-1);
 assert.equal(last.length,5);
 assert.match(last[0].text,/合成任务/);
 assert.match(last[0].text,/此前轮次纪要/);
 assert.match(last[0].text,/最早两轮写入均已批准并交付/);
 assert.equal(last[1].call.id,'w3');
 assert.ok(c.events(a.id).some(e=>e.event==='context.compacted'));
 await c.close();
});

test('摘要生成失败→blocked 报因且原文保留；恢复后续跑只补一次纪要、不重放已完成的工具轮',async t=>{
 let failSummary=true,round=0;
 const {dbPath,boot}=await fixture(t,{model:async({items})=>{
  if(items[0].text.startsWith('以下是本工单早期轮次')){
   if(failSummary)throw new Error('小模型不可用');
   return {text:'恢复后的纪要。'};
  }
  round++;
  if(round<=4)return {call:{id:'w'+round,name:'create_file',args:{path:'big'+round+'.txt',content:bigContent}}};
  return {text:'全部写入完成'};
 }});
 const c=boot();
 const a=c.submit({botId:'chief',goal:'合成任务',requestId:'compact-fail'});
 for(let i=0;i<4;i++)c.approve(a.id,decision((await state(c,a.id,'awaiting_approval')).approval));
 const blocked=await state(c,a.id,'blocked');
 assert.equal(blocked.blockReason,'compaction_failed');
 assert.match(blocked.error,/压缩失败/);
 const items=rawItems(dbPath,a.id);
 assert.equal(items.length,9,'原文未丢：已完成的四轮 call/result 原样');
 assert.ok(!items.some(i=>i.kind==='summary'));
 failSummary=false;
 c.resume(a.id,{confirm:true});
 const done=await state(c,a.id,'completed');
 assert.equal(round,5,'续跑只补一次纪要，然后直接收尾；已完成的工具轮不重放');
 assert.equal(done.verification.verifiedArtifacts.length,4);
 assert.equal(rawItems(dbPath,a.id).filter(i=>i.kind==='summary').length,1);
 await c.close();
});

test('withRecall 把任务房间传给记忆闸（群共享记忆同闸读取的契约）',async t=>{
 const seen=[];const modelCalls=[];
 const {boot}=await fixture(t,{model:async({items})=>{modelCalls.push(items);return {text:'完成'};},
  recall:(botId,ids,roomId)=>{
   seen.push([botId,ids,roomId]);
   return [{id:'m1',kind:'preference',text:'合成记忆'}];
  }});
 const c=boot();
 const a=c.submit({botId:'chief',goal:'合成任务',requestId:'recall-room',roomId:'group:room-9'});
 await state(c,a.id,'completed');
 assert.deepEqual(seen.at(-1),['chief',['m1'],'group:room-9']);
 const ctx=modelCalls.at(-1);
 assert.match(ctx[0].text,/合成记忆/,'召回闸注入照旧');
 assert.equal(ctx[0].text.length<=8000,true);
 await c.close();
});

// —— 聊天侧压缩（core.mjs captureHistory）——

const chatBots=[{id:'chief',primary:true,name:'胖蹲'},{id:'law',name:'法规巡检'}];
async function chatFixture(t,run){
 const dir=await mkdtemp(join(tmpdir(),'chat-compaction-'));
 const dbPath=join(dir,'chat.sqlite');
 const c=createCore({dbPath,bots:chatBots,run});
 const db=new DatabaseSync(dbPath,{readOnly:true});
 t.after(async()=>{db.close();await c.close();await rm(dir,{recursive:true,force:true});});
 return {c,dbPath,db};
}
const waitFor=async(c,id,stateText)=>{
 const untilTime=Date.now()+5000;
 while(Date.now()<untilTime){
  const current=c.getTask(id);
  if(current?.status===stateText)return current;
  await sleep(4);
 }
 assert.fail('状态未如期到达：'+stateText);
};
const summaries=db=>db.prepare('SELECT * FROM chat_summaries ORDER BY rowid').all();
// requestId 仅允许 ASCII（REQUEST_ID 校验），中文放在消息正文里。
const finish=async(c,room,prefix,count)=>{for(let i=0;i<count;i++){const task=c.submit({roomId:room,text:prefix+'正文'+i,requestId:prefix+'-'+i});await waitFor(c,task.id,'completed');}};

test('聊天窗口达上限：窗口外最旧一半成纪要、先注入纪要再注入窗口、covers 带 rowid 区间可回原会话',async t=>{
 const contexts=[],summarizers=[];
 const {c,db,dbPath}=await chatFixture(t,async ctx=>{
  if(ctx.text.startsWith('把同会话早期消息压缩')){summarizers.push(ctx);return '纪要：合成事项已确认。';}
  contexts.push(ctx);
  return '答：'+ctx.text;
 });
 // 25 个任务排空后历史超窗（40 条）：自第 21 条任务起纪要按「最旧未覆盖一半」推进
 await finish(c,'dm:chief','msg',25);
 await until(()=>summaries(db).length>0);
 let rows=summaries(db);
 assert.equal(JSON.parse(rows[0].covers).fromRowid,1,'从最旧消息开始');
 assert.ok(summarizers.length>=1);
 assert.equal(summarizers[0].botId,'chief');
 assert.match(summarizers[0].text,/msg正文0/);
 assert.doesNotMatch(summarizers[0].text,/正文([1-9])/,'首段纪要只含最旧一半');
 // 触发任务完成后又推进一段：区间连续、互不重叠、只摘窗口外
 const trigger=c.submit({roomId:'dm:chief',text:'第二十六问',requestId:'chat-25'});
 await waitFor(c,trigger.id,'completed');
 await until(()=>summaries(db).at(-1)?.ticket_id===trigger.id);
 rows=summaries(db);
 const covers=rows.map(r=>JSON.parse(r.covers));
 assert.ok(covers.length>=5);
 for(let i=1;i<covers.length;i++)assert.equal(covers[i].fromRowid,covers[i-1].toRowid+1,'区间连续不重叠');
 for(const cover of covers)assert.equal(cover.roomId,'dm:chief');
 assert.equal(rows.at(-1).ticket_id,trigger.id);
 assert.ok(covers.at(-1).toRowid<covers[0].toRowid+40,'纪要只覆盖窗口外，未追上窗口');
 // 触发任务自己的上下文：库中已有纪要先注入（至多 4 条），随后是整 40 条窗口；快照不携带 rowid
 const triggerCtx=contexts.find(x=>x.text==='第二十六问');
 const tSum=triggerCtx.messages.filter(m=>m.id.startsWith('summary:'));
 assert.ok(tSum.length>=1&&tSum.length<=4);
 assert.equal(triggerCtx.messages.length-tSum.length,40);
 assert.ok(triggerCtx.messages.every(m=>!('rowid' in m)));
 // 再来一条：纪要先注入、窗口随后（注入条数按最新优先封顶 4 条）
 const second=c.submit({roomId:'dm:chief',text:'第二十七问',requestId:'chat-26'});
 await waitFor(c,second.id,'completed');
 const ctx=contexts.find(x=>x.text==='第二十七问');
 const ids=new Set(summaries(db).map(r=>r.id));
 const summaryMsgs=ctx.messages.filter(m=>m.id.startsWith('summary:'));
 assert.ok(summaryMsgs.length>=1&&summaryMsgs.length<=4);
 for(const m of summaryMsgs)assert.ok(ids.has(m.id.slice('summary:'.length)),'注入的纪要都在库');
 assert.match(ctx.messages[0].text,/^\［早期会话纪要/);
 assert.match(ctx.messages[0].text,/纪要：合成事项已确认/);
 assert.equal(ctx.messages[0].role,'user');
 // 纪要按时间顺序在前，第一条窗口原文紧跟其后，此后再无纪要
 const firstWindow=ctx.messages.findIndex(m=>!m.id.startsWith('summary:'));
 assert.ok(firstWindow>=1);
 assert.match(ctx.messages[firstWindow].text,/^(msg正文|答：msg正文)/);
 assert.ok(ctx.messages.slice(firstWindow).every(m=>!m.id.startsWith('summary:')));
 assert.equal(ctx.messages.length-firstWindow,40,'窗口整 40 条');
 assert.ok(ctx.messages.every(m=>!('rowid' in m)),'落库快照不携带 rowid');
 // 落库快照同形
 const stored=JSON.parse(db.prepare('SELECT items FROM tickets WHERE id=?').get(second.id).items);
 assert.deepEqual(stored,ctx.messages);
});

test('纪要与窗口或既有区间重叠时不重复生成、不重复注入；窗口滑过后纪要出现在窗口之前',async t=>{
 const contexts=[];
 const {c,db,dbPath}=await chatFixture(t,async ctx=>{
  if(ctx.text.startsWith('把同会话早期消息压缩'))return '纪要：不应重复生成。';
  contexts.push(ctx);
  return '答：'+ctx.text;
 });
 await finish(c,'dm:chief','msg',25);
 await until(()=>summaries(db).length>0); // 排空期间自然推进的纪要已在库
 // 预置一条覆盖 rowid 1..40 的纪要：此后溢出区（1..prior-40）全部被覆盖 → 不再生成新纪要；
 // 该纪要与当前窗口（11..50）重叠 → 暂不注入（区间重叠的纪要被剔除）。
 const firstId=c.getTask(db.prepare('SELECT id FROM tickets ORDER BY rowid LIMIT 1').get().id).id;
 const writer=new DatabaseSync(dbPath);
 writer.prepare('INSERT INTO chat_summaries(id,ticket_id,summary,created_at,room_id,covers) VALUES(?,?,?,?,?,?)')
  .run('summary-manual-1',firstId,'预置的整段纪要。',new Date().toISOString(),'dm:chief',JSON.stringify({roomId:'dm:chief',fromRowid:1,toRowid:40}));
 writer.close();
 const before=summaries(db).length;
 const t1=c.submit({roomId:'dm:chief',text:'重叠不生成',requestId:'chat-b-25'});
 await waitFor(c,t1.id,'completed');
 await sleep(150);
 assert.equal(summaries(db).length,before,'溢出已全部覆盖时不新增纪要');
 assert.ok(contexts.find(x=>x.text==='重叠不生成').messages.every(m=>m.id!=='summary:summary-manual-1'),'与窗口重叠的预置纪要暂不注入');
 // 继续对话到窗口滑过 rowid 40（第 40 个任务时窗口 = 41..80）：预置纪要作为最新一条先于窗口注入，
 // 且全程溢出始终被覆盖，不再新增任何纪要。
 await finish(c,'dm:chief','follow',15);
 const ctx=contexts.find(x=>x.text==='follow正文14');
 const summaryIds=ctx.messages.filter(m=>m.id.startsWith('summary:')).map(m=>m.id);
 assert.ok(summaryIds.length<=4,'注入纪要封顶 4 条');
 assert.equal(summaryIds.at(-1),'summary:summary-manual-1','窗口滑过后预置纪要出现在窗口之前');
 assert.match(ctx.messages.find(m=>m.id==='summary:summary-manual-1').text,/预置的整段纪要/);
 assert.equal(summaries(db).length,before,'全程没有新增纪要：溢出始终被覆盖');
 assert.equal(ctx.messages[ctx.messages.length-40].text,'msg正文20','纪要之后是窗口原文');
});
