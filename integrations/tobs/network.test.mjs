import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {settings} from './transport.mjs';
import {openTobs} from '../../src/tobs.mjs';
import {messagingPlatformIds} from './upstream.mjs';

async function until(fn){
  for(let i=0;i<150;i++){const value=await fn();if(value)return value;await delay(40);}
  throw Error('timed out');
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
  return {call,start,stop,url,home};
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
  const result=await until(async()=>(await b.call()).messages[0].result);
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
    await net.act({action:'reply',id,confirmed:true,body:'报告',requestId:randomUUID()});
    assert.deepEqual(answers.at(-1),{ref:platform,route:event.reply,text:'报告'});
  }
  assert.equal(answers.length,5);
  dispose();assert.equal(handlers.size,0);
});
