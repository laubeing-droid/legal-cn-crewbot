import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {openDevices} from '../src/devices.mjs';
import {startServer} from '../src/server.mjs';

test('Tobs 设备码每次换新，十分钟过期，可取消，重放被拒',()=>{
  let now=Date.now();
  const pairing=openDevices(':memory:',()=>now);
  const issue=()=>pairing.manage({action:'offer',confirmed:true}).offer;
  const redeem=offer=>pairing.redeem({name:'手机',offer});
  try{
    const old=issue(), current=issue();
    assert.throws(()=>redeem(old),{status:403});
    now+=600000;
    assert.throws(()=>redeem(current),{status:403});
    const cancelled=issue();
    pairing.manage({action:'cancel',confirmed:true});
    assert.throws(()=>redeem(cancelled),{status:403});
    const live=issue();
    const {credential,device}=redeem(live);
    assert.throws(()=>redeem(live),{status:403});
    assert.ok(credential.startsWith(device.id+'.'));
    assert.equal(JSON.stringify(pairing.manage()).includes(credential),false);
  }finally{pairing.close();}
});

test('设备鉴权：跨重启交办和审批下载、降权访问、撤权切断 SSE 与语音 WebSocket',async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),'crew-device-')),owner=randomUUID();
  const bots=[{id:'chief',primary:true,name:'演示员',backend:'synthetic',tools:['create_file'],
    keyEnv:'DEMO_APP_KEY',commands:['node -v'],voice:{provider:'doubao-realtime'}}];
  const start=()=>startServer({dataDir,synthetic:true,bots,token:owner});
  let app=await start(),ws;
  t.after(async()=>{ws?.close();await app.close();await rm(dataDir,{recursive:true,force:true});});
  const req=async(token,path,body)=>fetch(app.url+path,{
    headers:{...(token?{Authorization:'Bearer '+token}:{}),'Content-Type':'application/json'},
    ...(body?{method:'POST',body:JSON.stringify(body)}:{})
  });
  const read=async(...args)=>{
    const response=await req(...args);
    assert.ok(response.ok,'HTTP '+response.status);
    return response.json();
  };
  assert.equal((await req(null,'/api/devices')).status,401);
  const issue=async name=>{
    const {offer}=await read(owner,'/api/devices',{action:'offer',confirmed:true});
    return read(null,'/api/devices/redeem',{offer,name});
  };
  const first=await issue('通勤手机'),second=await issue('平板');
  const key=first.credential;
  assert.notEqual(key,owner);
  assert.notEqual(key,second.credential);
  for(const route of ['/api/devices','/api/bots','/api/routines','/api/memory/chief']){
    assert.equal((await req(key,route,{action:'offer',confirmed:true})).status,403);
  }
  assert.doesNotMatch(JSON.stringify(await read(key,'/api/bots')),/DEMO_APP_KEY|node -v/);
  const job=await read(key,'/api/work',{requestId:randomUUID(),botId:'chief',goal:'生成示例成果'});
  await app.close();app=await start();
  const path='/api/work/'+job.id;
  const wait=async state=>{
    for(let i=0;i<100;i++){
      const info=await read(key,path);
      if(info.state===state)return info;
      await sleep(40);
    }
    throw Error('未观察到 '+state);
  };
  const {approval}=await wait('awaiting_approval');
  await read(key,path+'/approval',{allow:true,approvalId:approval.approvalId,argHash:approval.argHash});
  await wait('completed');
  const result=await req(key,path+'/artifacts/'+encodeURIComponent(approval.call.args.path));
  assert.equal(result.status,200);
  assert.match(await result.text(),/合成验收交付/);
  const stream=(await req(key,'/api/events')).body.getReader();
  assert.equal((await stream.read()).done,false);
  ws=new WebSocket(app.url.replace('http:','ws:')+'/api/voice?room=dm:chief&bot=chief&token='+encodeURIComponent(key));
  await once(ws,'open');
  const feedback=once(ws,'message');
  ws.send(new Uint8Array(640));
  assert.match((await feedback)[0].data,/通话尚未开始/);
  const closed=once(ws,'close');
  const revoked=await read(owner,'/api/devices',{action:'revoke',confirmed:true,id:first.device.id});
  assert.equal(revoked.revoked,true);
  assert.ok(revoked.closedStreams>=2);
  await closed;
  await assert.rejects(stream.read());
  assert.equal((await req(key,'/api/state')).status,401);
  assert.equal((await req(second.credential,'/api/state')).status,200);
  assert.deepEqual((await read(owner,'/api/devices')).devices.map(d=>d.id),[second.device.id]);
});
