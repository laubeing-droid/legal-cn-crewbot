import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,randomBytes} from 'node:crypto';
import {setTimeout as nap} from 'node:timers/promises';
import {startServer} from '../src/server.mjs';

const token='crewbot-synthetic-long-token';
const bots=[
 {id:'a7',name:'名可自定',backend:'api',primary:true},
 {id:'x9',name:'完全无固定岗位',backend:'api'},
];
async function setup(t,options={}){
 const data=await mkdtemp(join(tmpdir(),'crewbot-col-'));
 let s;
 async function restart(){await s?.close();s=await startServer({dataDir:data,token,bots,...options});}
 await restart();
 t.after(async()=>{await s?.close();await rm(data,{force:true,recursive:true});});
 async function req(path,body){
  const r=await fetch(s.url+path,{headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},
  ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
  return [r.status,await r.json()];
 }
 return {data,req,restart,url:()=>s.url,close:async()=>{await s.close();}};
}
test('API 管理新岗位，以随机 ID 和配置路由，热更新持久化且没有固定岗位',async t=>{
 const f=await setup(t,{run:async({bot})=>'已接办：'+bot.id});
 assert.equal((await f.req('/api/bots'))[1].revision,0);
 const update={revision:0,bot:{id:'team_z28',name:'用户自己命名',backend:'api',primary:true,tools:['read_file'],role:'实际岗位自定'}};
 const [n,config]=await f.req('/api/bots',update);
 assert.equal(n,200);assert.equal(config.revision,1);
 assert.equal((await f.req('/api/bots',update))[0],409);
 assert.equal((await f.req('/api/bots',{revision:1,bot:{id:'team_z28',apiKey:'not-admitted'}}))[0],400);
 await f.restart();
 const [,s]=await f.req('/api/state');assert.equal(s.bots.find(b=>b.primary).id,'team_z28');
 const [,group]=await f.req('/api/groups',{name:'无固定角色群',members:['a7','team_z28']});
 const [,task]=await f.req('/api/rooms/'+encodeURIComponent(group.id)+'/messages',{requestId:randomUUID(),text:'不用点名'});
 assert.equal(task.botId,'team_z28');
});
test('协作 Router 原线程子任务顺序投递；重启后最终回执只保留一个',async t=>{
 const calls=[];
 const f=await setup(t,{crewModel:async({bot,items})=>{calls.push({id:bot.id,text:items[0].text});return {text:'fixture result '+bot.id};}});
 const [,room]=await f.req('/api/groups',{name:'交接群',members:['a7','x9']});
 assert.equal((await f.req('/api/work',{botId:'x9',roomId:'dm:a7',goal:'无权交给其他人',requestId:randomUUID()}))[0],400);
 const b={roomId:room.id,requestId:randomUUID(),steps:[{botId:'a7',instruction:'只做核对'},{botId:'x9',instruction:'接着审查'}]};
 const [n,start]=await f.req('/api/team',b);assert.equal(n,202);
 let final;
 for(let i=0;i<70&&!final;i++){await nap(40);final=(await f.req('/api/team/'+start.id))[1].final;}
 assert.ok(final);assert.equal(final.status,'completed');assert.equal(final.threadId,room.id);assert.equal(final.sender,'router');
 // A7：约定步骤全部完成后，承办岗位（最后一步的岗位）在同群自动追问一次（team.mjs followUp）。
 for(let i=0;i<70&&calls.length<3;i++)await nap(40);
 assert.deepEqual(calls.map(c=>c.id),['a7','x9','x9']);
 assert.match(calls[1].text,/fixture result a7/);
 assert.match(calls[2].text,/讨论/u);
 const [,related]=await f.req('/api/work?room='+encodeURIComponent(room.id));assert.equal(related.tasks.length,3);
 const [,privateRoom]=await f.req('/api/work?room=dm%3Aa7');assert.equal(privateRoom.tasks.length,0);
 await f.restart();
 assert.deepEqual((await f.req('/api/team',b))[1].final,final);
 assert.equal(calls.length,3);
});
test('记忆按 Bot 加密，只有明确允许供模型参考时才召回，不把记忆明文写进任务库',async t=>{
 const calls=[];
 const f=await setup(t,{memoryKey:randomBytes(32).toString('base64url'),crewModel:async({bot,items})=>{calls.push({id:bot.id,text:items[0].text});return {text:'普通合成回执'};}});
 for(const [text,flag] of [['pinned-synthetic-char-641',true],['local-only-char-642',false]]){
  const q=await f.req('/api/memory/a7',{kind:'project_fact',text,source:'owner-synthetic-source',sendToModel:flag});
  assert.equal(q[0],201);
 }
 assert.equal((await f.req('/api/memory/x9'))[1].entries.length,0);
 await f.restart();
 assert.equal((await f.req('/api/memory/a7'))[1].entries.length,2);
 const [,task]=await f.req('/api/work',{botId:'a7',goal:'只做合成任务',requestId:randomUUID()});
 for(let i=0; i<50 && (await f.req('/api/work/'+task.id))[1].state!=='completed';i++)await nap(15);
 assert.equal((await f.req('/api/work/'+task.id))[1].state,'completed');
 assert.match(calls[0].text,/pinned-synthetic-char-641/);
 assert.doesNotMatch(calls[0].text,/local-only-char-642/);
 await f.close();
 const raw=(await readFile(join(f.data,'pangdun.sqlite'))).toString('utf8');
 assert.doesNotMatch(raw,/pinned-synthetic-char-641|local-only-char-642|owner-synthetic-source/);
});

test('启用 Linux 隔离后，经应用入口的文件读取有实物但日志不泄漏原文',{skip:process.platform!=='linux'||process.arch!=='x64'},async t=>{
 const c=await import('node:fs/promises');
 try{await c.access('/usr/bin/bwrap');}catch{t.skip('需要真实 bubblewrap');return;}
 let tally=0;
 const f=await setup(t,{isolatedReads:true,crewModel:async({items})=>{
  if(tally++===0)return {call:{id:'r1',name:'read_file',args:{path:'evidence.txt'}}};
  assert.equal(items.at(-1).output.content,'fixture content not to appear in audit');
  return {text:'已复读合成材料'};
 }});
 await c.mkdir(join(f.data,'crewbot-workspaces','a7'));
 await c.writeFile(join(f.data,'crewbot-workspaces','a7','evidence.txt'),'fixture content not to appear in audit');
 assert.equal((await f.req('/api/bots',{revision:0,bot:{id:'a7',tools:['read_file']}}))[0],200);
 const [,task]=await f.req('/api/work',{botId:'a7',goal:'读合成材料',requestId:randomUUID()});
 let result;
 for(let i=0;i<90;i++){result=(await f.req('/api/work/'+task.id))[1];if(['completed','blocked','interrupted'].includes(result.state))break;await nap(17);}
 assert.equal(result.state,'completed');assert.equal(result.verification.state,'read_receipts');
 const {DatabaseSync}=await import('node:sqlite');
 const db=new DatabaseSync(join(f.data,'pangdun.sqlite'),{readOnly:true});
 try{
  const log=db.prepare("SELECT event,payload FROM crew_events WHERE task_id=? ORDER BY seq").all(task.id);
  assert.ok(log.some(x=>x.event==='tool.result'));
  assert.doesNotMatch(JSON.stringify(log),/fixture content not to appear in audit/u);
 }finally{db.close();}
 // Actual binding read-only/no socket is checked by separate kernel probe as well.
});

test('PIT-10 群工单只召回当前群获授权的笔记，私人笔记不混入',async t=>{
 const calls=[];
 const f=await setup(t,{memoryKey:randomBytes(32).toString('base64url'),crewModel:async({items})=>{
  calls.push(items[0].text);return {text:'已完成'};
 }});
 const [,room]=await f.req('/api/groups',{name:'验收群',members:['a7','x9']});
 const note={kind:'project_fact',source:'本人',sendToModel:true};
 assert.equal((await f.req('/api/memory/a7',{...note,text:'私人记录'}))[0],201);
 const path='/api/memory/group/'+encodeURIComponent(room.id);
 for(const [text,sendToModel] of [['群共享',true],['仅保存',false]]){
  assert.equal((await f.req(path,{...note,botId:'x9',text,sendToModel}))[0],201);
 }
 await f.restart();
 for(const roomId of [room.id,'dm:a7']){
  const [code,task]=await f.req('/api/work',{roomId,botId:'a7',requestId:randomUUID(),goal:'核对'});
  assert.equal(code,202);
  for(let i=0;i<100&&(await f.req('/api/work/'+task.id))[1].state!=='completed';i++)await nap(20);
 }
 assert.equal(calls.length,2);
 assert.match(calls[0],/群共享/);
 assert.doesNotMatch(calls[0],/私人记录|仅保存/);
 assert.match(calls[1],/私人记录/);
 assert.doesNotMatch(calls[1],/群共享/);
});

test('本人纠错保留加密版本链，拒绝跨岗位和旧版本覆盖，撤销授权后不再召回',async t=>{
 const calls=[];
 const f=await setup(t,{memoryKey:randomBytes(32).toString('base64url'),crewModel:async({items})=>{
  calls.push(items[0].text);return {text:'核验完成'};
 }});
 const [,note]=await f.req('/api/memory/a7',{kind:'project_fact',text:'旧结论甲',source:'来源甲',sendToModel:true});
 const path='/api/memory/a7/'+note.id;
 const change={version:note.version,text:'更正乙',source:'复查乙',sendToModel:false};
 assert.equal((await f.req(path.replace('a7/','x9/')+'/correct',change))[0],404);
 assert.equal((await f.req(path+'/correct',change))[1].version,2);
 assert.equal((await f.req(path+'/correct',change))[0],409);
 await f.restart();
 const [,history]=await f.req(path+'/history');
 assert.deepEqual(history.entries.map(e=>[e.version,e.author,e.text]),[[2,'owner','更正乙'],[1,'owner','旧结论甲']]);
 assert.equal((await f.req('/api/memory/a7'))[1].entries[0].sendToModel,false);
 await f.req('/api/work',{botId:'a7',requestId:randomUUID(),goal:'核对'});
 for(let i=0;i<100&&!calls.length;i++)await nap(20);
 assert.deepEqual(calls,['核对']);
 await f.close();
 assert.doesNotMatch(String(await readFile(join(f.data,'pangdun.sqlite'))),/旧结论甲|更正乙|复查乙/);
});

test('PIT-12 通过 HTTP 暂存并随消息提交附件，跨重启下载逐字节一致',async t=>{
 const f=await setup(t,{run:async()=> '已收到'});
 const bytes=randomBytes(2100000);
 const [code,stage]=await f.req('/api/attachments/stage',{name:'文件.bin',dataBase64:bytes.toString('base64')});
 assert.equal(code,201);
 const message={text:'请收件',attachments:[stage.stagedId],requestId:randomUUID()};
 const route='/api/rooms/dm%3Aa7';
 const [status,task]=await f.req(route+'/messages',message);
 assert.equal(status,202);
 await f.restart();
 assert.equal((await f.req(route+'/messages',message))[1].id,task.id);
 const [file]=(await f.req(route))[1].messages[0].attachments;
 const url=f.url()+'/api/attachments/'+file.path;
 assert.equal((await fetch(url)).status,401);
 const result=await fetch(url,{headers:{Authorization:'Bearer '+token}});
 assert.equal(result.status,200);
 assert.deepEqual(Buffer.from(await result.arrayBuffer()),bytes);
});

test('T2 一句话安排例程须审批，提交后仍暂停，重启同号不重复',async t=>{
 const f=await setup(t,{bots:[{...bots[0],tools:['create_routine'],auto_run:true}],
  crewModel:async({items})=>items.at(-1).kind==='result'?{text:'已创建，待开启'}:
   {call:{id:'plan1',name:'create_routine',args:{title:'日报',goal:'汇总进度',intervalMinutes:1440}}}});
 const input={botId:'a7',requestId:randomUUID(),goal:'每天汇总进度'};
 const [,job]=await f.req('/api/work',input);
 let approval;
 for(let i=0;i<80&&!approval;i++){await nap(20);approval=(await f.req('/api/work/'+job.id))[1].approval;}
 assert.ok(approval);
 assert.deepEqual((await f.req('/api/routines'))[1].routines,[]);
 const {approvalId,argHash}=approval;
 const [code]=await f.req('/api/work/'+job.id+'/approval',{approvalId,argHash,allow:true});
 assert.equal(code,200);
 for(let i=0;i<80&&(await f.req('/api/work/'+job.id))[1].state!=='completed';i++)await nap(20);
 await f.restart();
 assert.equal((await f.req('/api/work',input))[1].id,job.id);
 const rows=(await f.req('/api/routines'))[1].routines;
 assert.deepEqual(rows.map(r=>[r.title,r.intervalMinutes,r.botId,r.enabled]),[['日报',1440,'a7',false]]);
});

test('停用语音、删除后重启，新岗位不能继承已删除同事的历史和记忆',async t=>{
 const f=await setup(t);
 let revision=0;
 const update=bot=>f.req('/api/bots',{revision:revision++,bot});
 assert.equal((await update({id:'x9',voice:{provider:'doubao-realtime'}}))[0],200);
 const [code,data]=await update({id:'x9',voice:null});
 assert.equal(code,200);
 assert.equal(data.bots.find(b=>b.id==='x9').voice,undefined);
 assert.equal((await update({id:'x9',deleted:true}))[0],200);
 await f.restart();
 assert.equal((await update({id:'x9',name:'另一位同事'}))[0],409);
 assert.equal((await f.req('/api/bots',{revision:3,bot:{id:'x10',name:'另一位同事'}}))[0],200);
});
