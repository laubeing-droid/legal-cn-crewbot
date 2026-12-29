import {createDshImProvider} from './upstream.mjs';
import {invalid} from './transport.mjs';

// The DSH provider owns account authorization, platform connections and checked replies.
// Never take over a connection without an explicit account, sender and conversation binding.
export function channels({bindings, receive}){
  const entries=bindings.map(binding=>({binding,state:'offline'}));
  let detach;
  function attach(service){
    detach?.();
    const active=new AbortController();
    const cleanup=[];
    const {signal}=active;
    detach=()=>{
      if(signal.aborted)return;
      active.abort();
      for(const release of cleanup.splice(0))release();
      for(const entry of entries){entry.state='offline'; delete entry.send;}
    };
    for(const entry of entries){
      const {platform,botId,accountRef,fingerprint,senders,conversations}=entry.binding;
      const provider=createDshImProvider(service,platform);
      entry.state='connecting';
      async function bind(){
        const info=await service.describeBot(accountRef);
        if(!provider?.consume||!provider.reply||!info.connected||info.channel!==platform||info.botId!==accountRef||info.account.fingerprint!==fingerprint)
          throw invalid('渠道身份未通过核对');
        const release=await provider.consume({accountRef,fingerprint,signal,async onEvent(event,signal){
          signal.throwIfAborted();
          if(!active.signal.aborted&&event.actor.kind==='user'&&senders.includes(event.actor.id)&&
            conversations.includes(event.conversation.id)&&(event.conversation.kind==='dm'||event.mentionedAccount)){
            receive({source:platform,bot:botId,peer:event.actor.id,host:accountRef,body:event.text,
              remoteId:event.messageId,route:{fingerprint,reply:event.reply}});
          }
          return {accepted:true};
        }});
        if(signal.aborted)return release();
        cleanup.push(release);
        entry.send=async({route,body})=>{
          const result=await provider.reply({accountRef,fingerprint,route:route.reply,text:body,
            signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
          if(!result?.accepted)throw invalid('未收到渠道回执',409);
        };
        entry.state='online';
      }
      void bind().catch(()=>{if(!signal.aborted)entry.state='failed';});
    }
    return detach;
  }
  return {
    attach,close:()=>detach?.(),
    state:()=>entries.map(({state,binding:{platform,botId}})=>({platform,botId,state})),
    async send(message){
      const {source,host,peer,bot,route}=message;
      const entry=entries.find(({binding:b})=>b.platform===source&&b.botId===bot&&b.accountRef===host&&
        b.fingerprint===route.fingerprint&&b.senders.includes(peer)&&b.conversations.includes(route.reply.conversationId));
      if(!entry?.send)throw invalid('渠道已下线或授权已变化',409);
      await entry.send(message);
    }
  };
}
