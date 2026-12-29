import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,writeFile,readFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as flush} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {channels} from './channels.mjs';
import {messagingPlatformIds} from './upstream.mjs';
import {openTobs} from '../../src/tobs.mjs';
import {openCrew} from '../../src/crew/runtime.mjs';

const fingerprint='b'.repeat(64);
const binding=platform=>({platform,accountRef:platform,fingerprint,botId:'chief',senders:['sender'],conversations:['group']});
const event=(channel,id='incoming',sender='sender')=>({
  version:1,channel,botId:channel,fingerprint,eventId:id,messageId:id,
  actor:{kind:'user',id:sender},conversation:{kind:'group',id:'group'},mentions:[],mentionedAccount:true,
  at:new Date().toISOString(),text:'核对本周工作',
  reply:{messageId:id,actorId:sender,conversationId:'group'},
  replay:{kind:'provider-redelivery',resumeCursor:false,gapPossible:true}
});
const identity=channel=>({version:1,channel,botId:channel,connected:true,account:{fingerprint},
  capabilities:['exclusive-text-consumer','reply-text-checked','reply-receipt-checked','reply-fence-checked']});

test('IM single consumer, distinct allowed routes, conflicting rules, cancellation and late disposal',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const records=[];
  const first=binding('slack'),second={...first,botId:'second',senders:['other']};
  const service={contractVersion:1,listBots(){},listTargets(){},sendChecked(){},replyChecked(){},
    async describeBot(){return identity('slack');},
    async consumeInbound(ref,options){records.push(options);return ()=>{};}};
  const received=[];
  const adapter=channels({bindings:[first,second],receive:m=>received.push(m)});
  const stop=adapter.attach(service);
  await flush();
  assert.equal(records.length,1);
  const push=raw=>records[0].onEvent(raw,{signal:records[0].signal});
  await push(event('slack','one'));await push(event('slack','two','other'));
  await push(event('slack','three','unlisted'));
  assert.deepEqual(received.map(m=>m.bot),['chief','second']);
  await assert.rejects(adapter.send({...received[0],peer:'other'}),{status:409});
  let disposeLate=0;
  const pending=Promise.withResolvers();
  adapter.attach({...service,consumeInbound:async()=>pending.promise});
  await flush();
  await assert.rejects(push(event('slack')));
  stop();
  assert.equal(adapter.state()[0].state,'connecting');
  adapter.close();
  pending.resolve(()=>{disposeLate++;});
  await flush();
  assert.equal(disposeLate,1);
  assert.equal(adapter.state()[0].state,'offline');
  const ambiguous=channels({bindings:[first,{...second,senders:first.senders}],receive:assert.fail});
  ambiguous.attach(service);
  await flush();
  assert.ok(ambiguous.state().every(i=>i.state==='failed'));
  assert.equal(records.length,1);
  ambiguous.close();
});

test('IM abort during reply has no automatic replay and a stale send fence cannot pass',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=Promise.withResolvers(),started=Promise.withResolvers();
  const seen=[];
  let attempts=0,onEvent;
  const service={contractVersion:1,replyFenceVersion:1,listBots(){},listTargets(){},sendChecked(){},
    async describeBot(){return identity('slack');},
    async consumeInbound(ref,options){onEvent=data=>options.onEvent(data,{signal:options.signal});return ()=>{};},
    async replyChecked(id,route,text,options){attempts++;started.resolve(options);return pending.promise;}};
  const adapter=channels({bindings:[binding('slack')],receive:m=>seen.push(m)});
  adapter.attach(service);await flush();
  await onEvent(event('slack'));
  const result=adapter.send(seen[0]);
  const options=await started.promise;
  assert.equal(options.beforeSend(),true);
  adapter.attach(service);
  await assert.rejects(result,error=>error.status===undefined&&/未确认送达/.test(error.message));
  assert.equal(options.signal.aborted,true);
  assert.equal(options.beforeSend(),false);
  pending.resolve({sent:true});
  await flush();
  t.mock.timers.tick(60000);
  await flush();
  assert.equal(attempts,1);
  assert.equal(adapter.state()[0].state,'online');
  adapter.close();
});

const base=process.env.CREWBOT_IM_PROVIDER;
test('Published DeliveryService, five simulated platforms, automatic reconnection, identity change and uncertain reply',
  {skip:!base&&'Set CREWBOT_IM_PROVIDER to the unpacked official package'},async t=>{
  const load=relative=>import(pathToFileURL(join(base,relative)));
  const metadata=JSON.parse(await readFile(join(base,'package.json'),'utf8'));
  assert.equal(metadata.name,'@botharness/im-provider');
  assert.equal(metadata.version,'4.32.0-botharness.31');
  const {DeliveryService}=await load('plugin-src/host/delivery-service.mjs');
  const {createDeliveryAdapter}=await load('plugin-src/host/delivery-adapter.mjs');
  const {ExclusiveInboundConsumers}=await load('src/channels/shared/exclusive-inbound-consumers.mjs');
  const delivery=Object.assign(new DeliveryService(),{contractVersion:1,replyReceiptVersion:1,replyFenceVersion:1});
  const state=new Map();
  const home=await mkdtemp(join(tmpdir(),'crewbot-im-'));
  const root=join(home,'workspace');
  await mkdir(root);
  const bots=[{id:'chief',name:'测试岗位',backend:'synthetic',tools:[]}];
  const crew=openCrew({dbPath:join(home,'work.sqlite'),root,bots,model:async()=>({text:'测试回执'})});
  const replies=[];
  let network;
  t.after(async()=>{
    await network?.close();
    for(const adapter of state.values())adapter.unregister();
    await crew.close();
    await rm(home,{recursive:true,force:true,maxRetries:5});
  });
  const im=messagingPlatformIds.map(binding);
  assert.equal(im.length,5);
  const configure=rules=>writeFile(join(home,'settings.json'),JSON.stringify({port:0,im:rules}));
  const open=()=>openTobs({home,bots:()=>bots,crew});
  await configure([{...im[0],senders:[]}]);
  await assert.rejects(open());
  await configure(im);
  for(const channel of messagingPlatformIds){
    const transport={online:false,pin:fingerprint,binds:0,descriptions:0,consumer:new ExclusiveInboundConsumers()};
    const coreController={
      async describeDeliveryAccount(){
        transport.descriptions++;
        return {...identity(channel),connected:transport.online,account:{fingerprint:transport.pin}};
      },
      async consumeInbound(id,options){
        assert.equal(options.expectedFingerprint,fingerprint);
        if(++transport.binds===1)throw Object.assign(Error('temporary failure'),{code:'bot-not-connected'});
        return transport.consumer.register(id,{fingerprint:transport.pin,...options});
      },
      async replyChecked(id,route,body,options){
        assert.equal(options.expectedFingerprint,transport.pin);
        assert.equal(options.beforeSend(),true);
        assert.equal(options.receipt,true);
        replies.push({id,route,body});
        const receipt={version:1,messageId:randomUUID(),conversationId:route.conversationId};
        if(id==='weixin')receipt.identityKind='client-acknowledgement';
        if(transport.loseReceipt)return {sent:true};
        return {sent:true,receipt};
      }
    };
    const adapter=createDeliveryAdapter({channel,workspaces:{has:id=>id===channel},coreController,stateFor:()=>null});
    transport.register=()=>{transport.unregister=delivery.registerAdapter(adapter);};
    transport.register();
    state.set(channel,transport);
  }
  network=await open();
  t.mock.timers.enable({apis:['setTimeout']});
  const advance=async ms=>{t.mock.timers.tick(ms);await flush();};
  const all=status=>assert.ok(network.state().im.every(item=>item.state===status),'expected '+status);
  const senders=()=>network.state().messages.filter(m=>m.direction==='in');
  const emit=(platform,id)=>state.get(platform).consumer.accept(platform,event(platform,id));
  network.attachIM(delivery);
  await flush();all('failed');
  for(const platform of state.values())platform.online=true;
  await advance(999);all('failed');
  for(const platform of state.values())assert.equal(platform.descriptions,1);
  await advance(1);all('failed');
  for(const platform of state.values())assert.equal(platform.binds,1);
  await advance(1999);all('failed');
  await advance(1);all('online');
  for(const channel of messagingPlatformIds){
    await emit(channel);await emit(channel);
    const {id}=senders().find(m=>m.source===channel);
    await network.act({action:'accept',id,confirmed:true});
  }
  assert.equal(senders().length,5);
  for(let i=0;i<20&&senders().some(m=>m.taskState!=='completed');i++)await flush();
  assert.ok(senders().every(m=>m.taskState==='completed'));
  const reply=(channel,requestId=randomUUID())=>network.act({action:'reply',requestId,confirmed:true,
    id:senders().find(m=>m.source===channel).id,body:'测试回执'});
  const slack=state.get('slack');
  slack.pin='d'.repeat(64);
  await assert.rejects(reply('slack'));
  assert.equal(replies.length,0);
  await advance(1000);
  assert.equal(slack.binds,2);
  assert.equal(network.state().im.find(i=>i.platform==='slack').state,'failed');
  slack.pin=fingerprint;
  await advance(2000);all('online');
  slack.pin='c'.repeat(64);
  await assert.rejects(emit('slack','other'));
  assert.equal(senders().length,5);
  slack.pin=fingerprint;
  await advance(1000);all('online');
  for(const platform of state.values())platform.unregister();
  await advance(15000);all('failed');
  for(const channel of messagingPlatformIds)await assert.rejects(emit(channel));
  for(const platform of state.values())platform.register();
  await advance(1000);all('online');
  for(const channel of messagingPlatformIds)await emit(channel);
  assert.equal(senders().length,5);
  for(const channel of messagingPlatformIds){
    const requestId=randomUUID();
    if(channel==='qq'){
      state.get(channel).loseReceipt=true;
      await assert.rejects(reply(channel,requestId),/送达结果不明/);
    }else await reply(channel,requestId);
    await reply(channel,requestId);
    assert.deepEqual(replies.at(-1),{id:channel,body:'测试回执',route:event(channel).reply});
  }
  assert.equal(replies.length,5);
  await network.close();
  network=await open();
  const detach=network.attachIM(delivery);
  await flush();all('online');
  await emit('qq');assert.equal(senders().length,5);
  await assert.rejects(reply('qq'),/送达状态不明/);
  assert.equal(network.state().messages.filter(m=>m.state==='unknown').length,1);
  assert.equal(replies.length,5);
  const count=slack.descriptions;
  detach();all('offline');
  await advance(60000);
  assert.equal(slack.descriptions,count);
  await assert.rejects(emit('slack'));
});
