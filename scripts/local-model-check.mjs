import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {randomBytes,createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {startServer} from '../src/server.mjs';
const baseUrl='http://127.0.0.1:19891/v1';
const actor={backend:'api',protocol:'chat',model:'Qwen3-0.6B',baseUrl,maxOutputTokens:512};
const bots=[
 {...actor,id:'chief',name:'总管',role:'只使用中文，回答简洁。',tools:[],primary:true},
 {...actor,id:'clerk',name:'文员',role:'You are an assistant that uses tools to create documents.',tools:['create_file']}
];
const dataDir=await mkdtemp(join(tmpdir(),'crewbot-qwen-'));
const token=randomBytes(32).toString('base64url');
const options={dataDir,bots,token,synthetic:false,allowedOrigins:[],pushSealed:async()=>false};
for(const name of ['CREWBOT_TOBS_HOME','CREWBOT_MEMORY_KEY'])delete process.env[name];
const headers={Authorization:'Bearer '+token,'content-type':'application/json'};
const result={started:new Date(),bots,elapsedMs:{}};
const begin=performance.now();
const mark=t=>Math.round(performance.now()-t);
result.serving=(await (await fetch(baseUrl+'/models')).json()).data.find(t=>t.id===actor.model);
assert.ok(result.serving);
let app=await startServer(options);
const api=async(path,body)=>{
 const response=await fetch(app.url+'/api/'+path,{method:body?'POST':'GET',headers,body:body&&JSON.stringify(body)});
 const row=await response.json();
 if(!response.ok)throw Error(path+' '+response.status+' '+row.error);
 return row;
};
const complete=async path=>{
 for(let i=0;i<1200;i++){
  const row=await api(path);
  if(!['running','queued'].includes(row.state))return row;
  await delay(100);
 }
 throw Error('timeout');
};
try {
 const group=await api('groups',{name:'月度例会',members:bots.map(t=>t.id)});
 result.group=group.id;
 const started=performance.now();
 const chat=await api('rooms/'+group.id+'/messages',{requestId:'chat-one',botId:'chief',text:'宿舍有5个人，每人都带来了2本书。一共有多少本书？'});
 const conversation=await complete('tasks/'+chat.id);
 result.chat={state:conversation.state,bot:conversation.botId,text:conversation.result,error:conversation.error};
 result.elapsedMs.chat=mark(started);
 console.log('chat',result.chat);
 assert.equal(conversation.state,'completed');
 assert.match(conversation.result,/10|十/);
 const room=await api('rooms/'+group.id);
 assert.equal(room.messages.length,2);
 assert.equal(room.messages.at(-1).botId,'chief');
 result.answerCount=room.messages.length-1;
 const request={requestId:'local-write-1',roomId:group.id,botId:'clerk',goal:'请新建文件 meeting.txt，内容是：周五下午三点，请到二楼会议室参加例会。'};
 const submitted=performance.now();
 const ticket=await api('work',request);
 result.submission=request;
 let latest=await complete('work/'+ticket.id);
 result.elapsedMs.beforeApproval=mark(submitted);
 result.before={id:latest.id,state:latest.state,result:latest.result,error:latest.error,call:latest.approval?.call};
 console.log('work',result.before);
 assert.equal(latest.state,'awaiting_approval');
 const {approvalId,argHash,call}=latest.approval;
 assert.equal(call.name,'create_file');
 assert.equal(call.args.path,'meeting.txt');
 assert.equal(call.args.content,'周五下午三点，请到二楼会议室参加例会。');
 await app.close();
 app=await startServer(options);
 const restored=await complete('work/'+ticket.id);
 assert.equal(restored.state,'awaiting_approval');
 assert.equal(restored.approval.approvalId,approvalId);
 assert.equal(restored.approval.argHash,argHash);
 result.restored=true;
 const approved=performance.now();
 await api('work/'+ticket.id+'/approval',{approvalId,argHash,allow:true});
 latest=await complete('work/'+ticket.id);
 result.elapsedMs.afterApproval=mark(approved);
 result.done={id:latest.id,state:latest.state,result:latest.result,error:latest.error,verification:latest.verification};
 console.log('done',result.done);
 assert.equal(latest.state,'completed');
 assert.equal(latest.verification.state,'artifact_verified');
 const file=await fetch(app.url+'/api/work/'+ticket.id+'/artifacts/meeting.txt',{headers});
 assert.equal(file.status,200);
 const content=await file.text();
 assert.equal(content,call.args.content);
 result.artifact={name:'meeting.txt',content,bytes:Buffer.byteLength(content),sha256:createHash('sha256').update(content).digest('hex')};
 assert.equal((await api('work',request)).id,ticket.id);
 assert.equal((await api('work')).tasks.length,1);
 result.deduped=true;
 result.metrics=await api('metrics');
 result.elapsedMs.total=mark(begin);
 result.passed=true;
 console.log('PASS',result.artifact,'elapsed ms',result.elapsedMs);
}finally {
 await app.close();
 const dest=join(dataDir,'check.json');
 await writeFile(dest,JSON.stringify(result,null,2)+'\n');
 console.log('result',dest);
}
