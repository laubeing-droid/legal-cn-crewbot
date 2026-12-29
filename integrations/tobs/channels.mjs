import {createDshImProvider} from './upstream.mjs';
import {invalid} from './transport.mjs';

// A provider may ignore cancellation. Never let a late reply or registration
// regain authority after this attempt has been replaced.
async function bounded(work,signal){
  signal.throwIfAborted();
  let abort;
  const cancelled=new Promise((_,reject)=>{
    abort=()=>reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
  });
  try{return await Promise.race([work(),cancelled]);}
  finally{signal.removeEventListener('abort',abort);}
}

const allowed=(binding,actor,conversation)=>
  binding.senders.includes(actor)&&binding.conversations.includes(conversation);
const overlap=(a,b)=>a.some(value=>b.includes(value));
const dispose=release=>{
  try{Promise.resolve(release?.()).catch(()=>{});}catch{} // The abort signal is also revoked.
};

// Tobs uses one exclusive consumer per host account. Share it only across
// unambiguous rules with the same platform and pinned account fingerprint.
function connect(service,group,receive){
  const {accountRef,platform,fingerprint}=group[0].binding;
  const provider=createDshImProvider(service,platform);
  let timer,attempt,release,backoff=1000;
  function reset(state){
    clearTimeout(timer);
    for(const entry of group){entry.state=state;delete entry.send;}
    attempt?.abort();
    dispose(release);
    release=undefined;
  }
  const conflict=group.some(({binding:b},index)=>
    b.platform!==platform||b.fingerprint!==fingerprint||
    group.slice(0,index).some(({binding:a})=>overlap(a.senders,b.senders)&&overlap(a.conversations,b.conversations)));
  if(conflict||!provider?.consume||!provider.reply){
    reset('failed');
    return ()=>reset('offline');
  }

  function retry(signal){
    if(signal.aborted)return;
    reset('failed');
    timer=setTimeout(bind,backoff).unref();
    backoff=Math.min(60000,backoff*2);
  }
  async function check(signal){
    try{
      const info=await bounded(()=>service.describeBot(accountRef),
        AbortSignal.any([signal,AbortSignal.timeout(10000)]));
      if(info?.version!==1||info.channel!==platform||info.botId!==accountRef||
        info.account?.fingerprint!==fingerprint||info.connected!==true||
        !['exclusive-text-consumer','reply-text-checked'].every(c=>info.capabilities?.includes(c)))
        throw invalid('渠道身份未通过核对');
      signal.throwIfAborted();
    }catch{
      retry(signal);
      throw invalid('渠道未连接或身份已变化',409);
    }
  }
  function monitor(signal){
    timer=setTimeout(async()=>{
      try{await check(signal);}catch{return;}
      if(!signal.aborted)monitor(signal);
    },15000).unref();
  }

  async function bind(){
    reset('connecting');
    attempt=new AbortController();
    const {signal}=attempt;
    try{
      await check(signal);
      const register=async()=>{
        const stop=await provider.consume({accountRef,fingerprint,signal,async onEvent(event,context){
          context.throwIfAborted();
          signal.throwIfAborted();
          const match=group.find(e=>allowed(e.binding,event.actor.id,event.conversation.id));
          if(match&&event.actor.kind==='user'&&(event.conversation.kind==='dm'||event.mentionedAccount)){
            await check(signal);
            context.throwIfAborted();
            signal.throwIfAborted();
            receive({source:platform,bot:match.binding.botId,peer:event.actor.id,host:accountRef,
              body:event.text,remoteId:event.messageId,route:{fingerprint,reply:event.reply}});
          }
          return {accepted:true};
        }});
        if(typeof stop!=='function')throw invalid('渠道未返回取消方法');
        if(signal.aborted)dispose(stop);
        else release=stop;
      };
      await bounded(register,AbortSignal.any([signal,AbortSignal.timeout(30000)]));
      if(signal.aborted)return;
      const send=async({route,body})=>{
        await check(signal);
        if(signal.aborted)throw invalid('渠道已下线',409);
        const deadline=AbortSignal.any([signal,AbortSignal.timeout(15000)]);
        try{
          const result=await bounded(()=>provider.reply({accountRef,fingerprint,route:route.reply,text:body,
            beforeSend:()=>!deadline.aborted,signal:deadline}),deadline);
          if(!result?.accepted)throw Error('渠道回执未确认');
        }catch(error){
          // Only a definite rejection before dispatch is safe to report as unsent.
          // Otherwise the ledger freezes this reply until the owner checks the recipient.
          if(!deadline.aborted&&error.disposition==='not-started'&&error.code!=='cancelled')
            throw invalid('渠道明确拒绝了这次回复',409);
          throw Error('渠道未确认送达');
        }
      };
      for(const entry of group){entry.send=send;entry.state='online';}
      backoff=1000;
      monitor(signal);
    }catch{retry(signal);}
  }
  void bind();
  return ()=>reset('offline');
}

export function channels({bindings,receive}){
  const entries=bindings.map(binding=>({binding,state:'offline'}));
  const groups=Map.groupBy(entries,e=>e.binding.accountRef);
  let detach;
  function attach(service){
    detach?.();
    const cleanups=Array.from(groups.values(),group=>connect(service,group,receive));
    detach=()=>{for(const stop of cleanups.splice(0))stop();};
    return detach;
  }
  return {
    attach,close:()=>detach?.(),
    state:()=>entries.map(({state,binding:{platform,botId}})=>({platform,botId,state})),
    async send(message){
      const {source,host,peer,bot,route}=message;
      const entry=entries.find(({binding:b})=>b.platform===source&&b.botId===bot&&b.accountRef===host&&
        b.fingerprint===route?.fingerprint&&route.reply?.actorId===peer&&allowed(b,peer,route.reply.conversationId));
      if(!entry?.send)throw invalid('渠道已下线或授权已变化',409);
      await entry.send(message);
    }
  };
}
