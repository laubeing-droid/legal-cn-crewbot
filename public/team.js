const $=id=>document.getElementById(id);
const token=(window.crewbotDeviceToken || localStorage.getItem('pangdun-token')),roomId=new URLSearchParams(location.search).get('room');
let bots=[],request,submitting=false,painted='';
const form=$('team-form'),steps=$('team-steps');
function el(tag,val){const n=document.createElement(tag);if(val)n.textContent=val;return n;}
async function api(path,body){
 const r=await fetch(path,{headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},...(body?{method:'POST',body:JSON.stringify(body)}:{})});
 const result=await r.json();if(!r.ok)throw Error(result.error??'未收到成功回执');return result;
}
function warning(text=''){$('team-error').textContent=text;}
function add(){
 if(steps.children.length>=6)return;
 const group=el('fieldset'),legend=el('legend','步骤 '+(steps.children.length+1)),sel=el('select'),instruction=el('textarea');
 sel.setAttribute('aria-label','交给的同事');instruction.setAttribute('aria-label','本步交付要求');
 instruction.required=true;instruction.rows=2;instruction.maxLength=2000;
 for(const bot of bots){const option=el('option',bot.name);option.value=bot.id;option.defaultSelected=bots.indexOf(bot)===Math.min(steps.children.length,bots.length-1);sel.append(option);}
 sel.selectedIndex=Math.min(steps.children.length,bots.length-1);
 instruction.placeholder='写下这一步需要交付的内容…';
 const remove=el('button','移除步骤 '+(steps.children.length+1));remove.type='button';
 remove.addEventListener('click',()=>{
  if(steps.children.length<=2 || steps.lastElementChild!==group)return;
  if(instruction.value&&!confirm('确认删除这一步和已填写的内容？'))return;
  group.remove();syncSteps();
  $('step-add').focus();
 });
 group.append(legend,sel,instruction,remove);steps.append(group);syncSteps();
}
function syncSteps(){
 for(const group of steps.children)group.querySelector('button').hidden=steps.children.length<=2 || group!==steps.lastElementChild;
 $('step-add').disabled=steps.children.length>=6;
}
const states={queued:'排队中',working:'进行中',completed:'已完成',blocked:'受阻',awaiting_approval:'需要审批',interrupted:'未知'};
function overview(teams){
 const signature=JSON.stringify(teams);if(signature===painted)return;painted=signature;
 const cards=teams.map(job=>{
  const article=el('article');article.className='task';
  article.append(el('h2','协作 '+job.id.slice(0,8)+' · '+(states[job.state]??job.state)));
  const order=el('ol');
  for(let i=0;i<job.plan.length;i++){const plan=job.plan[i],step=job.jobs[i];order.append(el('li',(bots.find(b=>b.id===plan.botId)?.name??plan.botId)+'：'+plan.instruction+'｜'+(step?states[step.state]??step.state:'待派')));}
  article.append(order);
  if(job.final)article.append(el('p','最终结论 · '+job.final.reason),el('small','交付编号 '+job.final.messageId));
  const link=el('a','打开此群任务明细与审批');link.href='/work?room='+encodeURIComponent(roomId);article.append(link);
  return article;
 });
 $('team-items').replaceChildren(...cards);
}
async function refresh(){try{overview((await api('/api/team?room='+encodeURIComponent(roomId))).teams);}catch(e){warning(e.message);}}
$('step-add').addEventListener('click',()=>{add();steps.lastElementChild.querySelector('select').focus();});
form.addEventListener('submit',async e=>{
 e.preventDefault();if(submitting||bots.length<2)return;
 const data=Array.from(steps.children).map(g=>({botId:g.querySelector('select').value,instruction:g.querySelector('textarea').value}));
 if(!confirm('确认按顺序交给 '+data.length+' 位同事协作？可能产生模型费用。'))return;
 $('team-status').textContent='正在安排协作…';
 const key=JSON.stringify(data);if(request?.key!==key)request={key,id:crypto.randomUUID()};
 submitting=true;$('team-submit').disabled=true;warning();
 try{await api('/api/team',{roomId,requestId:request.id,steps:data});request=null;await refresh();$('team-status').textContent='已安排协作，请在下方查看进度。';form.reset();}
 catch(err){$('team-status').textContent='未收到确认。';warning(err.message+'；同样的安排再次发送会复用原编号。');}
 finally{submitting=false;$('team-submit').disabled=false;}
});
(async()=>{
 if(!token||!roomId){warning('请先登录并从一个群聊打开。');return;}
 try{
  const state=await api('/api/state'),room=state.rooms.find(r=>r.id===roomId&&r.kind==='group');
  if(!room){warning('没有找到对应群聊。');return;}
  $('team-back').href='/?room='+encodeURIComponent(roomId);
  bots=state.bots.filter(b=>room.members.includes(b.id)&&['api','synthetic'].includes(b.backend));
  if(bots.length<2){warning('群里至少要有两位可执行任务的同事。');return;}
  $('team-status').textContent='当前群聊 · '+room.name;add();add();$('team-submit').disabled=false;
  await refresh();
  // D1：轮询已删；进度由 SSE 推送驱动，断线时一次性全量恢复。
  const Crew=globalThis.CrewUI;
  let down=false;
  if(Crew)Crew.connectEvents({
   onStatus(s){if(s==='live')down=false;else if(s==='down'&&!down){down=true;void refresh();}},
   onEvent(e){const type=e.type||e.topic||e.event||'';if(/^(task\.|team\.|message)/.test(type))void refresh();}
  });
 }catch(e){warning(e.message);}
})();
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&token&&roomId)void refresh();});
