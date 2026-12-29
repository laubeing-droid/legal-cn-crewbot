import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {LEDGER_FILE, openLedger, TICKETS_DDL} from '../src/ledger.mjs';
import {openCrew} from '../src/crew/runtime.mjs';
import {sha256, useTool} from '../src/crew/workspace.mjs';
import {nextModel} from '../src/crew/model.mjs';

const bot={id:'writer',name:'文员',backend:'api',tools:['read_file','create_file','edit_file']};
const job={botId:bot.id,requestId:'same-ticket',goal:'交付报告',requireArtifact:true};
const file={path:'report.txt',content:'会议记录\n'};
const write=name=>({call:{id:'save',name,args:file}});
async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'crew-artifact-'));
  const dbPath=join(root,LEDGER_FILE);
  const apps=[];
  t.after(async()=>{for(const app of apps)await app.close();await rm(root,{recursive:true,force:true});});
  await mkdir(join(root,bot.id));
  const start=options=>{
    const app=openCrew({dbPath,root,bots:[bot],...options});
    apps.push(app);
    return app;
  };
  return {root,dbPath,start,path:join(root,bot.id,file.path)};
}
async function state(app,id,expected){
  for(let i=0;i<300;i++){
    const row=app.get(id);
    if(row.state===expected)return row;
    await wait(10);
  }
  assert.fail('expected '+expected+', got '+JSON.stringify(app.get(id)));
}
async function allow(app,id){
  const {approval:{approvalId,argHash}}=await state(app,id,'awaiting_approval');
  app.approve(id,{approvalId,argHash,allow:true});
}

test('旧账本默认只需文字回执，独立插件与主服务重开均幂等',async t=>{
  const {root,dbPath,start}=await fixture(t);
  const old=new DatabaseSync(dbPath);
  old.exec(TICKETS_DDL);
  old.exec('ALTER TABLE tickets DROP COLUMN require_artifact');
  old.prepare("INSERT INTO tickets(id,request_id,kind,bot_id,goal,state,items,created_at,updated_at) VALUES('old',?,'work',?,?,'completed','[]','now','now')")
    .run(job.requestId,bot.id,job.goal);
  old.close();
  const c=start({model:async()=>({text:'收到'})});
  assert.equal(c.get('old').requireArtifact,false);
  assert.equal(c.submit({...job,requireArtifact:undefined}).id,'old');
  assert.throws(()=>c.submit(job),{status:409});
  assert.throws(()=>c.submit({...job,requireArtifact:'true'}),{status:400});
  const plain=c.submit({botId:bot.id,requestId:'other',goal:'打招呼'});
  assert.equal((await state(c,plain.id,'completed')).verification.state,'response_only');
  await c.close();
  await openLedger({dataDir:root});
  const next=start({bots:[{...bot,tools:['read_file']}]});
  assert.equal(next.get('old').requireArtifact,false);
  assert.throws(()=>next.submit({...job,requestId:'read-only'}),{status:400});
});

test('口头声称写入只补问一次，缺件阻塞，重启后同号续作并经审批交付',async t=>{
  const {start,path}=await fixture(t);
  const prompts=[];
  let app=start({model:async({items})=>{
    prompts.push(items[0].text);
    return {text:'已写入',usage:{input:8,output:3}};
  }});
  const {id}=app.submit(job);
  const blocked=await state(app,id,'blocked');
  assert.equal(blocked.blockReason,'artifact_missing');
  assert.equal(blocked.result,null);
  assert.equal(blocked.step,2);
  assert.equal(prompts.length,2);
  assert.match(prompts[1],/上次回复没有文件写入回执/);
  assert.equal(app.events(id).filter(e=>e.event==='model.responded').length,2);
  assert.equal(app.recent()[0].requireArtifact,true);
  assert.equal(app.submit(job).id,id);
  assert.throws(()=>app.submit({...job,requireArtifact:false}),{status:409});
  await app.close();
  let calls=0;
  app=start({model:async()=>++calls===1?write('create_file'):{text:'请查收'}});
  assert.equal(app.submit(job).state,'blocked');
  assert.throws(()=>app.resume(id),{status:400});
  app.resume(id,{confirm:true});
  await allow(app,id);
  const done=await state(app,id,'completed');
  assert.equal(done.result,'请查收');
  assert.equal(done.verification.verifiedArtifacts[0].sha256,sha256(file.content));
  assert.equal(await readFile(path,'utf8'),file.content);
  assert.equal(calls,2);
  assert.equal(app.events(id).filter(e=>e.event==='artifact.reminded').length,1);
});

test('补问途中重启，按原断点补完该轮，仍缺文件不继续循环',async t=>{
  const {start}=await fixture(t);
  let called=0;
  let app=start({model:async()=>++called===1?{text:'写完了'}:new Promise(()=>{})});
  const {id}=app.submit(job);
  for(let i=0;i<100&&called<2;i++)await wait(10);
  assert.equal(called,2);
  await app.close();
  let after=0;
  app=start({model:async()=>{after++;return {text:'写好了'};}});
  assert.equal((await state(app,id,'blocked')).blockReason,'artifact_missing');
  assert.equal(after,1);
  assert.equal(app.get(id).step,2);
});

test('伪造的编辑回执不得交卷，结果不明的写入禁止重放',async t=>{
  const {start,path}=await fixture(t);
  await writeFile(path,'初稿');
  const app=start({model:async()=>write('edit_file'),tool:async()=>({
    edited:true,verified:true,path:file.path,bytes:Buffer.byteLength(file.content),sha256:sha256(file.content)
  })});
  const {id}=app.submit(job);
  await allow(app,id);
  assert.equal((await state(app,id,'blocked')).blockReason,'mutation_uncertain');
  assert.throws(()=>app.resume(id,{confirm:true}),{status:409});
  assert.equal(await readFile(path,'utf8'),'初稿');
});

test('文件交付前被改动，恢复原文后只重验文件，不再调用模型或写入',async t=>{
  const {start,path}=await fixture(t);
  await writeFile(path,'初稿');
  let writes=0,turns=0;
  const ops={
    model:async()=>{
      if(++turns===1)return write('edit_file');
      await writeFile(path,'其他程序重新写入');
      return {text:'编辑完成'};
    },
    tool:async opts=>{writes++;return useTool(opts);}
  };
  let app=start(ops);
  const {id}=app.submit(job);
  await allow(app,id);
  const blocked=await state(app,id,'blocked');
  assert.equal(blocked.blockReason,'artifact_changed');
  assert.equal(blocked.result,null);
  await app.close();
  app=start(ops);
  await writeFile(path,file.content);
  app.resume(id,{confirm:true});
  assert.equal((await state(app,id,'completed')).result,'编辑完成');
  assert.equal(writes,1);
  assert.equal(turns,2);
});

test('存储型 Responses 补问仍使用原工具锚点，读取旧文件不算交付',async t=>{
  const {start,path}=await fixture(t);
  await writeFile(path,'旧文件');
  const inputs=[];
  const app=start({bots:[{...bot,baseUrl:'http://localhost/v1',model:'local',protocol:'responses',store:true}],
    model:params=>nextModel({...params,fetchImpl:async(_,options)=>{
      inputs.push(JSON.parse(options.body));
      const output=inputs.length===1
        ? {type:'function_call',name:'read_file',call_id:'lookup',arguments:JSON.stringify({path:file.path})}
        : {type:'message',content:[{type:'output_text',text:'已完成'}]};
      return Response.json({status:'completed',id:'turn-'+inputs.length,output:[output]});
    }})});
  const {id}=app.submit(job);
  assert.equal((await state(app,id,'blocked')).blockReason,'artifact_missing');
  assert.equal(inputs.length,3);
  assert.equal(inputs[1].previous_response_id,'turn-1');
  assert.equal(inputs[2].previous_response_id,'turn-1');
  assert.match(inputs[2].instructions,/上次回复没有文件写入回执/);
  assert.equal(app.events(id).filter(e=>e.event==='tool.call').length,1);
});

test('写入完成后丢失回执，重开原单可只读核对，内容不一致仍冻结',async t=>{
  const {start,path}=await fixture(t);
  let writes=0;
  const options={model:async({items})=>items.length===1?write('create_file'):{text:'已核对'},
    tool:async opts=>{writes++;await useTool(opts);throw Error('回执中断');}};
  let app=start(options);
  const {id}=app.submit(job);
  await allow(app,id);
  const blocked=await state(app,id,'blocked');
  await app.close();
  app=start(options);
  assert.throws(()=>app.resume(id,{confirm:true}),{status:409});
  const body={argHash:blocked.checkFile.argHash,confirmed:true};
  await assert.rejects(app.recheck(id,{...body,argHash:'other'}),{status:409});
  await writeFile(path,'已经发生变化');
  await assert.rejects(app.recheck(id,body),{status:409});
  assert.equal(app.get(id).blockReason,'mutation_uncertain');
  await writeFile(path,file.content);
  await app.recheck(id,body);
  await assert.rejects(app.recheck(id,body),{status:409});
  assert.equal(app.artifact(id,file.path).toString(),file.content);
  assert.equal(app.get(id).state,'failed');
  app.resume(id,{confirm:true});
  assert.equal((await state(app,id,'completed')).verification.state,'artifact_verified');
  assert.equal(writes,1);
  assert.equal(app.events(id).filter(e=>e.event==='tool.call').length,1);
});
