import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,readFile,lstat,mkdir,symlink,writeFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {setTimeout as sleep} from 'node:timers/promises';
import {startServer} from '../src/server.mjs';
import {useTool,describeCall,sha256} from '../src/crew/workspace.mjs';
import {nextModel} from '../src/crew/model.mjs';

const token='synthetic-test-owner-token';
const auth={Authorization:'Bearer '+token};
async function onceReady(examine){
 for(let i=0;i<200;i++){const v=await examine();if(v)return v;await sleep(10);}
 throw Error('等待合成断点超时');
}
test('CrewBot: HTTP 交办、真实 Responses 协议、重启读回审批、落盘、回灌以及事件链',async t=>{
 const data=await mkdtemp(join(tmpdir(),'crewbot-work-'));
 const received=[];
 const provider=createServer(async(req,res)=>{
  const bufs=[];for await(const b of req)bufs.push(b);
  const body=JSON.parse(Buffer.concat(bufs));received.push([req.url,body]);
  let output;
  if(body.previous_response_id){
   output=[{type:'message',content:[{type:'output_text',text:'已取得工具回执，交付文件为 report.txt。'}]}];
  }else{
   output=[{type:'function_call',call_id:'call_write',name:'create_file',arguments:JSON.stringify({path:'report.txt',content:'合成工作结果。'})}];
  }
  const response={status:'completed',id:'resp_'+received.length,output,usage:{input_tokens:23,output_tokens:8}};
  res.writeHead(200,{'Content-Type':'text/event-stream'}).end('event: response.completed\ndata: '+JSON.stringify({type:'response.completed',response})+'\n\n');
 });
 await new Promise(r=>provider.listen(0,'127.0.0.1',r));
 const bots=[{id:'chief',name:'Atlas',role:'规划者',backend:'api',protocol:'responses',model:'mock',tools:['create_file'],baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1',store:true,stream:true}];
 let app;
 t.after(async()=>{await app?.close();await new Promise(r=>provider.close(r));await rm(data,{recursive:true,force:true});});
 const start=async()=>{app=await startServer({dataDir:data,token,bots});};
 await start();
 const call=async(path,body,headers=auth)=>fetch(app.url+path,{headers:{...headers,...(body?{'content-type':'application/json'}:{})},
  ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
 assert.equal((await call('/api/work',null,{})).status,401);
 assert.match(await(await call('/work')).text(),/CrewBot/);
 const request={botId:'chief',goal:'写合成报告',requestId:randomUUID()};
 const submitted=await(await call('/api/work',request)).json();
 const duplicate=await(await call('/api/work',request)).json();
 assert.equal(duplicate.id,submitted.id);
 const path='/api/work/'+submitted.id;
 const out=join(data,'crewbot-workspaces','chief','report.txt');
 const get=async()=>await(await call(path)).json();
 const pending=await onceReady(async()=>{const i=await get();return i.state==='awaiting_approval'&&i;});
 await assert.rejects(lstat(out),{code:'ENOENT'});
 assert.equal(received.length,1);
 await app.close();await start();
 const reopened=await get();
 assert.equal(reopened.approval.argHash,pending.approval.argHash);
 assert.equal((await call(path+'/approval',{allow:true,approvalId:pending.approval.approvalId,argHash:'0'.repeat(64)})).status,409);
 await assert.rejects(lstat(out),{code:'ENOENT'});
 assert.equal((await call(path+'/approval',{allow:true,approvalId:pending.approval.approvalId,argHash:pending.approval.argHash})).status,200);
 const done=await onceReady(async()=>{const i=await get();return i.state==='completed'&&i;});
 assert.match(done.result,/report\.txt/u);
 assert.equal(await readFile(out,'utf8'),'合成工作结果。');
 assert.equal(received.length,2);
 assert.equal(received[0][0],'/v1/responses');
 assert.equal(received[0][1].store,true);
 assert.equal(received[1][1].previous_response_id,'resp_1');
 assert.equal(received[1][1].input[0].type,'function_call_output');
 assert.equal(JSON.parse(received[1][1].input[0].output).created,true);
 const log=(await(await call(path+'/events')).text()).trim().split('\n').map(JSON.parse);
 assert.ok(log.some(e=>e.event==='approval.granted'&&e.payload.by==='local_owner'));
 assert.ok(log.some(e=>e.event==='tool.call'&&e.payload.inputHash===pending.approval.argHash));
 assert.ok(log.some(e=>e.event==='tool.result'&&e.payload.output.created));
 assert.equal(log.at(-1).event,'task.completed');
 let chain='0'.repeat(64);
 for(const {hash,...row} of log){assert.equal(row.prev,chain);assert.equal(sha256(JSON.stringify(row)),hash);chain=hash;}
 const deny=await(await call('/api/work',{...request,requestId:randomUUID()})).json();
 const p=await onceReady(async()=>{const x=await(await call('/api/work/'+deny.id)).json();return x.approval&&x;});
 assert.equal((await(await call('/api/work/'+deny.id+'/approval',{allow:false,approvalId:p.approval.approvalId,argHash:p.approval.argHash})).json()).state,'denied');
 assert.equal(received.length,3);
});

test('工作区拒绝绝对路径、越界、读链接与覆盖，不受模型描述影响',async t=>{
 const root=await mkdtemp(join(tmpdir(),'crewbot-guard-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const botId='alpha';await mkdir(join(root,botId));
 const job=(name,path,content)=>({id:'test',name,args:content===undefined?{path}:{path,content}});
 for(const p of ['../outside','C:/root','/secret','sub/../../a','data.txt:stream','con.txt']){
  assert.throws(()=>describeCall(job('read_file',p)));
 }
 await writeFile(join(root,'outside.txt'),'不应读到');
 if(process.platform!=='win32'){
  await symlink(join(root,'outside.txt'),join(root,botId,'link.txt'));
  await assert.rejects(useTool({root,botId,call:job('read_file','link.txt')}));
 }
 const call=job('create_file','output.txt','不覆盖');
 await assert.rejects(useTool({root,botId,call}));
 const approval=describeCall(call).argHash;
 assert.equal((await useTool({root,botId,call,approvedHash:approval})).created,true);
 await assert.rejects(useTool({root,botId,call,approvedHash:approval}));
 assert.equal(await readFile(join(root,botId,'output.txt'),'utf8'),'不覆盖');
});

test('显式 Chat Completions 兼容、无自动重试；Responses 默认不远端存储',async()=>{
 const bot={id:'q',name:'Q',protocol:'chat',tools:['read_file'],baseUrl:'https://mock.invalid/v1',model:'compat'};
 let calls=0;
 const result=await nextModel({bot,items:[{kind:'goal',text:'hello'}],fetchImpl:async(url,req)=>{
  calls++;
  assert.match(String(url),/\/v1\/chat\/completions$/);
  assert.equal(JSON.parse(req.body).tools[0].function.name,'read_file');
  return Response.json({choices:[{finish_reason:'stop',message:{content:'ok'}}]});
 }});
 assert.equal(result.text,'ok');assert.equal(calls,1);
 let checked=false;
 await assert.rejects(nextModel({bot:{...bot,protocol:'responses'},items:[{kind:'goal',text:'Hi'}],fetchImpl:async(url,req)=>{
  checked=true;assert.equal(JSON.parse(req.body).store,false);assert.equal(req.redirect,'manual');
  return Response.json({}, {status:429});
 }}),/429/);
 assert.equal(checked,true);
});
