const $=i=>document.getElementById(i);
let token="";
try{token=(window.crewbotDeviceToken || localStorage.getItem('pangdun-token'))||"";}catch{}
let revision,bots=[],saving=false;
const fields={id:'id',name:'name',role:'role',title:'title',avatar:'avatar',visibility:'visibility',model:'model',baseUrl:'url',keyEnv:'key',protocol:'protocol'};
// 工具注册表：镜像 src/crew/actions.mjs 的 ACTIONS 枚举（服务端仍为最终裁决）。
const TOOLS=['read_file','web_fetch','web_search','browser_open','browser_read','create_file','edit_file','delete_file','run_command','mcp_call','webhook_post','browser_click','browser_fill','browser_submit','create_routine','computer_use'];
const TOOL_LABELS={read_file:'读取文件',web_fetch:'抓取网页',web_search:'网页搜索',browser_open:'打开网页',browser_read:'读取网页',create_file:'新建文件',edit_file:'修改文件',delete_file:'删除文件',run_command:'运行命令',mcp_call:'MCP 调用',webhook_post:'Webhook 外发',browser_click:'网页点击',browser_fill:'网页填写',browser_submit:'网页提交',create_routine:'新建暂停的例程',computer_use:'电脑操作（需本机配置）'};
function report(v){$('bot-error').textContent=v||'';}
// 密钥引用只跟随当前接口源。路径、大小写和默认端口的等价写法可保留原配置。
const keyHint=document.createElement('p');
keyHint.id='credential-note';keyHint.className='work-warning';keyHint.hidden=true;
keyHint.setAttribute('role','status');
$('bot-key').after(keyHint);
for(const id of ['bot-url','bot-key'])$(id).setAttribute('aria-describedby',keyHint.id);
let keyOrigin;
function resetKeyHint(){keyHint.hidden=true;keyHint.textContent='';}
function apiOrigin(){
 try{return new URL($('bot-url').value.trim()).origin;}
 catch{return '';}
}
function clearMovedKey(){
 const next=apiOrigin();
 if(next===keyOrigin)return false;
 keyOrigin=next;
 if(!$('bot-key').value)return false;
 $('bot-key').value='';
 keyHint.hidden=false;
 keyHint.textContent='接口地址已变化，已清空原密钥引用。若新接口需要密钥，请填写它专用的环境变量名。';
 return true;
}
for(const event of ['input','change'])$('bot-url').addEventListener(event,clearMovedKey);
$('bot-key').addEventListener('input',()=>{if($('bot-key').value)resetKeyHint();});
async function api(body){
 const res=await fetch('/api/bots',{headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},
  ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
 const j=await res.json();if(!res.ok)throw Error(j.error);return j;
}
function checkedTools(){return TOOLS.filter(n=>$('tool-'+n).checked);}
function paintTools(selected){
 const box=$('tool-registry');
 if(box.dataset.built)return;
 box.dataset.built='1';
 for(const name of TOOLS){
  const label=document.createElement('label');
  const box2=document.createElement('input');
  box2.type='checkbox';box2.id='tool-'+name;box2.value=name;
  label.append(box2,document.createTextNode(TOOL_LABELS[name]||name));
  box.append(label);
 }
 if(selected)for(const name of selected)if($('tool-'+name))$('tool-'+name).checked=true;
}
function populate(id){
 const b=bots.find(v=>v.id===id);
 for(const [field,name] of Object.entries(fields)) $('bot-'+name).value=b?.[field]??(field==='protocol'?'responses':field==='visibility'?'visible':'');
 $('bot-id').readOnly=!!b;
 $('bot-auto-run').disabled=!b;
 $('bot-reasoning').value=b?.reasoningEffort||'';
 $('bot-limit').value=b?.maxOutputTokens??'';
 $('bot-search').checked=b?.webSearch===true;
 $('backend-info').textContent=b?.backend==='synthetic'?'合成演示岗位，不会调用真实模型。':'可使用 DeepSeek 或兼容接口。仅填写服务器上的密钥变量名。';
 if(!b){
   $('bot-model').value='deepseek-chat';$('bot-url').value='https://api.deepseek.com';
   $('bot-key').value='DEEPSEEK_API_KEY';$('bot-protocol').value='chat';
 }
 keyOrigin=apiOrigin();resetKeyHint();
 $('bot-advanced').open=!b;
 $('memory-list').replaceChildren();
 $('memory-form').reset();
 $('memory-import-text').value='';
 $('analyze-list').replaceChildren();
 if(!$('tab-memory').hidden)void loadMemory();
 if(!$('tab-analyze').hidden)void loadAnalyze();
 paintRoutines();
 $('bot-primary').checked=b?.primary===true;
 $('bot-voice').checked=Boolean(b?.voice);
 $('bot-notify').checked=b?.notify===true;
 $('bot-auto-run').checked=b?.auto_run===true;
 paintTools(b?.tools||[]);
 for(const name of TOOLS)$('tool-'+name).checked=(b?.tools||[]).includes(name);
}
function render(r,selected){
 revision=r.revision;bots=r.bots;$('bot-list').replaceChildren();
 const blank=document.createElement('option');blank.value='';blank.textContent='新增岗位';$('bot-list').append(blank);
 for(const b of bots){const o=document.createElement('option');o.value=b.id;o.textContent=b.name+' ('+b.id+')';$('bot-list').append(o);}
 $('bot-list').value=selected??bots[0]?.id??'';populate($('bot-list').value);
 paintRoster();
}
// —— 岗位列表：逐行渲染 + 删除（primary 主岗不可删）——
// 删除走既有 roster 保存接口：{revision,bot:{id,deleted:true},requestId}，
// 响应带 echoedRequestId（契约见 src/server.mjs editRoster）；失败原话上报服务端错误。
let rosterBox=null;
function paintRoster(){
 if(!rosterBox){rosterBox=document.createElement('div');rosterBox.id='roster-list';$('bot-maintenance').append(rosterBox);}
 rosterBox.replaceChildren(...(bots.length?[]:[document.createTextNode('还没有岗位。')]));
 for(const b of bots){
  const row=document.createElement('div');row.className='roster-row';
  row.append(Object.assign(document.createElement('strong'),{textContent:b.name+'（'+b.id+'）'+(b.primary?' · 主岗':'')}));
  if(b.primary!==true){
   const del=document.createElement('button');del.type='button';del.className='quiet';del.textContent='删除';del.setAttribute('aria-label','删除同事 '+b.name);
   del.addEventListener('click',()=>void deleteBot(b,del));
   row.append(del);
  }
  rosterBox.append(row);
 }
}
async function deleteBot(b,btn){
 if(!window.confirm('删除岗位「'+b.name+'」（'+b.id+'）？删除后此岗位不再接任务。'))return;
 btn.disabled=true;
 try{render(await api({revision,bot:{id:b.id,deleted:true},requestId:requestId()}));report('已删除岗位 '+b.id+'。');}
 catch(err){report(err.message);}
 finally{btn.disabled=false;}
}
$('bot-list').addEventListener('change',()=>populate($('bot-list').value));
$('new-bot').addEventListener('click',()=>{activate('profile');$('bot-list').value='';populate('');$('bot-id').focus();});
$('bot-form').addEventListener('submit',async e=>{
 e.preventDefault();if(saving||revision===undefined)return;
 // 自动填充等路径可能未发送 input 或 change。先显示提示，核对后再保存。
 if(clearMovedKey()){
  activate('profile');$('bot-advanced').open=true;$('bot-key').focus();return;
 }
 const bot={};
 for(const [field,name] of Object.entries(fields)) bot[field]=$('bot-'+name).value.trim();
 const existing=bots.find(b=>b.id===bot.id);
 if(!existing)bot.backend='api';
 bot.primary=$('bot-primary').checked;
 bot.voice=$('bot-voice').checked?(existing?.voice||{provider:'doubao-realtime'}):null;
 bot.notify=$('bot-notify').checked;
 bot.tools=checkedTools();
 bot.reasoningEffort=$('bot-reasoning').value||null;
 bot.maxOutputTokens=$('bot-limit').value?Number($('bot-limit').value):null;
 bot.webSearch=$('bot-search').checked;
 if(!existing && $('bot-list').value==='') {
   if(!window.confirm('确认新增同事「'+bot.name+'」？请核对模型地址和工具权限。'))return;
 } else if(existing && $('bot-list').value!==existing.id){report('该标识已存在，请换一个。');return;}
 if($('bot-notify').checked&&typeof Notification==='function'&&Notification.permission==='default')void Notification.requestPermission();
 saving=true;$('tool-save').disabled=$('bot-save').disabled=true;
 try{render(await api({revision,bot}),bot.id);report('已保存。旧任务若绑定了不同的模型或权限，请核对后另开。');}
 catch(err){report(err.message+'。若配置已变，刷新后再编辑。');}
 finally{saving=false;$('tool-save').disabled=$('bot-save').disabled=false;}
});
// —— 自动运行总开关（岗位级）＋三档图例：独立于工具白名单勾选区，显式打开、随时撤销 ——
// 仅为已登记的新建工作区文件开启自动运行。
// 切换即时走既有 roster 保存接口：{revision,bot:{id,auto_run},requestId}，失败原话上报。
const autoBox=document.createElement('div');autoBox.id='auto-run-box';autoBox.className='work-form';
const autoLabel=document.createElement('label');autoLabel.htmlFor='bot-auto-run';
const autoCheck=document.createElement('input');autoCheck.type='checkbox';autoCheck.id='bot-auto-run';
autoLabel.append(autoCheck,document.createTextNode('自动新建工作区文件（立即生效）'));
const autoLegend=document.createElement('p');autoLegend.className='work-muted';
autoLegend.textContent='开启后无需审批新建文件。可随时关闭，其他写入和外发仍需逐次审批。';
autoBox.append(autoLabel,autoLegend);
$('tab-tools').append(autoBox);
async function setAutoRun(box){
 const b=bots.find(x=>x.id===$('bot-list').value);
 if(!b||revision===undefined){box.checked=b?.auto_run===true;return;}
 const on=box.checked;
 const text=on?'允许此岗位自动新建工作区文件？其他写入和外发仍需逐次审批。':'关闭后该岗位回到逐次审批。';
 if(!window.confirm(text)){box.checked=!on;return;}
 box.disabled=true;
 try{const data=await api({revision,bot:{id:b.id,auto_run:on},requestId:requestId()});revision=data.revision;bots=data.bots;report(on?'自动运行已开：仅新建工作区文件免审。':'自动运行已关：本岗位回到逐次审批。');}
 catch(err){box.checked=!on;report(err.message);}
 finally{box.disabled=false;}
}
autoCheck.addEventListener('change',()=>void setAutoRun(autoCheck));
// 同事设置页签：方向键、Home、End 与鼠标使用同一切换路径。
const tabs=Array.from(document.querySelectorAll('#bot-tabs .tab'));
function activate(key) {
 for(const tab of tabs){
  const name=tab.dataset.tab;
  const active=name===key;
  tab.setAttribute('aria-selected',String(active));
  tab.tabIndex=active?0:-1;
  $('tab-'+name).hidden=!active;
 }
 if(key==='memory')void loadMemory();
 if(key==='routines')void loadRoutines();
 if(key==='analyze')void loadAnalyze();
}
for(const [i,tab] of tabs.entries()){
 const name=tab.dataset.tab;
 tab.id='select-'+name;
 tab.setAttribute('role','tab');
 tab.setAttribute('aria-controls','tab-'+name);
 $('tab-'+name).setAttribute('aria-labelledby',tab.id);
 tab.addEventListener('click',()=>activate(name));
 tab.addEventListener('keydown',event=>{
  const next={ArrowLeft:i-1,ArrowRight:i+1,Home:0,End:tabs.length-1}[event.key];
  if(next===undefined)return;
  event.preventDefault();
  const target=tabs[(next+tabs.length)%tabs.length];
  activate(target.dataset.tab);
  target.focus();
 });
}
activate('profile');
$('bot-form').addEventListener('invalid',e=>{
 activate('profile');
 const details=e.target.closest('details');
 if(details)details.open=true;
},true);
// —— 技能：纯本地配置（localStorage），不新增执行机制 ——
function skills(){try{const v=JSON.parse(localStorage.getItem('pangdun-skills')||'[]');return Array.isArray(v)?v:[];}catch{return [];}}
function paintSkills(){
 const list=skills();
 $('skill-list').replaceChildren(...(list.length?[]:[document.createTextNode('还没有本机技能。')]));
 for(const skill of list){
  const row=document.createElement('div');row.className='skill-row';
  const name=document.createElement('strong');name.textContent=skill.name;
  const meta=document.createElement('p');meta.className='work-meta';meta.textContent='工具：'+(skill.tools.length?skill.tools.map(n=>TOOL_LABELS[n]||n).join('、'):'无');
  const actions=document.createElement('div');actions.className='work-actions';
  const apply=document.createElement('button');apply.type='button';apply.className='quiet';apply.textContent='套用到当前岗位';
  apply.addEventListener('click',()=>{
   $('bot-role').value=skill.role||'';
   paintTools();
   for(const t of TOOLS)$('tool-'+t).checked=skill.tools.includes(t);
   report('已套用技能「'+skill.name+'」，记得点「保存岗位」才生效。');
  });
  const del=document.createElement('button');del.type='button';del.className='quiet';del.textContent='删除';
  del.addEventListener('click',()=>{
   if(!window.confirm('确认删除技能「'+skill.name+'」？'))return;
   try{localStorage.setItem('pangdun-skills',JSON.stringify(skills().filter(s=>s.name!==skill.name)));}catch{}
   paintSkills();
  });
  actions.append(apply,del);
  row.append(name,meta,actions);
  $('skill-list').append(row);
 }
}
$('skill-form').addEventListener('submit',e=>{
 e.preventDefault();
 const name=$('skill-name').value.trim();
 if(!name)return;
 const entry={name,role:$('bot-role').value,tools:checkedTools()};
 const rest=skills().filter(s=>s.name!==name);
 try{localStorage.setItem('pangdun-skills',JSON.stringify([...rest,entry].slice(-50)));}catch(err){report('技能未能保存到本机：'+err.message);}
 $('skill-name').value='';
 paintSkills();
});
// —— 记忆：/api/memory/:botId 列表+新增 ——
const currentBot=()=>$('bot-list').value;
async function memoryApi(botId,body,suffix=""){
 const res=await fetch('/api/memory/'+encodeURIComponent(botId)+suffix,{headers:{Authorization:'Bearer '+token,...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{method:'POST',body:JSON.stringify(body)}:{})});
 const j=await res.json().catch(()=>null);
 if(!res.ok)throw Error(j?.error||('请求未完成（'+res.status+'）'));
 return j;
}
const KIND_NAMES={preference:'偏好',project_fact:'项目事实',routine:'例行'};
let editing, memoryGeneration=0;
function memoryContent(entry) {
 const node=document.createElement('section');
 const title=document.createElement('strong');
 title.textContent=(KIND_NAMES[entry.kind]||entry.kind)+' · 第 '+entry.version+' 版 · '+(entry.sendToModel?'会发给模型':'不发给模型');
 const text=document.createElement('p');text.textContent=entry.text;
 const date=document.createElement('small');
 date.textContent=(entry.author==='owner'?'本人':entry.author)+' · '+new Date(entry.updatedAt).toLocaleString('zh-CN')+' · 依据：'+entry.source;
 node.append(title,text,date);
 return node;
}
function editMemory(current,revision=current){
 editing=current;
 $('revision-note').textContent='当前第 '+current.version+' 版。'+(current!==revision?'已填入第 '+revision.version+' 版的内容。':'')+'保存时保留原记录，请重新确认是否发给模型。';
 $('edit-text').value=revision.text;
 $('edit-source').value='';
 $('edit-send').checked=false;
 $('edit-error').textContent='';
 $('memory-editor').showModal();
 $('edit-text').focus();
}
$('cancel-edit').addEventListener('click',()=>$('memory-editor').close());
$('memory-editor').addEventListener('close',()=>{$('correct-form').reset();editing=null;});
$('correct-form').addEventListener('submit',async event=>{
 event.preventDefault();
 const entry=editing;
 if(!entry || entry.botId!==currentBot() || $('save-edit').disabled)return;
 const changes={text:$('edit-text').value.trim(),source:$('edit-source').value.trim(),sendToModel:$('edit-send').checked,version:entry.version};
 if(changes.sendToModel && !window.confirm('同意将此版本用于今后的模型请求？'))return;
 $('save-edit').disabled=true;
 try{
  const result=await memoryApi(entry.botId,changes,'/'+encodeURIComponent(entry.id)+'/correct');
  if(editing===entry)$('memory-editor').close();
  if(currentBot()===entry.botId)await loadMemory('已保存第 '+result.version+' 版。');
 }catch(e){if(editing===entry)$('edit-error').textContent=e.message+'。请保留草稿，核对最新记录后再试。';}
 finally{$('save-edit').disabled=false;}
});
function memoryRow(entry) {
 const row=document.createElement('article');row.className='memory-row';
 const edit=document.createElement('button');edit.type='button';edit.textContent='更正';
 edit.addEventListener('click',()=>editMemory(entry));
 const history=document.createElement('details');
 const summary=document.createElement('summary');summary.textContent='查看版本历史';
 const versions=document.createElement('div');versions.setAttribute('aria-live','polite');
 history.append(summary,versions);
 history.addEventListener('toggle',async()=>{
  if(!history.open)return;
  versions.textContent='正在核对历史…';
  try{
   const data=await memoryApi(entry.botId,undefined,'/'+encodeURIComponent(entry.id)+'/history');
   if(!row.isConnected)return;
   versions.replaceChildren(...data.entries.map((v,i)=>{
    const old=memoryContent(v);
    if(i) {
     const revert=document.createElement('button');revert.type='button';
     revert.textContent='恢复第 '+v.version+' 版';
     revert.addEventListener('click',()=>editMemory(data.entries[0],v));
     old.append(revert);
    }
    return old;
   }));
  }catch(e){versions.textContent='无法读取版本历史。'+e.message;}
 });
 row.append(memoryContent(entry),edit,history);
 return row;
}
async function loadMemory(message=''){
 const botId=currentBot(),generation=++memoryGeneration;
 $('memory-form').hidden=importForm.hidden=true;
 $('memory-list').replaceChildren();
 if(!botId){$('memory-status').textContent='先保存岗位，再管理记忆。';return;}
 $('memory-status').textContent='正在读取记忆…';
 try{
  const data=await memoryApi(botId);
  if(botId!==currentBot()||generation!==memoryGeneration)return;
  if(!data.enabled){$('memory-status').textContent='未配置记忆加密密钥（CREWBOT_MEMORY_KEY）。启用后可以新增、更正或恢复记忆。';return;}
  $('memory-form').hidden=importForm.hidden=false;
  $('memory-status').textContent=message+(data.entries.length?'仅显示最近 50 条。':'此岗位还没有记忆。');
  $('memory-list').replaceChildren(...data.entries.map(memoryRow));
 }catch(err){if(generation===memoryGeneration)$('memory-status').textContent='记忆读取未完成：'+err.message;}
}
$('memory-form').addEventListener('submit',async e=>{
 e.preventDefault();
 const botId=currentBot();
 if(!botId||$('memory-add').disabled)return;
 if($('memory-send').checked&&!window.confirm('同意将此记忆用于今后的模型请求？'))return;
 $('memory-add').disabled=true;
 try{
  await memoryApi(botId,{kind:$('memory-kind').value,text:$('memory-text').value.trim(),source:$('memory-source').value.trim(),sendToModel:$('memory-send').checked});
  if(botId!==currentBot())return;
  $('memory-text').value='';$('memory-source').value='';$('memory-send').checked=false;
  await loadMemory('记忆已保存。');
 }catch(err){$('memory-status').textContent='记忆新增未完成：'+err.message;}
 finally{$('memory-add').disabled=false;}
});
// —— 记忆整段粘贴导入：按空行拆块，逐条走既有 POST 记忆接口；类型沿用上方下拉的当前枚举值 ——
const importForm=document.createElement('form');importForm.className='work-form';
const importLabel=document.createElement('label');importLabel.htmlFor='memory-import-text';importLabel.textContent='整段粘贴导入（每条一段，段与段之间用空行分隔）';
const importText=document.createElement('textarea');
importText.id='memory-import-text';importText.rows=6;importText.maxLength=120000;
importText.placeholder='第一段…\n\n第二段…\n\n第三段…';importText.setAttribute('aria-label','整段粘贴导入记忆');
const importBtn=document.createElement('button');importBtn.id='memory-import';importBtn.type='submit';importBtn.className='quiet';importBtn.textContent='导入记忆';
importForm.append(importLabel,importText,importBtn);
$('tab-memory').append(importForm);
importForm.addEventListener('submit',async e=>{
 e.preventDefault();
 const botId=currentBot();
 if(!botId||importBtn.disabled)return;
 const chunks=importText.value.split(/\r?\n\s*\r?\n/).map(s=>s.trim()).filter(Boolean);
 if(!chunks.length){$('memory-status').textContent='没有可导入的段落：请用空行分隔每条记忆。';return;}
 importBtn.disabled=true;
 let ok=0;
 try{
  for(let i=0;i<chunks.length;i++){
   try{await memoryApi(botId,{kind:$('memory-kind').value,text:chunks[i],source:'导入',sendToModel:false});ok++;}
   catch(err){$('memory-status').textContent='导入 '+ok+'/'+chunks.length+' 条；第 '+(i+1)+' 块未完成：'+err.message;return;}
  }
  importText.value='';
  await loadMemory('已导入 '+ok+' 条。');
 }finally{importBtn.disabled=false;}
});
// —— 自动化：/api/routines 列表+新建+启停 ——
function requestId(){return globalThis.crypto.randomUUID?.()||[...globalThis.crypto.getRandomValues(new Uint8Array(16))].map(b=>b.toString(16).padStart(2,'0')).join('');}
const ROUTINE_STATES={true:'启用中',false:'已暂停'};
async function routinesApi(path,body){
 const res=await fetch(path,{headers:{Authorization:'Bearer '+token,...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{method:'POST',body:JSON.stringify(body)}:{})});
 const j=await res.json().catch(()=>null);
 if(!res.ok)throw Error(j?.error||('请求未完成（'+res.status+'）'));
 return j;
}
async function loadRoutines(){
 if(revision===undefined)return;
 $('routine-status').textContent='';
 try{
  const data=await routinesApi('/api/routines');
  const list=(data.routines||[]).filter(r=>r.botId===currentBot());
  $('routine-list').replaceChildren(...(list.length?[]:[document.createTextNode('还没有例程。')]));
  for(const routine of list){
   const bot=bots.find(b=>b.id===routine.botId);
   const row=document.createElement('div');row.className='routine-row';
   row.append(Object.assign(document.createElement('strong'),{textContent:routine.title}));
   row.append(Object.assign(document.createElement('p'),{className:'work-meta',textContent:(bot?bot.name:routine.botId)+' · 每 '+routine.intervalMinutes+' 分钟 · 下次 '+routine.nextAt+(routine.receipt?' · '+routine.receipt:'')}));
   row.append(Object.assign(document.createElement('p'),{textContent:routine.goal}));
   const actions=document.createElement('div');actions.className='work-actions';
   const toggle=document.createElement('button');toggle.type='button';toggle.className='quiet';
   toggle.textContent=routine.enabled?'暂停':'启用';
   toggle.addEventListener('click',async()=>{
    toggle.disabled=true;
    try{
     const enabled=!routine.enabled;
     if(enabled&&!window.confirm('开启后此例程会按周期自动发任务并可能产生模型费用，确认开启？'))return;
     await routinesApi('/api/routines/'+encodeURIComponent(routine.id)+'/enabled',{enabled,confirmed:true});
     await loadRoutines();
    }catch(err){$('routine-status').textContent='例程启停未完成：'+err.message;}
    finally{toggle.disabled=false;}
   });
   actions.append(toggle);
   row.append(actions);
   $('routine-list').append(row);
  }
 }catch(err){$('routine-status').textContent='例程列表未刷新：'+err.message;}
}
$('routine-form').addEventListener('submit',async e=>{
 e.preventDefault();
 if($('routine-create').disabled)return;
 const botId=currentBot();
 const input={botId,title:$('routine-title').value.trim(),goal:$('routine-goal').value.trim(),intervalMinutes:Number($('routine-interval').value)};
 if(!botId){$('routine-status').textContent='先保存岗位，再建例程。';return;}
 if(!input.title||!input.goal||!Number.isInteger(input.intervalMinutes)||input.intervalMinutes<15||input.intervalMinutes>10080){$('routine-status').textContent='请填名称、目标与 15–10080 的整数分钟。';return;}
 $('routine-create').disabled=true;$('routine-status').textContent='';
 try{
  await routinesApi('/api/routines',{...input,requestId:requestId()});
  $('routine-title').value='';$('routine-goal').value='';
  $('routine-status').textContent='已建例程（默认暂停），启用前不会发任务。';
  await loadRoutines();
 }catch(err){$('routine-status').textContent='例程新建未完成：'+err.message;}
 finally{$('routine-create').disabled=false;}
});
function paintRoutines(){if(!$('tab-routines').hidden)void loadRoutines();}
if(!token){report('先回会话输入访问口令。');$('bot-save').disabled=true;}
else api().then(data=>{
 const query=new URLSearchParams(location.search);
 const selected=query.get('bot');
 render(data,query.has('new')?'':data.bots.some(b=>b.id===selected)?selected:undefined);
 if(tabs.some(tab=>tab.dataset.tab===query.get('tab')))activate(query.get('tab'));
}).catch(err=>report(err.message));
paintSkills();
// 分析工单由独立工作员处理，不能按聊天岗位编号筛选。
async function loadAnalyze(){
 const list=$('analyze-list');list.textContent='读取分析工单…';
 try{
  const r=await fetch('/api/tickets?archived=excluded',{headers:{Authorization:'Bearer '+token}});
  if(!r.ok)throw Error('HTTP '+r.status);
  const {tickets}=await r.json();
  if(!tickets.length){list.textContent='暂无未归档分析工单。';return;}
  list.replaceChildren();
  for(const j of tickets){
   const row=document.createElement('div');row.className='bot-row';
   const t=document.createElement('strong');t.textContent=j.title||j.id;
   const s=document.createElement('span');s.className='work-muted';
   s.textContent=' · '+(j.final?'已结案':j.events.some(e=>e.state==='queued'||e.state==='running')?'处理中':'未结案');
   row.append(t,s);list.append(row);
  }
 }catch(err){list.textContent='分析工单未刷新：'+err.message;}
}
// 模板仅传递岗位基本信息、模型和工具勾选，不包括主机配置、语音凭据引用或免审授权。
{
 const templateFields=['id','name','role','title','avatar','visibility','model','backend','protocol','webSearch','tools','reasoningEffort','maxOutputTokens'];
 const portable=bot=>Object.fromEntries(templateFields.filter(field=>Object.hasOwn(bot,field)).map(field=>[field,bot[field]]));
 const row=document.createElement('div');row.className='work-actions';
 const exp=document.createElement('button');exp.type='button';exp.className='quiet';exp.textContent='导出岗位模板';
 const imp=document.createElement('button');imp.type='button';imp.className='quiet';imp.textContent='导入岗位模板';
 const file=document.createElement('input');file.type='file';file.accept='application/json,.json';file.hidden=true;
 row.append(exp,imp,file);
 const status=document.createElement('p');status.className='work-muted';status.setAttribute('role','status');
 const form=$('bot-save').closest('form');
 $('bot-maintenance').append(row,status);
 exp.addEventListener('click',()=>{
  const bot=bots.find(b=>b.id===currentBot());
  if(!bot){status.textContent='先选择要导出的岗位。';return;}
  const template={template:'crewbot-bot-template',exportedAt:new Date().toISOString(),bot:portable(bot)};
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([JSON.stringify(template,null,2)],{type:'application/json'}));
  a.download='crewbot-template-'+bot.id+'.json';a.click();URL.revokeObjectURL(a.href);
  status.textContent='模板已导出（不含密钥引用；导入时同编号岗位会覆盖）。';
 });
 imp.addEventListener('click',()=>file.click());
 file.addEventListener('change',async()=>{
  const picked=file.files[0];file.value='';if(!picked)return;
  try{
   const parsed=JSON.parse(await picked.text());
   const bot=parsed&&typeof parsed==='object'?parsed.bot:null;
   if(!bot||typeof bot.id!=='string'||!/^[a-z][a-z0-9_\-]{0,39}$/.test(bot.id))throw Error('模板里没有合法的岗位对象');
   if(!window.confirm('导入模板「'+(bot.name||bot.id)+'」？同编号岗位的职责、模型与工具勾选将被覆盖，自动新建文件将关闭。模型地址及密钥需在本机配置。'))return;
   const current=await api();
   await api({revision:current.revision,bot:{...portable(bot),auto_run:false},requestId:requestId()});
   status.textContent='模板已导入：'+(bot.name||bot.id);
   await render(await api(),bot.id);
  }catch(err){status.textContent='模板导入未完成：'+err.message;}
 });
}
