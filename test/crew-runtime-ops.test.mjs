import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,mkdir,rm,writeFile,readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {openCrew} from '../src/crew/runtime.mjs';
import {useTool,sha256} from '../src/crew/workspace.mjs';

const chief={id:'chief',name:'合成岗位',backend:'synthetic',tools:['create_file','read_file']};
const bots=[chief,{...chief,id:'assistant'}];
const submit=(c,requestId,botId='chief')=>c.submit({botId,goal:'合成任务',requestId});
const call=(id,name,path,content)=>({id,name,args:content===undefined?{path}:{path,content}});
const decision=(approval,allow=true)=>({approvalId:approval.approvalId,argHash:approval.argHash,allow});
const until=async(predicate)=>{
 for(let i=0;i<150;i++){const x=predicate();if(x)return x;await sleep(4);}
 throw new Error('未达到预期状态');
};
const state=(c,id,value)=>until(()=>{const r=c.get(id);return r.state===value&&r;});
async function fixture(t,opts={}){
 const root=await mkdtemp(join(tmpdir(),'crew-runtime-'));
 const dbPath=join(root,'test.sqlite');
 const apps=[];
 t.after(async()=>{for(const a of apps)await a.close();await rm(root,{recursive:true,force:true});});
 const boot=(over={})=>{const c=openCrew({dbPath,root,bots,...opts,...over});apps.push(c);return c;};
 return {root,dbPath,boot};
}
function checkChain(events){
 let prev='0'.repeat(64),seq=0;
 for(const {hash,...entry} of events){
  assert.equal(entry.prev,prev);
  assert.ok(entry.seq>seq);
  assert.equal(sha256(JSON.stringify(entry)),hash);
  prev=hash;seq=entry.seq;
 }
}

test('queued stop persists across reopen, resume is explicit; per-job chain survives interleaving',async t=>{
 let invoked=0;
 const {boot}=await fixture(t,{model:async()=>{invoked++;return {text:'文本回答'};}});
 let c=boot();const a=submit(c,'a'), b=submit(c,'b','assistant');
 assert.equal(c.stop(a.id).state,'failed');
 await state(c,b.id,'completed');assert.equal(invoked,1);
 await c.close();c=boot();
 assert.equal(c.get(a.id).state,'failed');
 assert.throws(()=>c.resume(a.id),{status:400});
 assert.equal(c.resume(a.id,{confirm:true}).state,'queued');
 const done=await state(c,a.id,'completed');
 assert.equal(done.verification.state,'response_only');
 assert.equal(invoked,2);
 checkChain(c.events(a.id));checkChain(c.events(b.id));
});

test('active model stop discards late ignored-abort output and resumes at exact checkpoint',async t=>{
 let firstStarted=false,release,invoked=0;
 const {boot}=await fixture(t,{model:({items,previousResponseId})=>{
  assert.deepEqual(items,[{kind:'goal',text:'合成任务'}]);assert.equal(previousResponseId,null);
  if(++invoked===1){firstStarted=true;return new Promise(resolve=>{release=resolve;});}
  return {text:'有效的第二回合'};
 }});
 const c=boot(),a=submit(c,'read-safe');
 await until(()=>firstStarted);assert.equal(c.stop(a.id).state,'running');
 await state(c,a.id,'failed');
 release({text:'过期结果'});
 c.resume(a.id,{confirm:true});
 assert.equal((await state(c,a.id,'completed')).result,'有效的第二回合');
 assert.equal(c.get(a.id).step,1);assert.equal(invoked,2);
});

test('approved write in flight: stop waits for artifact read-back; resume never repeats write',async t=>{
 let writeCount=0,entered=false,finish;
 const plan=async({items})=>{
  if(items.length===1)return {responseId:'one',call:call('w1','create_file','report.txt','合成实物')};
  assert.equal(items.at(-1).output.verified,true);
  return {text:'完成并读回'};
 };
 const {boot,root}=await fixture(t,{model:plan,tool:async options=>{
  writeCount++;entered=true;await new Promise(resolve=>{finish=resolve;});
  return useTool(options);
 }});
 let c=boot();const a=submit(c,'write-brake');
 const awaiting=await state(c,a.id,'awaiting_approval');
 c.approve(a.id,decision(awaiting.approval));
 await until(()=>entered);assert.equal(c.stop(a.id).state,'running');
 assert.throws(()=>c.resume(a.id,{confirm:true}),{status:409});
 finish();await state(c,a.id,'failed');await c.close();c=boot();
 assert.equal(await readFile(join(root,'chief','report.txt'),'utf8'),'合成实物');
 assert.equal(c.get(a.id).verification.verifiedArtifacts[0].path,'report.txt');
 c.resume(a.id,{confirm:true});
 assert.equal((await state(c,a.id,'completed')).verification.state,'artifact_verified');
 assert.equal(writeCount,1);
});

test('write without verifiable receipt: interrupted and no repeat after reopening',async t=>{
 let writes=0;
 const {boot,root}=await fixture(t,{model:async()=>({call:call('w','create_file','result.txt','不再执行')}),
  tool:async opts=>{writes++;await useTool(opts);throw new Error('crashed after write');}});
 let c=boot();const a=submit(c,'uncertain');
 c.approve(a.id,decision((await state(c,a.id,'awaiting_approval')).approval));
 assert.equal((await state(c,a.id,'blocked')).verification.state,'mutation_uncertain');
 await c.close();c=boot();
 assert.throws(()=>c.resume(a.id,{confirm:true}),{status:409});
 await sleep(20);assert.equal(writes,1);
 assert.equal(await readFile(join(root,'chief','result.txt'),'utf8'),'不再执行');
 assert.ok(c.events(a.id).some(e=>e.event==='tool.uncertain'));
});

test('identical arguments for a second call do not inherit approval, even after restart',async t=>{
 let writes=0;
 const {boot}=await fixture(t,{model:async({items})=>({call:call(items.length===1?'first':'second','create_file','report.txt','同一内容')}),
  tool:async opts=>{writes++;return useTool(opts);}});
 let c=boot();const a=submit(c,'stale');
 const first=(await state(c,a.id,'awaiting_approval')).approval;
 c.approve(a.id,decision(first));
 const second=await until(()=>{const p=c.get(a.id).approval;return p&&p.approvalId!==first.approvalId&&p;});
 assert.equal(first.argHash,second.argHash);
 await c.close();c=boot();
 assert.equal(c.get(a.id).approval.approvalId,second.approvalId);
 assert.throws(()=>c.approve(a.id,decision(first)),{status:409});
 assert.throws(()=>c.approve(a.id,{argHash:second.argHash,allow:true}),{status:400});
 assert.equal(c.stop(a.id).state,'failed');
 assert.throws(()=>c.resume(a.id,{confirm:true}),{status:409});
 assert.equal(writes,1);
});

test('read timeouts are bounded; roster edits block original configuration',async t=>{
 const {boot,root}=await fixture(t,{toolTimeoutMs:25,model:async({items})=>items.length===1
  ?{call:call('r','read_file','source.txt')}:{text:'仅合成答复'},tool:()=>new Promise(()=>{})});
 await mkdir(join(root,'chief'));await writeFile(join(root,'chief','source.txt'),'被超时读取的合成文件','utf8');
 const c=boot();
 const a=submit(c,'read-timeout');
 assert.equal((await state(c,a.id,'completed')).verification.state,'tool_errors');
 const b=submit(c,'old-profile');
 c.replaceRoster([{...chief,maxOutputTokens:999}]);
 await state(c,b.id,'blocked');
});

test('停手随即关机也不重排，手动续办保留原单',async t=>{
 let calls=0;
 const {boot}=await fixture(t,{model:async()=>++calls===1?new Promise(()=>{}):{text:'本人续办'}});
 let c=boot();
 const {id}=submit(c,'shutdown-while-pausing');
 await until(()=>calls===1);
 c.stop(id);
 await c.close();
 c=boot();
 assert.equal(c.get(id).state,'failed');
 assert.equal(c.get(id).plan.at(-1).state,'blocked');
 assert.equal(calls,1);
 assert.equal(c.findRequest('shutdown-while-pausing').id,id);
 c.resume(id,{confirm:true});
 assert.equal((await state(c,id,'completed')).result,'本人续办');
 assert.equal(calls,2);
 checkChain(c.events(id));
});
