import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {createServer,request} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {openTransport,settings} from './transport.mjs';
import {openTobs} from '../../src/tobs.mjs';
import {messagingPlatformIds} from './upstream.mjs';

async function until(fn){
  for(let i=0;i<150;i++){const value=await fn();if(value)return value;await delay(40);}
  throw Error('timed out');
}
async function completed(host,path){
  return until(async()=>{
    const item=(await host.call()).messages[0];
    if(['failed','blocked','stopped'].includes(item.taskState)){
      const {state,error,blockReason}=await host.call(null,200,path);
      throw Error(JSON.stringify({state,error,blockReason}));
    }
    return item.taskState==='completed'&&item;
  });
}

async function host(t,name){
  const home=await mkdtemp(join(tmpdir(),'crewbot-net-'));
  let child,url;
  const token=randomUUID();
  const stop=async()=>{
    if(child&&child.exitCode===null&&child.signalCode===null){
      const done=once(child,'exit');child.kill('SIGTERM');await done;
    }
  };
  t.after(async()=>{await stop();await rm(home,{recursive:true,force:true});});
  async function start(port=0){
    await writeFile(join(home,'settings.json'),JSON.stringify({port,name,publish:['chief','math']}));
    child=spawn(process.execPath,[fileURLToPath(new URL('../../src/cli.mjs',import.meta.url))],{
      env:{PATH:process.env.PATH,CREWBOT_TOBS_HOME:home,PANGDUN_DATA:join(home,'app'),
        PANGDUN_SYNTHETIC:'1',PANGDUN_PORT:'0',PANGDUN_TOKEN:token}
    });
    let log='';
    child.stdout.on('data',buf=>log+=buf);
    child.stderr.on('data',buf=>log+=buf);
    url=await until(()=>{if(child.exitCode!==null)throw Error(log);return log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];});
  }
  async function call(body,expected=200,path='/api/network'){
    const res=await fetch(url+path,{headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      ...(body?{method:'POST',body:JSON.stringify({confirmed:true,...body})}:{})});
    const out=await res.json();
    assert.equal(res.status,expected,out.error);
    return out;
  }
  await start();
  const download=path=>fetch(url+path,{headers:{Authorization:'Bearer '+token}});
  return {call,start,stop,get url(){return url;},home,download};
}

test('two CLI hosts, Tobs Noise LAN + consent, approval across restart, real file, checked return, replay and withdrawal',async t=>{
  assert.throws(()=>settings.parse({address:'0.0.0.0'}));
  assert.throws(()=>settings.parse({address:'8.8.8.8'}));
  const a=await host(t,'home'), b=await host(t,'office');
  assert.equal((await fetch(a.url+'/api/network')).status,401);
  const selfA=(await a.call()).self,selfB=(await b.call()).self;
  assert.equal((await fetch(selfA.origin+'/api/state')).status,403);
  assert.notEqual(selfA.publicKey,selfB.publicKey);
  await a.call({action:'admit',peer:{...selfB,origin:'http://8.8.8.8:80'}},400);
  await a.call({action:'admit',peer:selfB,confirmed:false},400);
  assert.equal((await a.call({action:'admit',peer:selfB})).contacts.length,0);
  assert.equal((await b.call({action:'admit',peer:selfA})).contacts.length,2);
  assert.equal((await a.call({action:'refresh'})).contacts.length,2);
  await a.call({action:'admit',peer:{...selfB,publicKey:selfA.publicKey}},409);
  const send={action:'send',host:selfB.hostId,bot:'chief',peer:'math',body:'请生成报告',requestId:randomUUID()};
  const sent=(await a.call(send)).messages[0];
  assert.equal(sent.state,'sent');
  await a.call(send);
  await a.call({...send,body:'不同任务'},409);
  const mail=(await b.call()).messages;
  assert.equal(mail.length,1);
  assert.equal(mail[0].body,send.body);
  assert.equal(mail[0].state,'pending');
  assert.deepEqual((await b.call(null,200,'/api/work')).tasks,[]);
  const id=mail[0].id;
  const {task}=(await b.call({action:'accept',id})).messages[0];
  await b.call({action:'accept',id},409);
  const path='/api/work/'+task;
  await until(async()=>(await b.call(null,200,path)).approval);
  await b.stop();
  await b.start(Number(new URL(selfB.origin).port));
  const after=await b.call();
  assert.deepEqual(after.self,selfB);
  assert.equal(after.messages[0].task,task);
  const {approval}=await b.call(null,200,path);
  await b.call({allow:true,approvalId:approval.approvalId,argHash:approval.argHash},200,path+'/approval');
  const {result}=await completed(b,path);
  assert.match(result,/已写入/);
  assert.match(await readFile(join(b.home,'app','crewbot-workspaces','math',approval.call.args.path),'utf8'),/合成验收交付/);
  const reply={action:'reply',id,body:result,requestId:randomUUID()};
  await b.call({...reply,body:'篡改'},409);
  await b.call(reply);
  await b.call({...reply,requestId:randomUUID()},409);
  const returned=(await a.call()).messages[0];
  assert.equal(returned.state,'result');
  assert.equal(returned.body,result);
  assert.equal(returned.parent,sent.id);
  assert.equal((await b.call({action:'revoke',host:selfA.hostId})).paired.length,0);
  await a.call({...send,requestId:randomUUID()},409);
  assert.equal((await b.call()).messages.length,2);
});

// Drop a single encrypted HTTP exchange without ever decoding or modifying its
// payload. The first /request is directory refresh, the next is the actual DM.
async function interruption(t,peer){
  let fail,step;
  const proxy=createServer((req,res)=>{
    const drop=fail&&req.url.endsWith('/request')&&++step===2;
    if(drop&&fail==='before'){fail=null;req.resume();res.destroy();return;}
    const bridge=request(peer.origin+req.url,{method:'POST',headers:{'content-type':'application/json'}},up=>{
      if(drop){fail=null;up.resume();up.once('end',()=>res.destroy());return;}
      res.writeHead(up.statusCode,up.headers);up.pipe(res);
    });
    bridge.on('error',()=>res.destroy());req.pipe(bridge);
  });
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
  t.after(()=>{proxy.close();proxy.closeAllConnections();});
  return {peer:{...peer,origin:'http://127.0.0.1:'+proxy.address().port},drop(when){step=0;fail=when;}};
}

test('lost Noise receipt, restart, verified document body, recovery without replay and re-pair isolation',async t=>{
  const a=await host(t,'home'),b=await host(t,'office');
  const left=(await a.call()).self,right=(await b.call()).self;
  const link=await interruption(t,right);
  await a.call({action:'admit',peer:link.peer});
  await b.call({action:'admit',peer:left});
  const send={action:'send',host:right.hostId,bot:'chief',peer:'math',body:'交付报告原文',requestId:randomUUID()};
  link.drop('after');
  await a.call(send,409);
  const sent=(await a.call()).messages[0];
  assert.equal(sent.state,'unknown');
  assert.equal((await b.call()).messages.length,1);
  await a.stop();await a.start(Number(new URL(left.origin).port));
  assert.equal((await a.call(send)).messages[0].state,'unknown');
  await a.call({...send,requestId:randomUUID()},409);
  const {id}=(await b.call()).messages[0];
  const {task}=(await b.call({action:'accept',id,requireArtifact:true})).messages[0];
  const path='/api/work/'+task;
  const {approval,requireArtifact}=await until(async()=>{
    const state=await b.call(null,200,path);return state.approval&&state;
  });
  assert.equal(requireArtifact,true);
  await b.call({allow:true,approvalId:approval.approvalId,argHash:approval.argHash},200,path+'/approval');
  const {artifacts:[file]}=await completed(b,path);
  const local=join(b.home,'app','crewbot-workspaces','math',file.path);
  const body=await readFile(local,'utf8');
  assert.match(body,/合成验收交付/);
  assert.equal(file.sha256,createHash('sha256').update(body).digest('hex'));
  await writeFile(local,'另一个任务覆盖了工作副本');
  const reply={action:'reply',id,body,artifact:file,requestId:randomUUID()};
  await b.call({...reply,confirmed:false},400);
  await b.call({...reply,body:'篡改'},409);
  await b.call({...reply,body:'a'.repeat(20001)},400);
  await b.call({...reply,artifact:{...file,path:'other.txt'}},409);
  await b.call({...reply,artifact:{...file,sha256:'0'.repeat(64)}},409);
  assert.equal((await a.call()).messages.length,1);
  await b.call(reply);await b.call(reply);
  await b.call({...reply,requestId:randomUUID()},409);
  const received=(await a.call()).messages;
  assert.equal(received.length,2);
  assert.equal(received[0].state,'result');
  assert.equal(received[0].parent,sent.id);
  assert.equal(received[0].body,body);
  assert.equal(received[1].state,'sent');
  assert.equal((await b.call(null,200,'/api/work')).tasks.length,1);
  const receipt='/api/network/receipts/'+received[0].id;
  assert.equal((await fetch(a.url+receipt)).status,401);
  const response=await a.download(receipt);
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-disposition'),/^attachment/);
  assert.equal(await response.text(),body);
  assert.equal((await a.download('/api/network/receipts/'+sent.id)).status,404);
  const {offer}=await a.call({action:'offer'},200,'/api/devices');
  const paired=await fetch(a.url+'/api/devices/redeem',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({name:'合成设备',offer})});
  assert.equal(paired.status,200);
  const {device,credential}=await paired.json();
  const headers={Authorization:'Bearer '+credential,'Content-Type':'application/json'};
  const saved=await fetch(a.url+receipt,{headers});
  assert.equal(saved.status,200);
  assert.equal(createHash('sha256').update(await saved.bytes()).digest('hex'),file.sha256);
  t.diagnostic('Delivered '+file.bytes+' text bytes, SHA-256 matched at both owner and paired-device download, 1 job and 1 receipt.');

  link.drop('before');
  const next={...send,requestId:randomUUID(),body:'再提交一份'};
  await a.call(next,409);
  const missing=(await a.call()).messages[0];
  assert.equal(missing.state,'unknown');
  assert.equal((await b.call()).messages.length,2);
  const review={action:'reconcile',id:missing.id,received:false};
  assert.equal((await fetch(a.url+'/api/network',{headers,method:'POST',
    body:JSON.stringify({...review,confirmed:true})})).status,403);
  await a.call({action:'revoke',id:device.id},200,'/api/devices');
  assert.equal((await fetch(a.url+receipt,{headers})).status,401);
  await a.call({...review,confirmed:false},400);
  const checked=(await a.call(review)).messages[0];
  assert.equal(checked.state,'failed');assert.ok(checked.reviewedAt);
  await a.call(review,409);
  assert.equal((await b.call()).messages.length,2);
  await a.call({...next,requestId:randomUUID()});
  const pending=(await b.call()).messages[0];
  await a.call({action:'revoke',host:right.hostId});
  await a.call({action:'admit',peer:link.peer});
  await b.call({action:'accept',id:pending.id},409);
  assert.equal((await b.call(null,200,'/api/work')).tasks.length,1);
});

test('recover accepted ticket after an interrupted inbox commit and migrate existing correspondence',async t=>{
  const a=await host(t,'home'),b=await host(t,'office');
  const left=(await a.call()).self,right=(await b.call()).self;
  await a.call({action:'admit',peer:right});
  await b.call({action:'admit',peer:left});
  const send={action:'send',host:right.hostId,bot:'chief',peer:'math',body:'恢复同一任务',requestId:randomUUID()};
  await a.call(send);
  const {id}=(await b.call()).messages[0];
  const inject=sql=>{
    const db=new DatabaseSync(join(b.home,'tobs.sqlite'));
    try{db.exec(sql);}finally{db.close();}
  };
  // Fault injection into this test instance only. The work ledger really commits.
  inject(`CREATE TRIGGER reject_link BEFORE UPDATE OF state ON mail WHEN NEW.state='accepted'
    BEGIN SELECT RAISE(ABORT,'interrupt'); END`);
  await b.call({action:'accept',id},500);
  const [job]=(await b.call(null,200,'/api/work')).tasks;
  assert.equal(job.requestId,'network:'+id);
  const port=Number(new URL(right.origin).port);
  await b.stop();
  inject('DROP TRIGGER reject_link; ALTER TABLE mail DROP COLUMN admission');
  await b.start(port);
  const mail=(await b.call()).messages[0];
  assert.equal(mail.task,job.id);
  assert.equal(mail.state,'accepted');
  await b.call({action:'accept',id},409);
  assert.equal((await b.call(null,200,'/api/work')).tasks.length,1);
});

test('official Tailnet bridge with simulated membership and two loopback Noise listeners',async t=>{
  const member={address:'127.0.0.1',nodeId:'test-node'};
  const tailnet={snapshot:async()=>({self:member,peers:[]}),admit:async address=>{
    assert.equal(address,member.address);return member;
  }};
  const slots=[createServer(),createServer(),createServer()];
  await Promise.all(slots.map(s=>once(s.listen(0,member.address),'listening')));
  const [p,q,unused]=slots.map(s=>s.address().port);
  await Promise.all(slots.map(s=>once(s.close(),'close')));
  const received=[];
  async function instance(name){
    const db=new DatabaseSync(':memory:');
    const net=await openTransport({db,cfg:settings.parse({name,port:0,tailscale:true,publish:['chief']}),
      tailnet,ports:[p,q],bots:()=>[{id:'chief',name:'办理',backend:'synthetic'}],receive:m=>received.push(m)});
    t.after(async()=>{await net.close();db.close();});
    assert.equal(net.state().tailscale,'on');
    return net;
  }
  const a=await instance('home'),b=await instance('office');
  assert.equal(b.state().contacts.length,0);
  // The LAN endpoints are deliberately unavailable. Discovery and sending must
  // use the original Tailnet provider, with the approved key on both sides.
  const peer=n=>({...n.state().self,origin:'http://127.0.0.1:'+unused});
  const host=peer(b).hostId;
  await a.act({action:'admit',peer:peer(b)});
  assert.equal(a.state().contacts[0].hostKey,peer(b).publicKey);
  const remoteId=randomUUID();
  const mail={host,peer:'chief',bot:'chief',body:'合成任务',remoteId,
    route:{rootSourceEventId:remoteId,parentSourceEventId:remoteId,hop:1}};
  await assert.rejects(a.send(mail));
  assert.equal(received.length,0);
  await b.act({action:'admit',peer:peer(a)});
  await a.send(mail);
  assert.equal(received.length,1);
  assert.equal(received[0].host,peer(a).hostId);
  assert.equal(received[0].body,mail.body);
  await a.act({action:'revoke',host});
  await assert.rejects(a.send(mail));
  assert.equal(received.length,1);
});

test('Tobs five official IM adapters enforce identity, explicit mentions, dedupe, checked route, disposal (simulated provider)',async t=>{
  const home=await mkdtemp(join(tmpdir(),'crewbot-im-'));
  const fingerprint='b'.repeat(64);
  const im=messagingPlatformIds.map(platform=>({platform,botId:'chief',accountRef:platform,fingerprint,senders:['sender'],conversations:['group']}));
  await writeFile(join(home,'settings.json'),JSON.stringify({port:0,im}));
  const crew={submit:({requestId})=>({id:requestId}),get:()=>({state:'completed',result:'报告'})};
  const net=await openTobs({home,bots:()=>[],crew});
  t.after(async()=>{await net.close();await rm(home,{recursive:true,force:true});});
  const handlers=new Map(),answers=[];
  let service={
    contractVersion:1,async listBots(){return [];},async listTargets(){return [];},async sendChecked(){throw Error('no proactive sends');},
    async describeBot(botId){return {version:1,channel:botId,botId,connected:true,account:{fingerprint},
      capabilities:['exclusive-text-consumer','reply-text-checked']};},
    async consumeInbound(ref,{expectedFingerprint,onEvent,signal}){
      assert.equal(expectedFingerprint,fingerprint);
      handlers.set(ref,entry=>onEvent(entry,{signal}));
      return ()=>handlers.delete(ref);
    },
    async replyChecked(ref,route,text,{expectedFingerprint}){
      assert.equal(expectedFingerprint,fingerprint);
      answers.push({ref,route,text});
      return {sent:true};
    }
  };
  if(process.env.CREWBOT_IM_PROVIDER){
    const path=join(process.env.CREWBOT_IM_PROVIDER,'plugin-src','host','delivery-service.mjs');
    const {DeliveryService}=await import(pathToFileURL(path));
    const delivery=new DeliveryService();
    const simulated=service;
    for(const channel of messagingPlatformIds){
      const unused=()=>{throw Error('unexpected proactive action');};
      t.after(delivery.registerAdapter({channel,ownsBot:id=>channel===id,listBots:()=>[channel],
        listTargets:()=>[],listSuggestions:unused,createTarget:unused,updateTarget:unused,deleteTarget:unused,sendText:unused,
        describeAccount:simulated.describeBot,consumeInbound:simulated.consumeInbound,replyChecked:simulated.replyChecked}));
    }
    service=Object.assign(delivery,{contractVersion:1});
    t.diagnostic('Used published IM DeliveryService with simulated platform transports');
  }
  const dispose=net.attachIM(service);
  await until(()=>net.state().im.every(i=>i.state==='online'));
  for(const platform of messagingPlatformIds){
    const event={version:1,channel:platform,botId:platform,fingerprint,eventId:'event',messageId:'msg',
      actor:{kind:'user',id:'sender'},conversation:{kind:'group',id:'group'},mentions:[],mentionedAccount:true,
      at:new Date().toISOString(),text:'整理本周工作',
      reply:{messageId:'msg',actorId:'sender',conversationId:'group'},
      replay:{kind:'provider-redelivery',resumeCursor:false,gapPossible:true}};
    const push=handlers.get(platform);
    const before=net.state().messages.length;
    await assert.rejects(push({...event,fingerprint:'f'.repeat(64)}));
    await push({...event,mentionedAccount:false});
    await push({...event,actor:{kind:'bot',id:'sender'}});
    assert.equal(net.state().messages.length,before);
    await push(event);await push(event);
    const {messages}=net.state();
    assert.equal(messages.length,before+1);
    const {id}=messages[0];
    await net.act({action:'accept',id,confirmed:true});
    await assert.rejects(net.act({action:'reply',id,confirmed:true,body:'报告',artifact:{path:'file.txt'},requestId:randomUUID()}));
    await net.act({action:'reply',id,confirmed:true,body:'报告',requestId:randomUUID()});
    assert.deepEqual(answers.at(-1),{ref:platform,route:event.reply,text:'报告'});
  }
  assert.equal(answers.length,5);
  dispose();assert.equal(handlers.size,0);
});
