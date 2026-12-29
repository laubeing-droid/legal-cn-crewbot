import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {openCrew} from '../src/crew/runtime.mjs';
import {LEDGER_FILE} from '../src/ledger.mjs';

async function until(predicate){
  for(let i=0;i<500;i++){
    if(predicate())return;
    await wait(15);
  }
  assert.fail('等待超时 '+predicate);
}
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),'crewbot-reconnect-'));
  const reqs=[];
  const server=createServer(async(req,res)=>{
    let body='';
    for await(const data of req)body+=data;
    const {messages}=JSON.parse(body);
    reqs.push(messages);
    if(messages.some(m=>m.content==='不重复提交'))return res.destroy();
    res.setHeader('Connection','close');
    const message=messages.some(m=>m.role==='tool')?{role:'assistant',content:'已交付'}:
      {role:'assistant',content:null,tool_calls:[{id:'once',type:'function',function:{
        name:'create_file',arguments:JSON.stringify({path:'work.txt',content:'仅写一次'})}}]};
    res.end(JSON.stringify({choices:[{message,finish_reason:message.tool_calls?'tool_calls':'stop'}]}));
  });
  let port=0;
  const online=()=>new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));
  const offline=()=>new Promise(resolve=>server.close(resolve));
  await online();
  port=server.address().port;
  await mkdir(join(root,'clerk'));
  const bot={id:'clerk',name:'文员',backend:'api',protocol:'chat',model:'local',baseUrl:'http://127.0.0.1:'+port+'/v1',tools:['create_file','read_file']};
  const app=openCrew({root,dbPath:join(root,LEDGER_FILE),bots:[bot]});
  t.after(async()=>{await app.close();await offline();await rm(root,{recursive:true,force:true});});
  return {app,reqs,online,offline,root};
}
test('写入已批准时模型断网，重连沿用原单、已核验回执和同一次批准',async t=>{
  const {app,reqs,online,offline,root}=await fixture(t);
  const {id}=app.submit({requestId:'disconnect',botId:'clerk',goal:'交付工作记录',requireArtifact:true});
  await until(()=>app.get(id).state==='awaiting_approval');
  const {approvalId,argHash}=app.get(id).approval;
  await offline();
  app.approve(id,{approvalId,argHash,allow:true});
  const count=name=>app.events(id).filter(event=>event.event===name).length;
  await until(()=>count('model.disconnected')>0||app.get(id).state==='failed');
  assert.equal(count('model.disconnected'),1);
  assert.equal(await readFile(join(root,'clerk','work.txt'),'utf8'),'仅写一次');
  await online();
  await until(()=>app.get(id).state==='completed');
  assert.equal(reqs.length,2);
  assert.equal(count('approval.granted'),1);
  assert.equal(count('tool.call'),1);
  assert.equal(app.get(id).verification.verifiedArtifacts.length,1);
});
test('模型已收到请求后断开，无回执则冻结本轮，不能当成未连接重发',async t=>{
  const {app,reqs}=await fixture(t);
  const {id}=app.submit({requestId:'lost-receipt',botId:'clerk',goal:'不重复提交'});
  await until(()=>app.get(id).state==='failed');
  assert.equal(reqs.length,1);
  assert.match(app.get(id).error,/不会自动重试/);
  assert.equal(app.events(id).some(e=>e.event==='model.disconnected'),false);
});
test('等待连接时可停手，不在岗位恢复后再发出',async t=>{
  const {app,reqs,online,offline}=await fixture(t);
  await offline();
  const {id}=app.submit({requestId:'cancel',botId:'clerk',goal:'交付工作记录'});
  await until(()=>app.events(id).some(e=>e.event==='model.disconnected'));
  app.stop(id);
  await online();
  await wait(1100);
  assert.equal(reqs.length,0);
  assert.equal(app.get(id).state,'failed');
  assert.match(app.get(id).error,/已停在持久化断点/);
});
