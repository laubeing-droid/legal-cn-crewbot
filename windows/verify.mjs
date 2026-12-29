import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { launch, stop } from './service.mjs';
import { vault,saveIdentity } from './vault.mjs';
import { backupTeam,recoverTeam } from './archive.mjs';

const home=await mkdtemp(join(tmpdir(),'CrewBot 验证 '));
const recovery=join(home,'恢复团队');
try {
  const windows=process.platform==='win32';
  const key=()=>randomBytes(32).toString('base64url');
  let credentials=windows?await vault(home):{token:key(),memoryKey:key()};
  if(windows){
    const encrypted=await readFile(join(home,'identity.dpapi'),'utf8');
    assert.ok(!encrypted.includes(credentials.token)&&!encrypted.includes(credentials.memoryKey));
    const second=await vault(home);
    assert.ok(credentials.token===second.token&&credentials.memoryKey===second.memoryKey);
    console.log('PASS Windows DPAPI 读回，用户目录可写');
  }else console.log('SKIP Windows DPAPI，仅验证本机服务和重启流程');
  const start=()=>launch({home,synthetic:true,credentials,port:0});
  let server=await start();
  const api=async(path,body)=>{
    const response=await fetch(server.url+'/api/'+path,{method:body?'POST':'GET',
      headers:{Authorization:'Bearer '+credentials.token,'content-type':'application/json'},body:body&&JSON.stringify(body)});
    assert.ok(response.ok,path+' HTTP '+response.status);
    return response.json();
  };
  const wait=async(id,state)=>{
    for(let i=0;i<200;i++){
      const row=await api('work/'+id);
      if(row.state===state)return row;
      await delay(50);
    }
    throw Error('等待工单状态超时 '+state);
  };
  assert.equal((await start()).id,server.id);
  assert.equal((await fetch(server.url+'/api/state')).status,401);
  assert.deepEqual((await api('state')).bots.map(b=>b.id).sort(),['chief','review']);
  const request={requestId:'portable-test-1',botId:'chief',goal:'生成一份交付'};
  const job=await api('work',request);
  await wait(job.id,'awaiting_approval');
  console.log('PASS 后台启动、重复打开、匿名拒绝、两岗位、待审');
  assert.equal(await stop(home),true);
  server=await start();
  const row=await wait(job.id,'awaiting_approval');
  const {approvalId,argHash}=row.approval;
  await api('work/'+job.id+'/approval',{approvalId,argHash,allow:true});
  const done=await wait(job.id,'completed');
  assert.equal(done.verification.state,'artifact_verified');
  assert.equal((await api('work',request)).id,job.id);
  assert.equal((await api('work')).tasks.length,1);
  const note={kind:'preference',text:'恢复验证，仅供总管',source:'合成验收'};
  await api('memory/chief',note);
  assert.equal(await stop(home),true);
  assert.equal(await stop(home),false);
  console.log('PASS 停服、同一工单重启、审批、产物核验、请求去重、干净停止');
  const folder=join(home,'新备份'),password=key();
  await backupTeam(home,folder,credentials.memoryKey,password);
  await assert.rejects(recoverTeam(folder,recovery,key()),/密码错误/);
  await assert.rejects(recoverTeam(folder,home,password),{code:'EEXIST'});
  const memoryKey=await recoverTeam(folder,recovery,password);
  assert.ok(credentials.memoryKey===memoryKey);
  const old=credentials.token;
  if(windows)await saveIdentity(recovery,memoryKey);
  credentials=windows?await vault(recovery):{token:key(),memoryKey};
  server=await launch({home:recovery,synthetic:true,credentials,port:0});
  assert.equal((await fetch(server.url+'/api/state',{headers:{Authorization:'Bearer '+old}})).status,401);
  assert.equal((await api('memory/chief')).entries[0].text,note.text);
  assert.equal((await api('memory/review')).entries.length,0);
  assert.equal((await api('work/'+job.id)).verification.state,'artifact_verified');
  console.log('PASS 快照、错误密码拒绝、禁止覆盖、恢复原产物与分岗记忆、拒绝原口令');
}finally{
  await stop(recovery);
  await stop(home);
  await rm(home,{recursive:true,force:true,maxRetries:3});
}
