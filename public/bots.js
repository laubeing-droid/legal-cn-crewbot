const $=i=>document.getElementById(i);
let token="";
try{token=localStorage.getItem('pangdun-token')||"";}catch{}
let revision,bots=[],saving=false;
const fields={id:'id',name:'name',role:'role',title:'title',avatar:'avatar',visibility:'visibility',model:'model',baseUrl:'url',keyEnv:'key',protocol:'protocol'};
// —— 头衔/头像/可见性：与既有 name/role 字段同款输入框，插在岗位提示词之后（服务端契约见 validateBots）——
{
 let anchor=$('bot-role');
 for(const [key,text,max] of [['title','头衔',120],['avatar','头像（emoji 或短文本）',64]]){
  const lab=document.createElement('label');lab.htmlFor='bot-'+key;lab.textContent=text;
  const input=document.createElement('input');input.id='bot-'+key;input.maxLength=max;
  anchor.after(lab,input);anchor=input;
 }
 const visLab=document.createElement('label');visLab.htmlFor='bot-visibility';visLab.textContent='可见性';
 const visSel=document.createElement('select');visSel.id='bot-visibility';
 for(const [v,txt] of [['visible','显示'],['hidden','藏进侧栏']]){const o=document.createElement('option');o.value=v;o.textContent=txt;visSel.append(o);}
 anchor.after(visLab,visSel);
}
// 工具注册表：镜像 src/crew/actions.mjs 的 ACTIONS 枚举（服务端仍为最终裁决）。
const TOOLS=['read_file','web_fetch','web_search','browser_open','browser_read','create_file','edit_file','delete_file','run_command','mcp_call','webhook_post','browser_click','browser_fill','browser_submit'];
const TOOL_LABELS={read_file:'读取文件',web_fetch:'抓取网页',web_search:'网页搜索',browser_open:'打开网页',browser_read:'读取网页',create_file:'新建文件',edit_file:'修改文件',delete_file:'删除文件',run_command:'运行命令',mcp_call:'MCP 调用',webhook_post:'Webhook 外发',browser_click:'网页点击',browser_fill:'网页填写',browser_submit:'网页提交'};
function report(v){$('bot-error').textContent=v||'';}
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
 $('bot-primary').checked=b?.primary===true;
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
 paintRoutines();
}
// —— 岗位列表：逐行渲染 + 删除（primary 主岗不可删）——
// 删除走既有 roster 保存接口：{revision,bot:{id,deleted:true},requestId}，
// 响应带 echoedRequestId（契约见 src/server.mjs editRoster）；失败原话上报服务端错误。
let rosterBox=null;
function paintRoster(){
 if(!rosterBox){rosterBox=document.createElement('div');rosterBox.id='roster-list';$('bot-list').after(rosterBox);}
 rosterBox.replaceChildren(...(bots.length?[]:[document.createTextNode('还没有岗位。')]));
 for(const b of bots){
  const row=document.createElement('div');row.className='roster-row';
  row.append(Object.assign(document.createElement('strong'),{textContent:b.name+'（'+b.id+'）'+(b.primary?' · 主岗':'')}));
  if(b.primary!==true){
   const del=document.createElement('button');del.type='button';del.className='quiet';del.textContent='删除';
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
$('new-bot').addEventListener('click',()=>{$('bot-list').value='';populate('');$('bot-id').focus();});
$('bot-form').addEventListener('submit',async e=>{
 e.preventDefault();if(saving||revision===undefined)return;
 const bot={};
 for(const [field,name] of Object.entries(fields)) bot[field]=$('bot-'+name).value.trim();
 const existing=bots.find(b=>b.id===bot.id);
 if(!existing)bot.backend='api';
 bot.primary=$('bot-primary').checked;
 bot.notify=$('bot-notify').checked;
 bot.tools=checkedTools();
 if($('bot-notify').checked&&typeof Notification==='function'&&Notification.permission==='default')void Notification.requestPermission();
 saving=true;$('bot-save').disabled=true;
 try{render(await api({revision,bot}),bot.id);report('已保存。旧任务若绑定了不同的模型或权限，请核对后另开。');}
 catch(err){report(err.message+'。若配置已变，刷新后再编辑。');}
 finally{saving=false;$('bot-save').disabled=false;}
});
// —— 自动运行总开关（岗位级）＋三档图例：独立于工具白名单勾选区，显式打开、随时撤销 ——
// ON＝该岗位所有登记动作免审批直接执行（含外发与删除）；工具白名单与「结果不明冻结」仍生效。
// 切换即时走既有 roster 保存接口：{revision,bot:{id,auto_run},requestId}，失败原话上报。
const autoBox=document.createElement('div');autoBox.id='auto-run-box';autoBox.className='work-form';
const autoLabel=document.createElement('label');autoLabel.htmlFor='bot-auto-run';
const autoCheck=document.createElement('input');autoCheck.type='checkbox';autoCheck.id='bot-auto-run';
autoLabel.append(autoCheck,document.createTextNode('自动运行（打开后本岗位所有动作免审批直接执行，含外发与删除）'));
const autoLegend=document.createElement('p');autoLegend.className='work-muted';
autoLegend.textContent='三档口径：总是＝自动运行已开；询问＝自动运行关、白名单内动作逐次审批；从不＝该工具未勾选白名单。';
autoBox.append(autoLabel,autoLegend);
$('bot-form').after(autoBox);
async function setAutoRun(box){
 const b=bots.find(x=>x.id===$('bot-list').value);
 if(!b||revision===undefined){box.checked=b?.auto_run===true;return;}
 const on=box.checked;
 const text=on?'打开自动运行：该岗位所有动作将自动执行（含外发与删除），结果不明时仍会停下等你查实。可随时在岗位页关闭。':'关闭后该岗位回到逐次审批。';
 if(!window.confirm(text)){box.checked=!on;return;}
 box.disabled=true;
 try{render(await api({revision,bot:{id:b.id,auto_run:on},requestId:requestId()}),b.id);report(on?'自动运行已开：本岗位全部动作免审批直接执行。':'自动运行已关：本岗位回到逐次审批。');}
 catch(err){box.checked=!on;report(err.message);}
 finally{box.disabled=false;}
}
autoCheck.addEventListener('change',()=>void setAutoRun(autoCheck));
// —— 五分页切换 ——（分析为第五页：本岗位的分析工单）
const panels={tools:'tab-tools',skills:'tab-skills',memory:'tab-memory',routines:'tab-routines',analyze:'tab-analyze'};
for(const tab of document.querySelectorAll('.tab'))tab.addEventListener('click',()=>{
 for(const b of document.querySelectorAll('.tab'))b.setAttribute('aria-selected',b===tab?'true':'false');
 for(const [key,id] of Object.entries(panels))$(id).hidden=key!==tab.dataset.tab;
 if(tab.dataset.tab==='memory')void loadMemory();
 if(tab.dataset.tab==='routines')void loadRoutines();
});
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
   try{localStorage.setItem('pangdun-skills',JSON.stringify(skills().filter(s=>s!==skill)));}catch{}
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
async function memoryApi(botId,body){
 const res=await fetch('/api/memory/'+encodeURIComponent(botId),{headers:{Authorization:'Bearer '+token,...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{method:'POST',body:JSON.stringify(body)}:{})});
 const j=await res.json().catch(()=>null);
 if(!res.ok)throw Error(j?.error||('请求未完成（'+res.status+'）'));
 return j;
}
const KIND_NAMES={preference:'偏好',project_fact:'项目事实',routine:'例行'};
async function loadMemory(){
 const botId=currentBot();
 if(!botId){$('memory-status').textContent='先保存岗位，再管理记忆。';return;}
 $('memory-status').textContent='正在读取记忆…';
 try{
  const data=await memoryApi(botId);
  if(!data.enabled){$('memory-status').textContent='未配置记忆加密密钥（CREWBOT_MEMORY_KEY）；没有存储、读取或发送明文记忆。';$('memory-list').replaceChildren();return;}
  $('memory-status').textContent='';
  $('memory-list').replaceChildren(...(data.entries.length?[]:[document.createTextNode('此岗位还没有记忆。')]));
  for(const entry of data.entries){
   const row=document.createElement('div');row.className='memory-row';
   row.append(Object.assign(document.createElement('strong'),{textContent:(KIND_NAMES[entry.kind]||entry.kind)+(entry.sendToModel?' · 会发给模型':' · 不发给模型')}));
   row.append(Object.assign(document.createElement('p'),{textContent:entry.text}));
   row.append(Object.assign(document.createElement('small'),{textContent:entry.createdAt}));
   $('memory-list').append(row);
  }
 }catch(err){$('memory-status').textContent='记忆读取未完成：'+err.message;}
}
$('memory-form').addEventListener('submit',async e=>{
 e.preventDefault();
 const botId=currentBot();
 if(!botId||$('memory-add').disabled)return;
 $('memory-add').disabled=true;
 try{
  await memoryApi(botId,{kind:$('memory-kind').value,text:$('memory-text').value.trim(),source:$('memory-source').value.trim(),sendToModel:$('memory-send').checked});
  $('memory-text').value='';$('memory-source').value='';$('memory-send').checked=false;
  await loadMemory();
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
  $('memory-status').textContent='导入 '+ok+' 条';
  await loadMemory();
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
  const list=data.routines||[];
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
else api().then(render).catch(err=>report(err.message));
paintSkills();
// —— 分析页签：本岗位的分析解码工单（结论三档在工单台看全） ——
async function loadAnalyze(){
 const list=$('analyze-list');list.textContent='';
 try{
  const r=await fetch('/api/work',{headers:{Authorization:'Bearer '+token}});
  if(!r.ok)throw Error('HTTP '+r.status);
  const jobs=await r.json();
  const mine=(Array.isArray(jobs)?jobs:[]).filter(j=>j.kind==='analysis'&&j.botId===currentBot());
  if(!mine.length){list.textContent='本岗位暂无分析工单。';return;}
  for(const j of mine){
   const row=document.createElement('div');row.className='bot-row';
   const t=document.createElement('strong');t.textContent=j.title||j.id;
   const s=document.createElement('span');s.className='work-muted';s.textContent=' '+(j.state||'');
   row.append(t,s);list.append(row);
  }
 }catch(err){list.textContent='分析工单未刷新：'+err.message;}
}
document.querySelector('[data-tab="analyze"]').addEventListener('click',()=>{if(!$('tab-analyze').hidden)void loadAnalyze();});
// —— 模板导出/导入（Grok 口径：模板不含密钥引用；同编号覆盖前先确认） ——
{
 const row=document.createElement('div');row.className='work-actions';
 const exp=document.createElement('button');exp.type='button';exp.className='quiet';exp.textContent='导出岗位模板';
 const imp=document.createElement('button');imp.type='button';imp.className='quiet';imp.textContent='导入岗位模板';
 const file=document.createElement('input');file.type='file';file.accept='application/json,.json';file.hidden=true;
 row.append(exp,imp,file);
 const status=document.createElement('p');status.className='work-muted';status.setAttribute('role','status');
 const form=$('bot-save').closest('form');
 if(form)form.after(row,status);else document.querySelector('main').append(row,status);
 exp.addEventListener('click',()=>{
  const bot=bots.find(b=>b.id===currentBot());
  if(!bot){status.textContent='先选择要导出的岗位。';return;}
  const template={template:'crewbot-bot-template',exportedAt:new Date().toISOString(),bot:{...bot,keyEnv:undefined,primary:false,auto_run:false}};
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
   if(!window.confirm('导入模板「'+(bot.name||bot.id)+'」？同编号岗位会被覆盖。'))return;
   const current=await api();
   await api({revision:current.revision,bot:{...bot,keyEnv:undefined,primary:false},requestId:requestId()});
   status.textContent='模板已导入：'+(bot.name||bot.id);
   await render(await api(),bot.id);
  }catch(err){status.textContent='模板导入未完成：'+err.message;}
 });
}
