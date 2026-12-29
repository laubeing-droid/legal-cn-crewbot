const $ = id=>document.getElementById(id);
const el = (tag, text, className="")=>Object.assign(document.createElement(tag),{className,textContent:text});
const link = (text,href)=>Object.assign(el("a",text,"work-link"),{href});
const groups = {review:"待审批",active:"进行中",done:"已交付",other:"受阻、失败或已停止"};
const roster = new Map();
const fmt = n=>Number(n??0).toLocaleString("zh-CN");

function populate(bot, tasks, usage) {
  let row=roster.get(bot.id);
  if(!row) {
    row=el("details","","person");
    roster.set(bot.id,row);
    row.append(el("summary",""),el("div","","person-content"));
    $("team-summary").append(row);
  }
  const signature=JSON.stringify([bot,tasks,usage]);
  if(row.snapshot===signature)return;
  row.snapshot=signature;
  const counts={review:0,active:0,done:0,other:0};
  for(const task of tasks)counts[CrewUI.workGroup(task)]++;
  const label=[counts.review&&counts.review+" 项待审批",counts.active&&counts.active+" 项进行中",usage?.stuck.length&&usage.stuck.length+" 项受阻"].filter(Boolean).join(" · ");
  const badge=el("span",label||"暂无在办","work-badge");
  badge.dataset.alert=counts.review?"yes":"no";
  const summary=row.firstElementChild;
  const usageText="输入 "+fmt(usage?.tokens.input)+" · 输出 "+fmt(usage?.tokens.output)+" 词元";
  summary.replaceChildren(el("strong",bot.name),badge,el("small",usageText));
  const content=row.lastElementChild;
  const links=el("div","","work-actions");
  links.append(link("去聊天","/#room="+encodeURIComponent("dm:"+bot.id)),link("交办任务","/work?bot="+bot.id),link("管理同事","/bots?bot="+bot.id));
  const failures=el("p","累计失败 "+fmt(usage?.failures)+" 次 · 工具平均用时 "+(usage?.elapsedMs.toolResults?Math.round(usage.elapsedMs.avg)+" 毫秒":"暂无数据"),"work-muted");
  content.replaceChildren(failures,links);
  if(!tasks.length)content.append(el("p","近期没有任务记录。","work-muted"));
  for(const [group,title] of Object.entries(groups)){
    const selected=tasks.filter(task=>CrewUI.workGroup(task)===group);
    if(!selected.length)continue;
    const list=el("ul","");
    for(const task of selected) {
      const line=el("li","");
      line.append(link(task.goal,"/work?task="+encodeURIComponent(task.id)));
      if(CrewUI.deliveryLabel(task))line.append(el("small"," · "+CrewUI.deliveryLabel(task)));
      list.append(line);
    }
    content.append(el("h3",title+" · "+selected.length),list);
  }
}
async function read(path) {
  const res=await fetch(path,{headers:{Authorization:"Bearer "+CrewUI.token()},cache:"no-store"});
  if(!res.ok)throw Error(res.status===401?"请回会话重新输入访问口令。":"请求失败（"+res.status+"），请重试。");
  return res.json();
}
let timer, pending=false, again=false;
function schedule(){
  if(timer || document.hidden)return;
  timer=setTimeout(()=>{timer=null;void refresh();},250);
}
async function refresh(){
  if (pending){again=true;return;}
  pending=true;
  $("refresh").disabled=true;
  try {
    const [{bots},{tasks},metrics]=await Promise.all([read("/api/state"),read("/api/work"),read("/api/metrics")]);
    for(const [id,row] of roster)if(!bots.some(b=>b.id===id)){row.remove();roster.delete(id);}
    for(const bot of bots)populate(bot,tasks.filter(task=>task.botId===bot.id),metrics.bots.find(b=>b.botId===bot.id));
    $("chat-count").textContent="聊天累计 "+fmt(metrics.chat.total)+" 次 · 近期交付 "+fmt(tasks.filter(t=>CrewUI.workGroup(t)==="done").length)+" 项";
    $("sync").textContent=bots.length+" 位同事 · 更新于 "+new Date().toLocaleTimeString("zh-CN");
    $("sync-error").textContent="";
  }catch(e){$("sync-error").textContent=e.message;$("sync").textContent="未刷新，已有记录可能过时。";}
  finally{
    pending=false;
    $("refresh").disabled=false;
    if(again){again=false;schedule();}
  }
}
$("refresh").addEventListener("click",refresh);
document.addEventListener("visibilitychange",schedule);
if(CrewUI.token()){
  void refresh();
  CrewUI.connectEvents({
    onStatus:s=>{if(s==="live")schedule();else $("sync").textContent="实时更新中断，请手动刷新。";},
    onEvent:({topic})=>{if(/^(task\.state|approval\.|bot\.|routine\.|message\.)/.test(topic))schedule();}
  });
}else $("sync").textContent="请回会话输入访问口令。";
