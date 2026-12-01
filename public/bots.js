const $=i=>document.getElementById(i),token=sessionStorage.getItem('pangdun-token');
let revision,bots=[],saving=false;
const fields={id:'id',name:'name',role:'role',model:'model',baseUrl:'url',keyEnv:'key',protocol:'protocol'};
function report(v){$('bot-error').textContent=v||'';}
async function api(body){
 const res=await fetch('/api/bots',{headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},
  ...(body?{method:'POST',body:JSON.stringify(body)}:{})});
 const j=await res.json();if(!res.ok)throw Error(j.error);return j;
}
function populate(id){
 const b=bots.find(v=>v.id===id);
 for(const [field,name] of Object.entries(fields)) $('bot-'+name).value=b?.[field]??(field==='protocol'?'responses':'');
 $('bot-id').readOnly=!!b;
 $('bot-primary').checked=b?.primary===true;
 $('bot-read').checked=b?.tools?.includes('read_file')??false;
 $('bot-write').checked=b?.tools?.includes('create_file')??false;
}
function render(r,selected){
 revision=r.revision;bots=r.bots;$('bot-list').replaceChildren();
 const blank=document.createElement('option');blank.value='';blank.textContent='新增岗位';$('bot-list').append(blank);
 for(const b of bots){const o=document.createElement('option');o.value=b.id;o.textContent=b.name+' ('+b.id+')';$('bot-list').append(o);}
 $('bot-list').value=selected??bots[0]?.id??'';populate($('bot-list').value);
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
 bot.tools=[...($('bot-read').checked?['read_file']:[]),...($('bot-write').checked?['create_file']:[])];
 saving=true;$('bot-save').disabled=true;
 try{render(await api({revision,bot}),bot.id);report('已保存。旧任务若绑定了不同的模型或权限，请核对后另开。');}
 catch(err){report(err.message+'。若配置已变，刷新后再编辑。');}
 finally{saving=false;$('bot-save').disabled=false;}
});
if(!token){report('先回会话输入访问口令。');$('bot-save').disabled=true;}
else api().then(render).catch(err=>report(err.message));
