// Only starts and interrupts its own synthetic service under a fresh temp directory.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function verifyRecovery(root) {
  const {launch,current,stop,healthy}=await import(pathToFileURL(join(root,'windows','service.mjs')));
  const home=await mkdtemp(join(tmpdir(),'CrewBot 临时恢复 '));
  const key=()=>randomBytes(32).toString('base64url');
  const credentials={token:key(),memoryKey:key()};
  const start=()=>launch({home,synthetic:true,credentials,port:0});
  try{
    const initial=await start();
    const headers={Authorization:'Bearer '+credentials.token,'Content-Type':'application/json'};
    const request=(path,body)=>fetch(initial.url+'/api/'+path,{headers,redirect:'error',
      method:body?'POST':'GET',body:body&&JSON.stringify(body),signal:AbortSignal.timeout(8000)});
    const api=async(path,body)=>{
      const response=await request(path,body);
      assert.ok(response.ok,path+' HTTP '+response.status);
      return response.json();
    };
    async function until(check,label){
      const deadline=Date.now()+15000;
      do{
        const result=await check();
        if(result)return result;
        await sleep(40);
      }while(Date.now()<deadline);
      throw Error('超时等待 '+label);
    }
    const waitFor=(path,state)=>until(async()=>{
      const row=await api(path);
      return row.state===state&&row;
    },state);
    const crash=async active=>{
      const status=await current(home);
      assert.equal(status.id,initial.id);
      assert.equal(status.pid,active.pid);
      assert.equal(status.supervisorPid,initial.supervisorPid);
      assert.notEqual(status.pid,status.supervisorPid);
      assert.notEqual(status.pid,process.pid);
      const db=new DatabaseSync(join(home,'data','pangdun.sqlite'),{readOnly:true});
      try{
        assert.equal(db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get().pid,status.pid);
        process.kill(status.pid,'SIGKILL');
      }finally{db.close();}
    };
    // A real destination conflict freezes the ambiguous write. Do not edit the ledger.
    const blocked=await api('work',{botId:'chief',goal:'检查冲突',requestId:randomUUID()});
    const frozen='work/'+blocked.id;
    const {approval}=await waitFor(frozen,'awaiting_approval');
    const folder=join(home,'data','crewbot-workspaces','chief');
    await mkdir(folder,{recursive:true});
    const existing=join(folder,approval.call.args.path);
    await writeFile(existing,'原文件',{flag:'wx'});
    await api(frozen+'/approval',{approvalId:approval.approvalId,argHash:approval.argHash,allow:true});
    assert.equal((await waitFor(frozen,'blocked')).blockReason,'mutation_uncertain');

    // Disconnect the real client stream while a second order awaits a decision.
    const stream=(await request('events?since=0')).body.getReader();
    const first=await stream.read();
    const seq=/id:(\d+)/.exec(new TextDecoder().decode(first.value))?.[1];
    assert.ok(seq);
    await stream.cancel();
    const order={botId:'review',goal:'恢复同一工单',requestId:randomUUID()};
    const work=await api('work',order);
    const path='work/'+work.id;
    const pending=await waitFor(path,'awaiting_approval');
    const chat=await api('rooms/dm:chief/messages',{text:'中断后续接',requestId:randomUUID()});
    await waitFor('tasks/'+chat.id,'running');
    await crash(initial);
    const recovered=await until(async()=>{
      const next=await current(home);
      return next?.restarts===1&&await healthy(next)&&next;
    },'后台自动重启');
    assert.equal(recovered.id,initial.id);
    assert.equal(recovered.supervisorPid,initial.supervisorPid);
    assert.equal(recovered.url,initial.url);
    assert.equal((await start()).pid,recovered.pid);
    const replay=(await request('events?since='+seq)).body.getReader();
    let events='';
    const decoder=new TextDecoder();
    while(!events.includes(': seq ')){
      const frame=await replay.read();
      assert.ok(!frame.done);
      events+=decoder.decode(frame.value,{stream:true});
    }
    await replay.cancel();
    assert.ok(events.includes('event:approval.required')&&events.includes(work.id));
    const same=await waitFor(path,'awaiting_approval');
    assert.equal(same.approval.approvalId,pending.approval.approvalId);
    assert.equal((await api('work',order)).id,work.id);
    await api(path+'/approval',{approvalId:same.approval.approvalId,argHash:same.approval.argHash,allow:true});
    const delivery=await waitFor(path,'completed');
    assert.equal(delivery.verification.state,'artifact_verified');
    assert.ok((await waitFor('tasks/'+chat.id,'completed')).attempt>=2);
    const room=await api('rooms/dm:chief');
    assert.equal(room.messages.filter(m=>m.role==='assistant'&&m.taskId===chat.id).length,1);
    assert.equal((await api(frozen)).blockReason,'mutation_uncertain');
    assert.equal((await request(frozen+'/resume',{confirmed:true})).status,409);
    const log=await (await request(frozen+'/events')).text();
    assert.equal(log.trim().split('\n').map(line=>JSON.parse(line)).filter(e=>e.event==='tool.call').length,1);
    assert.equal(await readFile(existing,'utf8'),'原文件');
    assert.equal((await api('work')).tasks.length,2);
    console.log('PASS 断开事件流、意外退出、同端口自动恢复、原单审批、聊天单次回复、冲突写入未重放');
    await crash(recovered);
    await until(async()=>(await current(home))?.recovering,'进入退避');
    assert.equal(await stop(home),true);
    await sleep(2500);
    assert.equal(await current(home),null);
    await assert.rejects(fetch(initial.url+'/healthz',{signal:AbortSignal.timeout(2000)}));
    console.log('PASS 恢复等待期间停服，未自行拉起');
  }finally{
    await stop(home);
    await rm(home,{recursive:true,force:true,maxRetries:5});
  }
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  await verifyRecovery(process.argv[2]||fileURLToPath(new URL('../',import.meta.url)));
}
