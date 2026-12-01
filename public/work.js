const $=s=>document.getElementById(s);
const token=sessionStorage.getItem('pangdun-token');
const texts={queued:'排队',running:'执行中',awaiting_approval:'等你批准',completed:'已完成',denied:'你已拒绝',blocked:'受阻',interrupted:'中断，结果未知'};
const bots=new Map();
const pending=new Set();
let submitting=false, serial=0, lastPreview='';
function text(tag,value){const e=document.createElement(tag);e.textContent=value;return e;}
async function api(path,body,wantsText=false){
 const r=await fetch(path,{headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},
  ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
 if(!r.ok)throw Error((await r.json().catch(()=>({}))).error||'未能确认结果，请刷新再操作');
 return wantsText?r.text():r.json();
}
function show(error){$('work-error').textContent=error?.message||'';}
function button(title,fn){const el=text('button',title);el.type='button';el.className='quiet';el.addEventListener('click',fn);return el;}
function draw(tasks){
 const signature=JSON.stringify(tasks);
 if(lastPreview===signature)return;
 lastPreview=signature;
 const out=tasks.map(t=>{
  const card=document.createElement('article');card.className='task';
  card.append(text('h3',t.goal),text('p',(bots.get(t.botId)||t.botId)+' · '+(texts[t.state]||t.state)+' · '+t.step+' 轮'));
  if(t.error)card.append(text('p',t.error));
  if(t.result)card.append(text('pre',t.result));
  if(t.approval){
   card.append(text('p',t.approval.reason),text('p','目标：'+t.approval.call.args.path),text('pre',t.approval.call.args.content??''));
   for(const allow of [true,false]){
    const el=button(allow?'批准这次写入':'拒绝',async()=>{
     if(pending.has(t.id))return;
     pending.add(t.id);el.disabled=true;
     try{await api('/api/work/'+t.id+'/approval',{argHash:t.approval.argHash,allow});await poll();}
     catch(e){show(e);}finally{pending.delete(t.id);el.disabled=false;}
    });
    card.append(el);
   }
  }
  const evidence=document.createElement('details');
  evidence.append(text('summary','查看工具证据和审批记录'));
  const pre=text('pre','');evidence.append(pre);
  evidence.addEventListener('toggle',async()=>{if(evidence.open)try{pre.textContent=await api('/api/work/'+t.id+'/events',undefined,true);}catch(e){pre.textContent=e.message;}});
  card.append(evidence);return card;
 });
 $('work-tasks').replaceChildren(...out);
}
async function poll(){
 const n=++serial;
 try{const r=await api('/api/work');if(n===serial)draw(r.tasks);}
 catch(e){if(n===serial)show(e);}
}
let draft;
$('work-form').addEventListener('submit',async e=>{
 e.preventDefault();if(submitting||!token)return;
 const botId=$('worker').value, goal=$('goal').value.trim();
 if(!goal||!botId)return;
 if(draft?.goal!==goal||draft?.botId!==botId)draft={botId,goal,requestId:crypto.randomUUID()};
 submitting=true;$('work-submit').disabled=true;show(null);
 try{await api('/api/work',draft);draft=undefined;$('goal').value='';await poll();}
 catch(e){show(e);}finally{submitting=false;$('work-submit').disabled=false;}
});
async function launch(){
 if(!token){$('work-submit').disabled=true;show(new Error('先回会话输入访问口令。'));return;}
 try{
  const state=await api('/api/state');
  for(const b of state.bots){
   bots.set(b.id,b.name);
   if(!['api','synthetic'].includes(b.backend))continue;
   const opt=text('option',b.name);opt.value=b.id;$('worker').append(opt);
  }
  await poll();
  setInterval(()=>{if(!document.hidden)void poll();},2300);
 }catch(e){show(e);}
}
void launch();
