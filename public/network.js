import './devices.js';
const el=id=>document.getElementById(id);
const node=(tag,content,cls='')=>Object.assign(document.createElement(tag),{textContent:content,className:cls});
const names={
  online:'已连接',offline:'未连接',connecting:'连接中',failed:'失败',pending:'待接单',result:'已收到结果',accepted:'已接单',
  dismissed:'已忽略',sending:'发送中',unknown:'送达待核对',sent:'已送达',queued:'已排队',running:'执行中',
  awaiting_approval:'等你批准',completed:'已完成',blocked:'受阻',stopping:'停手中',stopped:'已停手',
  feishu:'飞书 / Lark',qq:'QQ',weixin:'微信',discord:'Discord',slack:'Slack'
};
const name=value=>names[value]??value;
const label=peer=>peer.name+' · '+peer.origin;
let busy=false, view, retry, revision;

async function api(payload){
  const token=(window.crewbotDeviceToken || localStorage.getItem('pangdun-token'));
  if(!token)throw Error('请在本页绑定手机或回会话登录。');
  const response=await fetch('/api/network',{
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    ...(payload?{method:'POST',body:JSON.stringify({...payload,confirmed:true})}:{}),
    cache:'no-store'
  });
  const data=await response.json();
  if(!response.ok)throw Error(data.error||'未收到成功回执');
  return data;
}

async function request(payload,notice){
  if(busy)return false;
  busy=true;el('problem').textContent='';el('notice').textContent='处理中…';
  try{
    const state=await api(payload);
    render(state);
    if(payload?.action==='send'){
      const receipt=state.messages.find(m=>m.direction==='out'&&m.remoteId===payload.requestId);
      if(receipt?.state!=='sent'){
        if(receipt?.state==='failed')retry=null;
        throw Error('没有确认送达，草稿已保留。');
      }
    }
    el('notice').textContent=state.enabled?notice:'跨机协作未启用';
    return true;
  }catch(error){
    el('notice').textContent='未确认完成';
    el('problem').textContent=error.message+' 请刷新核对后再操作。';
    return false;
  }finally{busy=false;}
}
function button(label,listener,cls=''){
  const b=node('button',label,cls);b.type='button';b.addEventListener('click',listener);return b;
}
async function admit(peer){
  if(!peer?.name||!peer.publicKey||!peer.origin){el('problem').textContent='请粘贴完整的配对信息。';return;}
  if(!confirm('已通过另一条可信渠道核实主机和公钥？\n'+label(peer)+'\n'+peer.publicKey+'\n批准后，对方能查看开放岗位并留言。'))return;
  if(await request({action:'admit',peer},'已批准。请确认对方也批准了本机，再刷新联系人。'))el('invitation').value='';
}
el('pair-form').onsubmit=e=>{
  e.preventDefault();
  try{void admit(JSON.parse(el('invitation').value));}
  catch{el('problem').textContent='配对信息无法识别，请从另一台电脑重新复制。';}
};
el('copy').onclick=async()=>{
  try{await navigator.clipboard.writeText(el('own').value);el('notice').textContent='已复制本机配对信息';}
  catch{el('own').select();el('notice').textContent='已选中配对信息，请手动复制。';}
};
el('send').onsubmit=async e=>{
  e.preventDefault();
  const body=el('body').value.trim();
  if(!body)return;
  const [host,peer]=JSON.parse(el('to').value),bot=el('from').value;
  if(!confirm('将以 '+bot+' 身份发给 '+el('to').selectedOptions[0].textContent+'？\n'+body))return;
  const same=retry&&retry.host===host&&retry.peer===peer&&retry.bot===bot&&retry.body===body;
  if(!same||view.messages.some(m=>m.remoteId===retry.requestId&&m.state==='failed'))
    retry={action:'send',host,peer,bot,body,requestId:crypto.randomUUID()};
  if(await request(retry,'请查看最新送达状态。')){
    retry=null;el('body').value='';
  }
};
async function previewFile(m,file,remote){
  const dialog=el('send-file');
  if(busy||dialog.open)return;
  el('problem').textContent='';
  el('notice').textContent='正在读取原交付版本…';
  try{
    const response=await fetch(CrewUI.downloadUrl(m.task,file.path),{
      headers:{Authorization:'Bearer '+CrewUI.token()},cache:'no-store',redirect:'error'});
    if(!response.ok)throw Error('原文件暂时无法读取');
    const body=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await response.arrayBuffer());
    if(!body.trim()||body.length>20000)throw Error('只能回传非空的纯文本，最多 2 万字。请在承办端领取完整文件。');
    if(dialog.open)return;
    el('notice').textContent='';
    el('send-file-name').textContent=file.path+' · '+file.bytes+' 字节';
    el('send-file-to').textContent='接收方为 '+remote+'。将通过私信回传以下全文，请核对接收方和内容。';
    el('send-file-body').textContent=body;
    el('send-file-confirm').onclick=()=>{
      dialog.close();
      void request({action:'reply',id:m.id,body,requestId:crypto.randomUUID(),artifact:{path:file.path,sha256:file.sha256}},'已请求回传正文，请核对送达状态。');
    };
    dialog.showModal();
    el('send-file-body').scrollTop=0;
  }catch(error){el('notice').textContent='未发送';el('problem').textContent=error.message;}
}
el('send-file').addEventListener('close',()=>{
  el('send-file-body').textContent='';el('send-file-confirm').onclick=null;
});
function card(m){
  const incoming=m.direction==='in';
  const peer=m.source==='bot'?(view.paired.find(p=>p.hostId===m.host)?.name||m.host):name(m.source);
  const remoteName=view.contacts.find(c=>c.hostId===m.host&&c.botSlug===m.peer)?.displayName||m.peer;
  const remote=peer+' / '+remoteName;
  const local=view.directory.find(b=>b.botSlug===m.bot)?.displayName||m.bot;
  const item=node('article','','task work-card');
  const status=m.taskState||m.state;
  item.append(node('span',name(status),['unknown','failed','blocked'].includes(status)?'work-warning':'work-badge'),
    node('h3',incoming?remote+' → '+local:local+' → '+remote),
    node('time',new Date(m.at).toLocaleString(),'work-meta'),node('p',m.body,'work-goal'));
  const actions=node('div','','work-actions');
  if(incoming&&m.state==='pending'){
    const requireFile=node('input','');requireFile.type='checkbox';
    if(m.source==='bot'){
      const option=node('label','接单后必须交付文件');option.prepend(requireFile);actions.append(option);
    }
    actions.append(button('接单',()=>{
      if(confirm('请确认来信内容可信。交给 '+m.bot+' 执行？将使用该岗位已有权限和预算，回执另行确认发送。\n'+m.body))
        void request({action:'accept',id:m.id,requireArtifact:requireFile.checked},'已接单，请在任务页处理审批。');
    },'primary'),button('忽略',()=>{
      if(confirm('忽略这条来信并保留记录？'))void request({action:'dismiss',id:m.id},'来信已忽略');
    }));
  }
  if(incoming&&m.state==='result'&&m.source==='bot'){
    const link=node('a','保存回传正文','work-link');
    link.href='/api/network/receipts/'+encodeURIComponent(m.id);link.download='CrewBot-result.txt';actions.append(link);
  }
  if(!incoming&&m.state==='unknown'&&!el('owner').hidden){
    for(const received of [true,false]){
      const choice=received?'确认对方已收到':'确认对方未收到';
      actions.append(button(choice,()=>{
        if(confirm('已向 '+remote+' 核实？'+choice+'后仅更新本机记录，不会重新发送。'))
          void request({action:'reconcile',id:m.id,received},'已记录核对结果，没有重复发送。');
      }));
    }
  }
  if(m.reviewedAt)item.append(node('p','已人工核对 '+new Date(m.reviewedAt).toLocaleString(),'work-meta'));
  if(m.task){
    const link=node('a','查看工单 '+m.task.slice(0,8));link.href='/work?task='+encodeURIComponent(m.task);actions.append(link);
  }
  if(m.result){
    item.append(node('p',m.result,'work-preview work-goal'));
    const previous=view.messages.find(x=>x.direction==='out'&&x.parent===m.id&&x.state!=='failed');
    if(previous)actions.append(node('span','回传'+name(previous.state),'work-meta'));
    else {
      for(const file of m.artifacts||[])actions.append(button('核对并回传正文 · '+file.path,()=>previewFile(m,file,remote)));
      actions.append(button('回传结果',()=>{
        if(confirm('将以下回复发回 '+remote+'？仅发送回复文字。\n'+m.result))
          void request({action:'reply',id:m.id,body:m.result,requestId:crypto.randomUUID()},'已请求回传，请核对送达状态。');
      },'primary'));
    }
  }
  item.append(actions);return item;
}
function updateOptions(id,items){
  const select=el(id), prior=select.value;select.replaceChildren(...items);
  if(items.some(item=>item.value===prior))select.value=prior;
}
const stamp=s=>JSON.stringify(s.messages?.map(m=>[m.id,m.state,m.taskState]));
function render(state){
  view=state;revision=stamp(state);
  el('setup').hidden=!!state.enabled;el('live').hidden=!state.enabled;
  if(!state.enabled){el('setup').hidden=el('owner').hidden;return;}
  el('name').textContent=state.self.name;
  el('status').textContent=[
    state.self.origin.startsWith('http://127.')?'仅本机连接':state.self.origin,
    '开放岗位 '+(state.directory.map(bot=>bot.displayName).join('、')||'无'),
    '在线联系人 '+state.contacts.length,
    ...(state.tailscale==='off'?[]:['Tailscale '+(state.tailscale==='on'?'可用':'未连通')]),
    ...(state.connect?['Connect 已配置']:[]),
    ...(state.discovery==='error'?['局域网发现失败，请手动配对']:[]),
    ...state.im.map(i=>name(i.platform)+' / '+i.botId+' '+name(i.state))
  ].join(' · ');
  const owner=!el('owner').hidden;
  el('pair').hidden=!owner;
  el('own').value=owner?JSON.stringify(state.self):'';
  if(owner&&!state.paired.length)el('pair').open=true;
  el('nearby').replaceChildren(...state.candidates.map(p=>button('附近 · '+label(p),()=>admit(p))));
  el('paired').replaceChildren(...state.paired.map(p=>{
    const row=node('div','','work-actions');
    row.append(node('p',(owner?label(p):p.name)+' · '+(state.contacts.some(c=>c.hostId===p.hostId)?'在线':'等待对方上线或批准'),'work-muted work-code'));
    if(owner)row.append(
      button('撤销对 '+p.name+' 的许可',()=>{
        if(confirm('撤销 '+label(p)+' 的主机许可？已接单任务需另行停止。'))
          void request({action:'revoke',host:p.hostId},'主机许可已撤回');
      }));return row;
  }));
  el('composer').hidden=!state.directory.length||!state.contacts.length;
  updateOptions('from',state.directory.map(b=>new Option(b.displayName,b.botSlug)));
  updateOptions('to',state.contacts.map(c=>new Option(
    (state.paired.find(p=>p.hostId===c.hostId)?.name||c.hostId)+' / '+c.displayName+' ('+c.botSlug+')',
    JSON.stringify([c.hostId,c.botSlug]))));
  el('empty').hidden=!!state.messages.length;
  el('mail').replaceChildren(...state.messages.map(card));
}
el('refresh').onclick=()=>request({action:'refresh'},'已刷新联系人和工单。');
if(el('redeem').hidden)await request(null,'已读取设备和最近往来。');
else el('notice').textContent='在主机登录后，打开跨机协作生成一次性配对码。';
if(view?.enabled)setInterval(async()=>{
  if(busy||document.hidden)return;
  try{
    const latest=await api();
    if(!busy&&stamp(latest)!==revision)el('notice').textContent='有新消息或工单更新，请刷新查看。';
  }catch{if(!busy)el('notice').textContent='连接中断，请刷新后核对进度。';}
},15000);
