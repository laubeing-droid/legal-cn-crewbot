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

async function api(payload,file){
  const token=(window.crewbotDeviceToken || localStorage.getItem('pangdun-token'));
  if(!token)throw Error('请在本页绑定手机或回会话登录。');
  const headers={Authorization:'Bearer '+token};
  let body;
  if(payload){
    const action=JSON.stringify({...payload,confirmed:true});
    if(file){
      if(!file.size||file.size>20*1024*1024)throw Error('请选择非空文件，最大 20 MiB。');
      body=new FormData();body.append('action',action);body.append('file',file);
    }else{headers['Content-Type']='application/json';body=action;}
  }
  const response=await fetch('/api/network',{headers,method:payload?'POST':'GET',body,cache:'no-store',redirect:'error'});
  const data=await response.json();
  if(!response.ok)throw Error(data.error||'未收到成功回执');
  return data;
}

async function request(payload,notice,file){
  if(busy)return false;
  busy=true;el('problem').textContent='';el('notice').textContent='处理中…';
  const panel=payload?.id&&el('mail-'+payload.id)?.querySelector('.network-file');
  let timer,checking=false;
  if(panel&&['collect','accept'].includes(payload.action)){
    const progress=node('span','正在核验文件…','work-meta');
    progress.setAttribute('role','status');panel.append(progress);
    timer=setInterval(async()=>{
      if(checking||!progress.isConnected)return;
      checking=true;
      try{
        const f=(await api()).messages.find(m=>m.id===payload.id)?.attachment;
        if(f)progress.textContent=f.ready?'文件已核验':'已接收 '+Math.floor(100*f.received/f.size)+'%';
      }catch{}finally{checking=false;}
    },1000);
  }
  try{
    const state=await api(payload,file);
    if(payload?.action==='send'||payload?.action==='reply')el('mail-filter').value='all';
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
    if(payload?.action==='collect'||payload?.action==='accept')try{render(await api());}catch{}
    el('problem').textContent=error.message+' 请刷新核对后再操作。';
    return false;
  }finally{clearInterval(timer);busy=false;}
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
  const body=el('body').value.trim(),file=el('dispatch-file').files[0];
  if(file&&body.length>7800){el('problem').textContent='带附件的任务要求请控制在 7800 字以内。';return;}
  if(!body)return;
  const [host,peer]=JSON.parse(el('to').value),bot=el('from').value;
  if(!confirm('将以 '+bot+' 身份发给 '+el('to').selectedOptions[0].textContent+'？\n'+body+(file?'\n附件 '+file.name+' · '+file.size+' 字节':'')))return;
  const same=retry&&retry.file===file&&retry.host===host&&retry.peer===peer&&retry.bot===bot&&retry.body===body;
  if(!same||view.messages.some(m=>m.remoteId===retry.requestId&&m.state==='failed'))
    retry={file,action:'send',host,peer,bot,body,requestId:crypto.randomUUID()};
  if(await request({...retry,file:undefined},'请查看最新送达状态。',file)){
    retry=null;el('body').value='';el('dispatch-file').value='';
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
  item.id='mail-'+m.id;item.tabIndex=-1;
  if(location.hash==='#'+item.id)item.setAttribute('aria-current','true');
  const status=m.taskState||m.state;
  item.append(node('span',name(status),['unknown','failed','blocked'].includes(status)?'work-warning':'work-badge'),
    node('h3',incoming?remote+' → '+local:local+' → '+remote),
    node('time',new Date(m.at).toLocaleString(),'work-meta'),node('p',m.body,'work-goal'));
  const actions=node('div','','work-actions');
  const file=m.attachment;
  if(file){
    const panel=node('div','','network-file');
    const status=file.withdrawn?'已撤回分享':!incoming?(m.state==='sent'?'已分享，等对方领取或核对':'已留存发送原件'):file.ready?'已核验原件':file.received?'已接收 '+file.received+' 字节':'等待领取';
    panel.append(node('strong',file.name),node('p',file.size+' 字节 · '+status,'work-meta'));
    const detail=node('details','');detail.append(node('summary','核对 SHA-256'),node('p',file.hash.slice(7),'work-code'));
    panel.append(detail);
    if(m.workspaceName)panel.append(node('p','岗位工作区  '+m.workspaceName,'work-code'));
    if(incoming&&file.ready){
      const link=node('a','下载 '+file.name,'work-link');
      link.href='/api/network/files/'+m.id+'/'+encodeURIComponent(file.name);link.download=file.name;panel.append(link);
    }else if(incoming&&m.state!=='dismissed'){
      panel.append(button(file.received?'继续领取':'领取文件',()=>{
        if(confirm('从 '+remote+' 领取 '+file.name+' 到本机并核验？不会执行文件。'))
          void request({action:'collect',id:m.id},'已接收并核验，请点击文件名下载。');
      }));
    }else if(!incoming&&!file.withdrawn&&!el('owner').hidden){
      panel.append(button('撤回分享',()=>{
        if(confirm('停止向 '+remote+' 提供此文件？已经领取的副本无法收回。'))
          void request({action:'withdraw',id:m.id},'已停止提供后续下载。');
      }));
    }
    item.append(panel);
  }
  if(incoming&&m.state==='pending'){
    const requireFile=node('input','');requireFile.type='checkbox';
    if(m.source==='bot'){
      const option=node('label','接单后必须交付文件');option.prepend(requireFile);actions.append(option);
    }
    actions.append(button('接单',()=>{
      if(confirm((file?'将核验并导入 '+file.name+' 到承办岗位工作区。岗位工具可能将文件内容发送给所选模型。\n':'')+'请确认来信内容可信。交给 '+m.bot+' 执行？将使用该岗位已有权限和预算，回执另行确认发送。\n'+m.body))
        void request({action:'accept',id:m.id,acceptHash:file?.hash,requireArtifact:requireFile.checked},'已接单，请在任务页处理审批。');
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
      for(const artifact of m.artifacts||[]){
        actions.append(button('发送已核验文件 · '+artifact.path,()=>{
          if(confirm('向 '+remote+' 分享 '+artifact.path+'（'+artifact.bytes+' 字节）和以下回执？\n'+m.result))
            void request({action:'reply',id:m.id,requestId:crypto.randomUUID(),body:m.result,artifact,transfer:true},'已发出文件分享。');
        }));
        if(artifact.bytes<=60000)actions.append(button('核对并回传正文 · '+artifact.path,()=>previewFile(m,artifact,remote)));
      }
      if(m.source==='bot'){
        const choose=node('input','');choose.type='file';choose.setAttribute('aria-label','选择本机交付件');
        const more=node('details','','work-evidence');
        more.append(node('summary','另选本机交付件'),node('p','选择经你核对的文件，随原单回执发送。最大 20 MiB。','work-muted'),choose,
          button('确认交付文件',()=>{
            const picked=choose.files[0];
            if(!picked){el('problem').textContent='请先选择交付文件。';choose.focus();return;}
            if(confirm('向 '+remote+' 分享本人选择的 '+picked.name+'（'+picked.size+' 字节）和以下回执？\n'+m.result))
              void request({action:'reply',id:m.id,requestId:crypto.randomUUID(),body:m.result},'已发出文件分享。',picked);
          }));
        item.append(more);
      }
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
const stamp=s=>JSON.stringify(s.messages?.map(m=>[m.id,m.state,m.taskState,m.attachment?.received,m.attachment?.withdrawn]));
function renderMail(){
  const scope=el('mail-filter').value;
  const messages=view.messages.filter(m=>{
    if(scope==='reply')return m.result&&!view.messages.some(r=>r.direction==='out'&&r.parent===m.id&&r.state!=='failed');
    if(scope==='check')return m.state==='unknown'||m.taskState==='failed'||m.taskState==='blocked';
    return scope==='all'||m.state===scope;
  });
  el('empty').hidden=!!messages.length;
  el('empty').textContent=scope==='all'?'还没有消息。双方配对后刷新，即可选择在线岗位。':'没有符合条件的往来。';
  el('mail').replaceChildren(...messages.map(card));
}
el('mail-filter').onchange=renderMail;
function render(state){
  view=state;revision=stamp(state);
  el('network-links').hidden=!state.enabled;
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
  el('compose-link').hidden=el('composer').hidden;
  const waiting=state.messages.filter(m=>m.state==='pending').length;
  el('inbox-link').textContent=waiting?'待接单 '+waiting+' · 往来与工单':'往来与工单';
  renderMail();
}
el('refresh').onclick=()=>request({action:'refresh'},'已刷新联系人和工单。');
if(el('redeem').hidden)await request(null,'已读取设备和最近往来。');
else el('notice').textContent='在主机登录后，打开跨机协作生成一次性配对码。';
if(/^#mail-[a-f0-9]{64}$/.test(location.hash)){
  const match=el(location.hash.slice(1));
  if(match){match.focus();match.scrollIntoView({block:'center'});}
  else el('problem').textContent='这条来信不在近期记录中。';
}
if(view?.enabled)setInterval(async()=>{
  if(busy||document.hidden)return;
  try{
    const latest=await api();
    if(!busy&&stamp(latest)!==revision)el('notice').textContent='有新消息或工单更新，请刷新查看。';
  }catch{if(!busy)el('notice').textContent='连接中断，请刷新后核对进度。';}
},15000);
