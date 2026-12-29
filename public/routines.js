const $=id=>document.getElementById(id);
const token=(window.crewbotDeviceToken || localStorage.getItem('pangdun-token'));
let bots=[];
function requestId(){return globalThis.crypto.randomUUID?.()||[...globalThis.crypto.getRandomValues(new Uint8Array(16))].map(b=>b.toString(16).padStart(2,'0')).join('');}
async function api(path,body){
 const r=await fetch(path,{headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
 const result=await r.json();if(!r.ok)throw Error(result.error??'未收到成功回执');return result;
}
function warning(text=''){$('routine-error').textContent=text;}
const OUTCOMES={fired:'已投递',skipped_busy:'前次未完，本周期跳过',skipped_stale:'错过周期，未补发',paused_blocked:'受阻，已暂停',deliver_failed:'投递失败'};
const when=v=>{const t=Date.parse(v);return Number.isFinite(t)?new Date(t).toLocaleString():v;};
function runLine(run){
 const label=OUTCOMES[run.outcome]??run.outcome;
 const ref=run.ticketId?' · 工单 '+run.ticketId.slice(0,8):'';
 return when(run.firedAt)+' · '+label+ref;
}
function card(routine){
 const bot=bots.find(b=>b.id===routine.botId);
 const article=document.createElement('article');article.className='task';
 const head=document.createElement('div');head.className='task-header';
 head.append(Object.assign(document.createElement('h3'),{textContent:routine.title}),
  Object.assign(document.createElement('span'),{className:'task-status',textContent:routine.enabled?'启用中':'已暂停'}));
 article.append(head);
 article.append(Object.assign(document.createElement('p'),{className:'work-meta',
  textContent:(bot?bot.name:routine.botId)+' · 每 '+routine.intervalMinutes+' 分钟 · 下次 '+when(routine.nextAt)}));
 article.append(Object.assign(document.createElement('p'),{textContent:routine.goal}));
 article.append(Object.assign(document.createElement('p'),{className:'work-muted',textContent:'最近回执：'+(routine.receipt??'暂无')}));
 const runs=routine.runs??[];
 if(runs.length){
  const list=document.createElement('ul');
  for(const run of runs){const li=document.createElement('li');li.className='work-meta';li.textContent=runLine(run);list.append(li);}
  article.append(Object.assign(document.createElement('p'),{className:'work-meta',textContent:'最近判定（每次留档）'}),list);
 }
 const toggle=document.createElement('button');toggle.type='button';
 toggle.textContent=routine.enabled?'暂停':'启用';
 toggle.addEventListener('click',async()=>{
  toggle.disabled=true;warning();
  try{
   const enabled=!routine.enabled;
   if(enabled&&!confirm('确认启用此例程？自动交办可能产生模型费用。')){toggle.disabled=false;return;}
   await api('/api/routines/'+encodeURIComponent(routine.id)+'/enabled',{enabled,confirmed:true});
   await refresh();$('routine-status').textContent=routine.title+(enabled?' 已启用':' 已暂停');
  }catch(err){warning('例程启停未完成：'+err.message);toggle.disabled=false;}
 });
 article.append(toggle);
 return article;
}
async function refresh(){
 warning();
 try{
  const list=(await api('/api/routines')).routines||[];
  $('routine-list').replaceChildren(...(list.length?list.map(card):[document.createTextNode('还没有例程。')]));
 }catch(err){warning('例程列表未刷新：'+err.message);}
}
(async()=>{
 if(!token){warning('请先回首页登录。');return;}
 try{
  const state=await api('/api/state');
  bots=state.bots.filter(b=>['api','synthetic'].includes(b.backend));
  const select=$('routine-bot');
  select.replaceChildren(...bots.map(b=>{const o=document.createElement('option');o.value=b.id;o.textContent=b.name+'（'+b.id+'）';return o;}));
  if(!bots.length){warning('先在岗位页保存一个可用岗位，再建例程。');$('routine-create').disabled=true;}
  await refresh();
  const Crew=globalThis.CrewUI;
  if(Crew)Crew.connectEvents({
   onStatus(s){if(s==='down')void refresh();},
   onEvent(e){const type=e.type||e.topic||e.event||'';if(/^routine\./.test(type))void refresh();}
  });
 }catch(err){warning(err.message);}
})();
$('routine-refresh').addEventListener('click',()=>void refresh());
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&token)void refresh();});
$('routine-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if($('routine-create').disabled)return;
 const botId=$('routine-bot').value;
 const input={botId,title:$('routine-title').value.trim(),goal:$('routine-goal').value.trim(),intervalMinutes:Number($('routine-interval').value)};
 if(!botId){$('routine-status').textContent='先保存岗位，再建例程。';return;}
 if(!input.title||!input.goal||!Number.isInteger(input.intervalMinutes)||input.intervalMinutes<15||input.intervalMinutes>10080){$('routine-status').textContent='请填名称、目标与 15–10080 的整数分钟。';return;}
 $('routine-create').disabled=true;$('routine-status').textContent='';warning();
 try{
  await api('/api/routines',{...input,requestId:requestId()});
  $('routine-title').value='';$('routine-goal').value='';
  $('routine-status').textContent='已建例程（默认暂停），启用前不会发任务。';
  await refresh();
 }catch(err){warning('例程未建成：'+err.message);}
 finally{$('routine-create').disabled=false;}
});
