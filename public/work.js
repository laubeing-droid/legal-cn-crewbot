let canManage=false;
const $ = (id) => document.getElementById(id);
const make = (tag, value, cls) => {
  const el = document.createElement(tag);
  if (value !== undefined) el.textContent = value;
  if (cls) el.className = cls;
  return el;
};
const params = new URLSearchParams(location.search);
const Crew = globalThis.CrewUI; // /shared.js：共享审批卡、SSE 客户端与契约端点
let token = "";
try { token = (window.crewbotDeviceToken || localStorage.getItem("pangdun-token")) || ""; } catch {}
const bots = new Map(), cards = new Map(), active = new Set(), needsReadback = new Set();
const stateNames = {
  queued:"排队",running:"执行中",awaiting_approval:"等你批准",completed:"已完成",complete:"已完成",
  denied:"你已拒绝",blocked:"受阻",interrupted:"中断，结果未知",stopping:"正在停手",stopped:"已停手",
  failed:"失败",paused:"已暂停",uncertain:"结果未知"
};
const eventNames = {
  "model.disconnected":"暂时连不上模型，正在重连",
  "bot.message":"收到你的任务","plan.created":"建立任务计划","model.requested":"发出模型请求",
  "artifact.rechecked":"已核实文件内容","tool.uncertain":"操作结果未知","approval.frozen":"审批已冻结","task.requeued":"重启后继续","artifact.reminded":"已提醒交付文件","model.responded":"模型回执","tool.call":"开始执行工具","tool.result":"工具回执","policy.allowed":"权限允许",
  "policy.denied":"权限拦截","approval.required":"请求人工审批","approval.granted":"你已批准","approval.denied":"你已拒绝",
  "task.completed":"任务完成","task.interrupted":"执行中断","task.stopping":"收到停手","task.stopped":"已停手",
  "task.resumed":"收到续办","task.blocked":"任务受阻","task.failed":"任务失败"
};
const timeFormat = new Intl.DateTimeFormat("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"});
let lastPoll = 0, submitting = false, draft, known = [], authFailed = false, roomId = null, invalidRoom = false, hostname = "", sseDown = false;
function stamp(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? timeFormat.format(date) : "";
}
function requestId() {
  return globalThis.crypto.randomUUID?.() || [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map((b)=>b.toString(16).padStart(2,"0")).join("");
}
// 服务器可能已受理，而浏览器没收到 202。仅保留这一笔未确认的随机编号和摘要。
// 不保存任务正文，不因为页面重载而提交。明确重发相同内容时仍由服务端按原编号查单。
async function bindDispatch(job){
  try{
    const input=JSON.stringify([token,job.roomId,job.botId,job.goal,Boolean(job.requireArtifact)]);
    const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(input));
    const key="crewbot-work-"+Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,"0")).join("");
    const previous=localStorage.getItem(key);
    if(previous&&/^[a-f0-9-]{32,36}$/.test(previous))job.requestId=previous;
    localStorage.setItem(key,job.requestId);
    return ()=>{
      try{if(localStorage.getItem(key)===job.requestId)localStorage.removeItem(key);}catch{}
    };
  }catch{return null;}
}
function button(title, fn, cls = "quiet") {
  const el = make("button",title,cls); el.type = "button"; el.addEventListener("click",fn); return el;
}
function show(message = "") { $("work-error").textContent = message; }
function status(message) { $("work-connection").textContent = message; }
function url(id, suffix = "") { return "/api/work/"+encodeURIComponent(id)+(suffix?"/"+suffix:""); }
function botName(id) { return bots.get(id)?.name || id || "未知机器人"; }
// Grok §1.2⑥77：工单因 stopping/stopped/interrupted 中断且中断时有 pending 写入
// （blockReason==='mutation_uncertain' 或步进账尾部还有 running 步骤）→ turn_lost 标记。
// 数据源只用现有 state/status 与 block_reason/plan，不新增后端字段。
const TURN_LOST_TEXT = "turn_lost · 本轮中断，结果待查";
function turnLost(task) {
  const s = task.state || task.status;
  if (!["stopping","stopped","interrupted"].includes(s)) return false;
  if (task.blockReason === "mutation_uncertain") return true;
  const steps = Array.isArray(task.plan) ? task.plan : Array.isArray(task.items) ? task.items : [];
  return steps.length > 0 && steps.at(-1)?.state === "running";
}

async function api(path, body, format = "json") {
  let response;
  try {
    response = await fetch(path, {
      headers:{Authorization:"Bearer "+token,...(body!==undefined?{"Content-Type":"application/json"}:{})},
      cache:"no-store", ...(body!==undefined?{method:"POST",body:JSON.stringify(body)}:{})
    });
  } catch { throw Object.assign(new Error("没有收到服务器回执。"),{uncertain:true}); }
  if (!response.ok) {
    const data = await response.json().catch(()=>null);
    throw Object.assign(new Error(data?.error || "请求未完成（"+response.status+"）"),{uncertain:response.status>=500,status:response.status});
  }
  if (format==="text") return response.text();
  return response.json().catch(()=>{throw Object.assign(new Error("回执无法读取。"),{uncertain:true});});
}

function kv(label,value,cls) {
  const row=make("div",undefined,"work-key-value");
  row.append(make("dt",label),make("dd",value,cls)); return row;
}

// C3：卡面结构抽为共享片段（public/shared.js），工作台与聊天流共用。
function approvalCard(task) {
  const data = task.approval;
  const hash = data?.argHash, approvalId = data?.approvalId;
  return Crew.approvalCard({...task, canManage, botName: botName(task.botId)}, {
    hostname,
    renew: () => change(task,"approval/renew",{confirmed:true,approvalId:task.reviewId}),
    allow: () => change(task, "approval", {argHash: hash, allow: true, approvalId}),
    standing: () => standing(task, {approvalId, argHash: hash}),
    deny: (reason) => change(task, "approval", {argHash: hash, allow: false, approvalId, reason}),
  });
}

// C3：「始终允许（自动运行）」= 打开岗位级总开关（撤销随时在岗位页）+ 放行本单。
async function standing(task, {approvalId, argHash}) {
  if (active.has(task.id) || needsReadback.has(task.id)) return;
  active.add(task.id); draw(known); show();
  try {
    const roster = await api("/api/bots");
    await api("/api/bots", { revision: roster.revision, bot: { id: task.botId, auto_run: true }, requestId: "auto-" + Date.now() + "-" + Math.floor(Math.random() * 1e9) });
    active.delete(task.id);
    await change(task, "approval", {argHash, allow: true, approvalId});
  } catch (e) {
    show(e.message + (e.uncertain ? " 不要重复点；先核对任务状态和回执。" : ""));
    if (e.status === 401) bearerExpired();
  } finally { active.delete(task.id); draw(known); }
}

const stepNames={...Crew.toolLabels,goal:"收到任务",model:"请求模型",file_rechecked:"复核文件内容"};
function taskContent(task) {
  const block=make("div",undefined,"work-card-body");
  const head=make("div",undefined,"work-card-head");
  const delivery=Crew.deliveryKind(task);
  head.append(make("div",botName(task.botId),"work-bot"),make("span",Crew.deliveryLabel(task) || stateNames[task.state] || task.state || "状态未知","work-badge"));
  if(turnLost(task))head.append(make("span","turn-lost",TURN_LOST_TEXT));
  block.append(head,make("h3",task.goal,"work-goal"));
  if(/^network:[a-f0-9]{64}$/.test(task.requestId)){
    const link=make("a",task.state==="completed"?"去原来信核对并回传":"查看跨机来信和附件","work-link");
    link.href="/network#mail-"+task.requestId.slice(8);
    block.append(link);
  }
  const meta=[stamp(task.createdAt),Number.isInteger(task.step)?task.step+" 轮模型调用":""].filter(Boolean);
  if(task.requireArtifact)meta.push("必须交付文件");
  block.append(make("p",meta.join(" · "),"work-meta"));
  const message={
    text:"未核验到写入的文件，请以实际文件为准。",
    missing:"未读回已写入的文件。请先核对工作区，再决定是否续办。",
    changed:"文件与写入回执不符。请先核对工作区的最新内容，再决定是否续办。",
  }[delivery];
  if(task.error || message)block.append(make("p",task.error || message,!task.error && delivery==="text"?"work-muted":"work-warning"));
  const unknown=["interrupted","uncertain"].includes(task.state);
  if(unknown)block.append(make("p","上一步可能已经发生。先点开回执，核模型回复和实际文件；不要另派同一任务。","work-warning"));
  if(task.plan?.length){
    // A12：步进账（plan=[{kind,deps,state}]）读成「已做/未做」清单。
    const plan=make("ol",undefined,"work-plan");
    const stepState={done:"已做",running:"进行中",blocked:"未做"};
    for(const step of task.plan){
      const li=make("li");
      li.append(make("span",stepNames[step.kind]||step.kind,"work-code"),make("span",stepState[step.state]||"待定","work-muted"));
      plan.append(li);
    }
    const d=make("details",undefined,"work-plan-details"); d.append(make("summary","已做 / 未做步骤"),plan); block.append(d);
  }
  if(task.approval && task.state==="awaiting_approval")block.append(approvalCard(task));
  if(typeof task.result==="string" && task.result){
    const result=make("section",undefined,"work-result");
    result.append(make("h4","机器人回复"),make("pre",task.result,"work-preview")); block.append(result);
  }
  const verification=task.verification;
  if(verification){
    const names={artifact_verified:"产物已在服务器读回核验",read_receipts:"已取得读取回执",trash_receipt:"已取得移至回收站的回执",response_only:"只有模型答复，未核实实际产物",tool_errors:"有工具错误，不能按成功验收",not_completed:"未完成验收",mutation_uncertain:"写入结果未知，需人工核对"};
    const check=make("details",undefined,"work-verification");
    check.open=!!verification.verifiedArtifacts?.length;
    check.append(make("summary","验收依据"),make("p",names[verification.state] || "验收状态未知","work-muted"));
    // A6 收尾：补上当前卡住的步骤与等待原因（审批中=等本人批准；受阻=给出来因）。
    const stuckSteps=(task.plan??[]).filter(s=>s.state==="blocked");
    if(stuckSteps.length||task.state==="awaiting_approval"){
      const why=task.error||task.approval?.reason||task.blockReason;
      const fields=make("dl",undefined,"work-fields");
      for(const step of stuckSteps)fields.append(kv("未做步骤",stepNames[step.kind]||step.kind,"work-code"));
      if(task.state==="awaiting_approval")fields.append(kv("未做步骤",stepNames[task.approval?.call?.name]||task.approval?.call?.name||"等待你的审批","work-code"));
      if(why)fields.append(kv("等待原因",why));
      check.append(fields);
    }
    for(const item of verification.verifiedArtifacts || []){
      const info=make("dl",undefined,"work-fields");
      info.append(kv("文件",item.path,"work-code"),kv("字节",String(item.bytes ?? "未知")));
      check.append(info);
      const details=make("details");
      details.append(make("summary","查看文件校验值"),make("p","SHA-256 "+item.sha256,"work-code"));
      if(delivery==="changed" || delivery==="missing"){check.append(details);continue;}
      // C5：产物「打开/下载」走契约下载端点。
      const links=make("p",undefined,"work-meta");
      const href=Crew.downloadUrl(task.id,item.path);
      const open=make("a","打开产物","work-link"); open.href=href; open.target="_blank"; open.rel="noreferrer";
      const save=make("a","下载产物","work-link"); save.href=href; save.setAttribute("download",String(item.path).split("/").at(-1) || item.path);
      links.append("产物：",open," · ",save);check.append(links,details);
    }
    block.append(check);
  }
  const actions=make("div",undefined,"work-actions");
  if(["queued","running","awaiting_approval"].includes(task.state))actions.append(button("停手",()=>void change(task,"stop",{})));
  if(task.checkFile)actions.append(button("核对原文件",()=>{
    if(window.confirm("只读回 "+task.checkFile.path+" 并与原操作逐字核对？不会再次写入。内容一致时保留该版本，等你决定是否继续。"))
      void change(task,"recheck",{confirmed:true,argHash:task.checkFile.argHash});
  }));
  const fileBlocked=task.state==="blocked" && ["changed","missing"].includes(delivery);
  if(task.reviewId && task.state!=="awaiting_approval")actions.append(button("重新提审原操作",()=>{
    if(window.confirm("重新生成待审单？核对并批准后才会执行。"))void change(task,"approval/renew",{confirmed:true,approvalId:task.reviewId});
  }));
  if(!task.reviewId && (fileBlocked || task.blockReason==="restored_snapshot" || ["stopped","paused","interrupted","uncertain","failed"].includes(task.state)) && task.verification?.state!=="mutation_uncertain" && task.blockReason!=="mutation_uncertain") {
    const resume=button(unknown||fileBlocked?"核对后续办":"续办",()=>{
      const prompt=delivery==="changed"?"请先恢复到回执中的文件版本。确认重新核验？不会重复写入。":"请先核对上一步回执和实际文件。确认续办？继续可能再次消耗模型额度。";
      if(!window.confirm(prompt))return;
      void change(task,"resume",{confirmed:true});
    });
    actions.append(resume);
  }
  const disable=active.has(task.id)||needsReadback.has(task.id);
  if(needsReadback.has(task.id))block.append(make("p","上一步回执未知。刷新成功前，先不要重复操作。","work-warning"));
  for(const control of actions.children)control.disabled=disable;
  for(const control of block.querySelectorAll(".approval-card button"))control.disabled=disable;
  if(actions.children.length)block.append(actions);
  return block;
}

function compact(data){
  if(!data || typeof data!=="object")return [];
  return [
    ["动作",data.name],["文件",data.path ?? data.output?.path],["审批",data.by ?? data.approvedBy],
    ["输入哈希",data.argHash ?? data.inputHash],["产物哈希",data.output?.sha256 ?? data.outputHash ?? data.resultHash],
    ["模型回执",data.responseId],["耗时",typeof data.elapsedMs==="number"?data.elapsedMs+" ms":null],
    ["原因",data.reason ?? data.error ?? data.output?.error]
  ].filter(([,v])=>typeof v==="string" && v).map(([key,value])=>key+"："+value);
}
function renderEvents(rec, events) {
  const rows=make("ol",undefined,"work-events");
  for(const ev of events){
    const item=make("li");
    const top=make("div",undefined,"work-event-head");
    top.append(make("strong",eventNames[ev.event] || ev.event || "未知事件"),make("span",["#"+ev.seq,stamp(ev.time)].filter(Boolean).join(" · "),"work-meta"));
    item.append(top);
    const summary=compact(ev.payload);
    if(summary.length)item.append(make("p",summary.join("\n"),"work-event-summary"));
    const details=make("details");
    details.append(make("summary","原始回执与链上摘要"),make("pre",JSON.stringify(ev,null,2),"work-preview"));
    item.append(details);
    rows.append(item);
  }
  rec.evidenceBody.replaceChildren(events.length ? rows : make("p","当前没有可读回执。","work-muted"));
}
async function loadEvents(rec) {
  if(rec.loading || !rec.evidence.open)return;
  rec.loading=true;
  try{
    const raw=await api(url(rec.id,"events"),undefined,"text");
    const rows=raw.trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));
    if(rec.raw!==raw){rec.raw=raw;renderEvents(rec,rows);}
  } catch(e){
    rec.evidenceBody.replaceChildren(make("p","无法读回执："+e.message,"work-warning"));
    rec.raw=null;
  } finally {rec.loading=false;}
}

function initCard(task) {
  const element=make("article",undefined,"task work-card");
  const content=make("div");
  const evidence=make("details",undefined,"work-evidence");
  const summary=make("summary","查看证据和审批记录");
  const evidenceBody=make("div",undefined,"work-evidence-body");
  evidence.append(summary,make("p","任务 "+task.id,"work-meta"),evidenceBody);
  element.id="task-"+task.id;
  element.tabIndex=-1;
  element.append(content,evidence);
  const rec={id:task.id,element,content,evidence,evidenceBody,signature:"",raw:null};
  evidence.addEventListener("toggle",()=>{if(evidence.open)void loadEvents(rec);});
  return rec;
}
const filter=$("work-filter");
const selected=params.get("show");
filter.value=["active","review","done","files","text","other"].includes(selected)?selected:"all";
if(selected || params.has("task")) $("new-task").open=false;
filter.addEventListener("change",()=>draw(known));
let firstTarget=params.get("task"), historyQuery=null, pages=[];
function browse(query,stack){
  historyQuery=query;pages=stack;firstTarget=null;
  filter.value="all";
  show();void poll();
}
$("history-form").addEventListener("submit",e=>{e.preventDefault();browse($("history-query").value.trim(),[]);});
$("history-reset").addEventListener("click",()=>{$("history-query").value="";browse(null,[]);});
$("history-newer").addEventListener("click",()=>browse(historyQuery,pages.slice(0,-1)));
$("history-older").addEventListener("click",()=>{if(known.length)browse(historyQuery,[...pages,known.at(-1).id]);});
function draw(tasks) {
  known=tasks;
  if(filter.value!=="all") tasks=tasks.filter(t=>Crew.workGroup(t)===filter.value || Crew.deliveryKind(t)===filter.value);
  $("filter-count").textContent=(historyQuery===null?"当前 ":"历史第 "+(pages.length+1)+" 页，当前页 ")+tasks.length+" 项";
  if(firstTarget && !tasks.some(t=>t.id===firstTarget)) {
    show("找不到这项任务，请检查会话或查看近期任务。");
    firstTarget=null;
  }
  const ids=new Set(tasks.map((t)=>t.id));
  for(const [id,rec] of cards)if(!ids.has(id)){rec.element.remove();cards.delete(id);}
  const list=$("work-tasks");
  if(!tasks.length){
    const e=make("p",historyQuery!==null?"没有匹配记录。请切换范围、翻页或更换关键词。":filter.value==="all"?"还没有任务。交办后可在这里查看进度与成果。":"当前范围没有任务，请切换查看范围。","empty work-panel");
    e.dataset.empty="true";list.replaceChildren(e);return;
  }
  if(list.firstChild?.dataset.empty==="true")list.replaceChildren();
  const ordered=tasks.map((task)=>{
    const rec=cards.get(task.id) || initCard(task);cards.set(task.id,rec);
    rec.element.dataset.group=Crew.workGroup(task);
    const next=JSON.stringify([task,active.has(task.id),needsReadback.has(task.id)]);
    if(next!==rec.signature){
      const planWasOpen=rec.content.querySelector(".work-plan-details")?.open;
      rec.signature=next;rec.content.replaceChildren(taskContent(task));
      if(planWasOpen){const plan=rec.content.querySelector(".work-plan-details");if(plan)plan.open=true;}
      if(rec.evidence.open)void loadEvents(rec);
    }
    return rec.element;
  });
  for(const [i,el] of ordered.entries())if(list.children[i]!==el)list.insertBefore(el,list.children[i] || null);
  if(firstTarget){
    cards.get(firstTarget)?.element.focus();
    firstTarget=null;
  }
}

async function poll(){
  if(!token||invalidRoom)return;
  const serial=++lastPoll;
  try{
    const query=new URLSearchParams();
    if(roomId)query.set("room",roomId);
    if(params.has("task"))query.set("task",params.get("task"));
    const response=historyQuery===null?await api("/api/work"+(query.size?"?"+query:"")):
      await api("/api/work/history",{roomId,query:historyQuery,before:pages.at(-1)??null});
    if(serial!==lastPoll)return;
    $("history-older").hidden=!response.more;
    $("history-newer").hidden=!pages.length;
    $("history-reset").hidden=historyQuery===null;
    for(const item of response.tasks || [])needsReadback.delete(item.id);
    draw(response.tasks || []); status("服务在线");
    void pollTickets();
    for(const rec of cards.values())if(rec.evidence.open)void loadEvents(rec);
  } catch(e){
    if(serial!==lastPoll)return;
    status(e.status===401?"访问口令已失效，请回会话重新连接":"未能刷新；当前显示的是上次读到的状态");
    if(e.status===401)bearerExpired();
  }
}
function bearerExpired(){
  authFailed=true;$("work-submit").disabled=true;
  show("先回会话重新输入访问口令。");
}
async function change(task, suffix, body){
  if(active.has(task.id)||needsReadback.has(task.id))return;
  active.add(task.id);draw(known);show();
  try{
    const next=await api(url(task.id,suffix),body);
    if(next?.id===task.id){lastPoll++;draw(known.map(t=>t.id===task.id?next:t));}
    await poll();
  }catch(e){
    show(e.message+(e.uncertain?" 不要重复点；先核对任务状态和回执。":""));
    if(e.status===401)bearerExpired();
    if(e.uncertain){needsReadback.add(task.id);await poll();}
    else if(e.status===409)await poll();
  }finally{active.delete(task.id);draw(known);}
}
const fileRequired=$("require-artifact");
const mayWrite=id=>bots.get(id)?.tools?.some(name=>name==="create_file" || name==="edit_file")===true;
function selectWorker(){
  const id=$("worker").value;
  $("work-submit").disabled=authFailed||submitting||invalidRoom||!id;
  fileRequired.checked=false;
  $("file-option").hidden=fileRequired.disabled=!mayWrite(id);
}
$("work-form").addEventListener("submit",async(e)=>{
  e.preventDefault();
  if(submitting||!token)return;
  const botId=$("worker").value, goal=$("goal").value.trim();
  if(!goal||!botId){show("请先选择同事并写下任务目标。");return;}
  const requireArtifact=fileRequired.checked;
  if(requireArtifact && !mayWrite(botId)){show("请先选择可新建或修改文件的同事。");return;}
  if(!window.confirm("确认将任务交给 "+botName(botId)+"？"+(requireArtifact?"本次必须交付文件。":"")+"提交后可能调用模型。"))return;
  $("dispatch-status").textContent="正在提交…";
  if(draft?.goal!==goal || draft.botId!==botId || Boolean(draft.requireArtifact)!==requireArtifact){
    draft={botId,goal,requestId:requestId(),...(roomId?{roomId}:{}),...(requireArtifact?{requireArtifact:true}:{})};
  }
  submitting=true;$("work-submit").disabled=true;show();
  const acknowledged=await bindDispatch(draft);
  try{
    const submitted=await api("/api/work",draft);
    if(!submitted?.id)throw Object.assign(Error("未收到工单编号，请先刷新核对。"),{uncertain:true});
    acknowledged?.();
    historyQuery=null;pages=[];$("history-query").value="";
    filter.value="all";
    $("dispatch-status").textContent="已交给"+botName(botId)+"，请在任务记录中查看进度。";
    draft=undefined;
    if($("goal").value.trim()===goal && $("worker").value===botId && fileRequired.checked===requireArtifact){
      $("goal").value="";
      fileRequired.checked=false;
    }
    if(submitted?.id){lastPoll++;draw([submitted,...known.filter(task=>task.id!==submitted.id)]);}
    await poll();
  }catch(err){
    show(err.message+(err.uncertain?(acknowledged?" 原样重发会沿用原请求号。":" 仅当前页面保留原请求号，请先核对任务记录。"):""));
    if(err.status===401)bearerExpired();
  }finally{if($("dispatch-status").textContent==="正在提交…")$("dispatch-status").textContent="未收到交办回执。";submitting=false;$("work-submit").disabled=authFailed||!$("worker").value;}
});
$("work-refresh").addEventListener("click",()=>void poll());
$("worker").addEventListener("change",selectWorker);

async function launch(){
  if(!token){status("尚未连接");bearerExpired();return;}
  try{
    const state=await api("/api/state");
    canManage=state.canManage!==false;
    for(const bot of state.bots)bots.set(bot.id,bot);
    const askedRoom=params.get("room");
    const room=state.rooms?.find(r=>r.id===askedRoom);
    if(askedRoom && !room){
      invalidRoom=true;status("找不到这条关联会话");
      show("未将这个链接改派到其他会话。请回会话列表重新打开工作台。");return;
    }
    roomId=room?.id || null;
    const workers=state.bots.filter(b=>["api","synthetic"].includes(b.backend) && (!room || room.members.includes(b.id)));
    const label=room?.name;
    if(label)$("work-context").textContent="来自会话："+label+"。只将下方任务文字发给指定机器人，不附带聊天正文。";
    if(label)$("work-back").href="/#room="+encodeURIComponent(room.id);
    const blank=make("option","请选择机器人");blank.value="";
    $("worker").replaceChildren(blank,...workers.map((b)=>{
      const option=make("option",b.name);option.value=b.id;return option;
    }));
    const requested=params.get("bot");
    if(workers.some(b=>b.id===requested))$("worker").value=requested;
    if(!workers.length){
      $("work-context").textContent="当前没有可执行工作任务的机器人。先配置 API 工作后端；DSH 接入的对话仍在会话页。";
    }
    selectWorker();
    hostname=state.hostname || "";
    await poll();
    listen();
    document.addEventListener?.("visibilitychange",()=>{if(!document.hidden)void poll();});
  }catch(e){status("尚未连接");show(e.message);}
}

// D1：全量 2.5s 轮询已删；刷新由 SSE 事件、手动刷新与 visibilitychange 驱动，
// SSE error 时一次性全量恢复。
function listen() {
  if (!Crew) return;
  Crew.connectEvents({
    onStatus(s) {
      if (s === "live") { sseDown = false; status("服务在线 · 实时推送"); }
      else if (s === "down" && !sseDown) { sseDown = true; status("实时通道中断，全量恢复一次…"); void poll(); void pollTickets(); }
    },
    onEvent(event) {
      const type = event.type || event.topic || event.event || "";
      if (/^(task\.state|approval\.|bot\.)/.test(type)) void poll();
      if (/^ticket\./.test(type)) void pollTickets();
    },
  });
}

const ticketCards=new Map(), pendingTickets=new Set(), followDrafts=new Map();
let ticketPollActive=false,ticketPollQueued=false,ticketSources="", initialTicketDraft, initialTicketBusy=false;
const archiveView=()=>$("ticket-view").value==="only"?"only":"excluded";
let showTickets=params.has("tickets");
const ticketStatus=(message="")=>{$("ticket-status").textContent=message;};
// —— 工单管理（Grok §1.2③48）：置顶/标签/归档/排序。字段缺失（服务端未接线）时按未置顶/
// 无标签/未归档兼容渲染，不报错。——
let ticketSort="recent", lastTicketData={sources:[],tickets:[]};
const ticketStateOrder=["queued","running","awaiting_approval","blocked","completed","failed"];
function normalizeTicket(ticket){
  ticket.pinned=ticket.pinned===true||ticket.pinned===1;
  ticket.tags=Array.isArray(ticket.tags)?ticket.tags:[];
  ticket.archived=ticket.archived===true||ticket.archived===1;
  return ticket;
}
function sortTickets(tickets){
  const rows=[...tickets];
  if(ticketSort==="pinned")rows.sort((a,b)=>(b.pinned?1:0)-(a.pinned?1:0));
  else if(ticketSort==="state")rows.sort((a,b)=>ticketStateOrder.indexOf(a.state)-ticketStateOrder.indexOf(b.state));
  return rows;
}
const sortPick=make("select");
sortPick.setAttribute("aria-label","工单排序");
for(const [value,label] of [["recent","最近"],["pinned","已置顶"],["state","状态"]]){
  const opt=make("option",label);opt.value=value;sortPick.append(opt);
}
sortPick.addEventListener("change",()=>{ticketSort=sortPick.value;paintTickets(lastTicketData);});
const sortHost=$("ticket-panel")?.querySelector?.(".work-section-head");
if(sortHost)sortHost.append(sortPick);
async function ticketSet(ticket,action,body){
  await ticketChange(ticket,async()=>{
    const next=await api("/api/tickets/"+encodeURIComponent(ticket.id)+"/"+action,body);
    if(next && typeof next==="object"){
      if("pinned" in next)ticket.pinned=!!next.pinned;
      if("tags" in next && Array.isArray(next.tags))ticket.tags=next.tags;
      if("archived" in next)ticket.archived=!!next.archived;
    }
  });
  paintTickets(lastTicketData);
}
function operationOptions(){
  return [["inventory","盘点目录"],["file","读取一个文件"]].map(([value,label])=>{
    const option=make("option",label);option.value=value;return option;
  });
}
// E·取证界面：文件类型/媒体探测与证据三档只读渲染。字段缺失时兼容渲染
// （不显示、不报错）；此处不提供任何动态执行入口。
const asList=(value)=>Array.isArray(value)?value:(value?[value]:[]);
const sourceNames={magic:"魔数",extension:"扩展名"};
function typingText(t){
  if(typeof t==="string")return t;
  const type=t?.type??t?.mime;
  const src=typeof t?.source==="string"?t.source:(typeof t?.basis==="string"?t.basis:null);
  const label=src?(sourceNames[src]||src):null;
  const text=type&&label?type+"（"+label+"）":(type||label||"类型未知");
  return (typeof t?.path==="string"&&t.path?t.path+"：":"")+text;
}
function mediaText(m){
  if(typeof m==="string")return m;
  const bits=[];
  if(Number.isFinite(m?.width)&&Number.isFinite(m?.height))bits.push(m.width+"×"+m.height);
  if(Number.isFinite(m?.durationMs)){const s=m.durationMs/1000;bits.push((Number.isInteger(s)?s:s.toFixed(2).replace(/\.?0+$/,""))+" 秒");}
  else if(typeof m?.duration==="string"&&m.duration)bits.push(m.duration);
  return bits.join(" · ")||"未见尺寸或时长";
}
function probeRows(dl,probe){
  const typing=asList(probe.typing),media=asList(probe.media);
  if(typing.length)dl.append(kv("文件类型",typing.map(typingText).join("；")));
  if(media.length)dl.append(kv("媒体探测",media.map(mediaText).join("；")));
}
function tierItems(data){
  const items=[];
  for(const key of ["clues","linked"])for(const it of asList(data?.[key]))items.push(it);
  return items;
}
function tierLine(it){
  if(typeof it==="string")return it;
  const bits=[];
  if(Number.isInteger(it?.line))bits.push("行 "+it.line+(Number.isInteger(it?.column)?" 列 "+it.column:""));
  for(const key of ["symbol","path","target","reason","basis"])if(typeof it?.[key]==="string"&&it[key])bits.push((key==="target"?"→ ":"")+it[key]);
  return bits.join(" · ")||"（无明细）";
}
function tierBoard(data){
  const items=tierItems(data);
  if(!items.length)return null;
  const names={SEEN:"直接所见",INFERRED:"静态推断",UNKNOWN:"未能确认"};
  const buckets={SEEN:[],INFERRED:[],UNKNOWN:[]};
  for(const it of items)(buckets[it?.kind]||buckets.UNKNOWN).push(it);
  const board=make("div");
  const filter=make("div",undefined,"work-actions");
  const columns=[];
  const pick=(shown)=>{for(const [tier,col] of columns)col.hidden=shown!=="all"&&shown!==tier;};
  for(const tier of ["SEEN","INFERRED","UNKNOWN"]){
    const col=make("div");
    col.append(make("p",names[tier]+"（"+tier+"）· "+buckets[tier].length+" 条","work-meta"));
    for(const it of buckets[tier])col.append(make("p",tierLine(it),"work-muted"));
    if(!buckets[tier].length)col.append(make("p","无","work-muted"));
    columns.push([tier,col]);
  }
  for(const tier of ["all","SEEN","INFERRED","UNKNOWN"]){
    const count=tier==="all"?items.length:buckets[tier].length;
    filter.append(button((tier==="all"?"全部":tier)+" "+count,()=>pick(tier)));
  }
  board.append(filter,...columns.map(([,col])=>col));
  return board;
}
function forensicView(data){
  const view=[make("p","未运行样本；以下为静态所见","work-warning")];
  if(asList(data?.typing).length||asList(data?.media).length){
    const dl=make("dl",undefined,"work-fields");probeRows(dl,data||{});view.push(dl);
  }
  const board=tierBoard(data);
  if(board)view.push(board);
  view.push(make("pre",JSON.stringify(data,null,2),"work-preview"));
  return view;
}
function displayArtifact(event, ticket){
  const details=make("details",undefined,"work-evidence");
  const body=make("div");
  let loading=false;
  details.append(make("summary","读回已核产物"),body);
  details.addEventListener("toggle",async()=>{
    if(!details.open || loading || body.dataset.loaded==="yes")return;
    loading=true;body.replaceChildren(make("p","正在读取…","work-muted"));
    try{
      const data=await api("/api/tickets/"+encodeURIComponent(ticket.id)+"/artifacts/"+encodeURIComponent(event.id));
      body.replaceChildren(...forensicView(data));body.dataset.loaded="yes";
    }catch(e){body.replaceChildren(make("p","未能读回："+e.message,"work-warning"));}
    finally{loading=false;}
  });
  return details;
}
function renderTicket(ticket,rec){
  normalizeTicket(ticket);
  const content=rec.data;
  const head=make("div",undefined,"work-card-head");
  const running=ticket.events.some(e=>["queued","running"].includes(e.state));
  const status=ticket.final?.status ?? (running?"处理中":"未结案");
  const statusText={completed:"已结案",partial:"部分完成",blocked:"受阻","处理中":"处理中","未结案":"未结案"};
  head.append(make("h3",ticket.title),make("span",statusText[status]||"状态未知","work-badge"));
  if(ticket.pinned)head.append(make("span","置顶","work-badge ticket-pinned"));
  if(ticket.archived)head.append(make("span","已归档","work-badge ticket-archived-badge"));
  const meta=make("div",undefined,"work-meta");
  meta.append(make("p","来源："+ticket.source),make("p","工单 "+ticket.id+" · 线程 "+ticket.thread+" · 工作员 "+ticket.worker));
  // 置顶/归档控件 + 标签 chips（点 chip 移除，输入框加新标签；上限与校验在服务端）。
  const controls=make("div",undefined,"work-actions ticket-controls");
  controls.append(button(ticket.pinned?"取消置顶":"置顶",()=>void ticketSet(ticket,"pin",{})));
  controls.append(button(ticket.archived?"取消归档":"归档",()=>{
    if(ticket.archived){void ticketSet(ticket,"archive",{archived:false});return;}
    if(window.confirm("归档后工单默认不再出现在列表里。要归档这条工单吗？"))void ticketSet(ticket,"archive",{});
  }));
  const tagInput=make("input");
  tagInput.maxLength=24;tagInput.placeholder="加标签（≤24 字）";tagInput.setAttribute("aria-label","新标签");
  const tagBtn=button("加标签",()=>{
    const tag=tagInput.value.trim();
    if(!tag)return;
    if(ticket.tags.length>=8){ticketStatus("标签最多 8 个。");return;}
    tagInput.value="";
    if(!ticket.tags.includes(tag))void ticketSet(ticket,"tags",{tags:[...ticket.tags,tag]});
  });
  controls.append(tagInput,tagBtn);
  const chips=make("div",undefined,"tag-chips");
  ticket.tags.forEach((tag,index)=>{
    const chip=make("button",tag,"tag-chip");
    chip.type="button";chip.title="点按移除标签";
    chip.setAttribute("aria-label","移除标签 "+tag);
    chip.addEventListener("click",()=>void ticketSet(ticket,"tags",{tags:ticket.tags.filter((_,i)=>i!==index)}));
    chips.append(chip);
  });
  const items=make("ol",undefined,"work-events");
  for(const ev of ticket.events){
    const row=make("li",undefined,"ticket-event");
    const cp=ev.checkpoint;
    const name=ev.kind==="manual"?"首轮":"续办";
    row.append(make("div",name+" · "+(stateNames[ev.state]||ev.state)+" · "+ev.id,"work-meta"));
    if(ev.error)row.append(make("p",ev.error,"work-warning"));
    if(cp){
      const fields=make("dl",undefined,"work-fields");
      fields.append(kv("对象",cp.path || "来源根目录","work-code"),kv("记录数",String(cp.seen ?? "未知")),kv("覆盖",cp.coverage==="sampled"?"抽样":"限定范围"),kv("摘要",cp.sha256,"work-code"));
      probeRows(fields,cp);
      if(cp.previous)fields.append(kv("承接",cp.previous,"work-code"));
      row.append(fields);
      if(cp.unknown)row.append(make("p",cp.unknown,"work-warning"));
      let artifact=rec.artifacts.get(ev.id);
      if(ev.state==="completed"){
        if(!artifact){artifact=displayArtifact(ev,ticket);rec.artifacts.set(ev.id,artifact);}
        row.append(artifact);
      }
    }
    items.append(row);
  }
  const children=[head,meta,controls];
  if(ticket.tags.length)children.push(chips);
  children.push(items);
  if(ticket.final){
    children.push(make("p","结案回执 "+ticket.final.messageId+" · "+ticket.final.evidence.length+" 个阶段，状态以逐项证据为准。","work-meta"));
  }
  content.replaceChildren(...children);
  rec.element.dataset.archived=String(ticket.archived);
  rec.form.hidden=!!ticket.final;
  rec.finish.hidden=!!ticket.final || running || !ticket.events.length;
  rec.finish.disabled=pendingTickets.has(ticket.id);
  rec.send.disabled=pendingTickets.has(ticket.id);
}
async function ticketChange(ticket, job){
  if(pendingTickets.has(ticket.id))return;
  pendingTickets.add(ticket.id);
  const rec=ticketCards.get(ticket.id);
  if(rec){rec.send.disabled=true;rec.finish.disabled=true;}
  ticketStatus();
  try{await job();return true;}
  catch(e){ticketStatus(e.message+(e.uncertain?" 先刷新核对；原样续办会用同一请求编号。":""));return false;}
  finally{pendingTickets.delete(ticket.id);if(rec){rec.send.disabled=false;rec.finish.disabled=false;}void pollTickets();}
}
function createTicketCard(ticket){
  const element=make("article",undefined,"task work-card");
  const data=make("div");
  const form=make("form",undefined,"ticket-entry");
  const action=make("select"),path=make("input");
  action.append(...operationOptions()); action.setAttribute("aria-label","续办操作");
  path.maxLength=512; path.placeholder="相对路径（盘点可留空）"; path.setAttribute("aria-label","续办相对路径");
  const send=make("button","提交同线程续办","quiet");send.type="submit";
  const finish=button("按现有证据结案",async()=>{
    if(!window.confirm("结案后本线程不再接收新事项。要按现有证据结案吗？"))return;
    await ticketChange(ticket,()=>api("/api/tickets/"+encodeURIComponent(ticket.id)+"/final",{}));
  });
  const controls=make("div",undefined,"work-actions");controls.append(send,finish);
  form.append(make("label","同线程续办"),action,path,controls);element.append(data,form);
  const rec={element,data,form,send,finish,signature:"",artifacts:new Map()};
  form.addEventListener("submit",async(e)=>{
    e.preventDefault();const input={kind:"follow_up",action:action.value,path:path.value.trim()};
    if(input.action==="file"&&!input.path){ticketStatus("读取文件须填相对路径。");return;}
    const previous=followDrafts.get(ticket.id);
    const draft=previous?.action===input.action && previous.path===input.path ? previous : {...input,requestId:requestId()};
    followDrafts.set(ticket.id,draft);
    if(await ticketChange(ticket,()=>api("/api/threads/"+encodeURIComponent(ticket.thread)+"/events",draft))){
      if(path.value.trim()===draft.path)path.value="";
      followDrafts.delete(ticket.id);
    }
  });
  return rec;
}
function paintTickets(data){
  lastTicketData={sources:data.sources || [],tickets:(data.tickets || []).map(normalizeTicket)};
  const sources=lastTicketData.sources, tickets=sortTickets(lastTicketData.tickets);
  $("ticket-panel").hidden=!sources.length && !tickets.length && archiveView()!=="only";
  if(showTickets){
    showTickets=false;
    if($("ticket-panel").hidden)show("暂无工单，也未配置授权分析来源。");
    else $("ticket-view").focus();
  }
  $("ticket-form").hidden=!sources.length || archiveView()==="only";
  $("ticket-count").textContent="当前 "+tickets.length+" 份"+(archiveView()==="only"?"已归档":"未归档")+"工单";
  const key=JSON.stringify(sources);
  if(key!==ticketSources){
    const old=$("ticket-source").value;
    $("ticket-source").replaceChildren(...sources.map(s=>{const opt=make("option",s);opt.value=s;return opt;}));
    if(sources.includes(old))$("ticket-source").value=old;
    ticketSources=key;
  }
  const ids=new Set(tickets.map(t=>t.id)), list=$("tickets");
  for(const[id,rec]of ticketCards)if(!ids.has(id)){rec.element.remove();ticketCards.delete(id);}
  for(const [i,ticket]of tickets.entries()){
    const rec=ticketCards.get(ticket.id)||createTicketCard(ticket);
    ticketCards.set(ticket.id,rec);
    const sig=JSON.stringify(ticket);
    if(sig!==rec.signature){rec.signature=sig;renderTicket(ticket,rec);}
    if(list.children[i]!==rec.element)list.insertBefore(rec.element,list.children[i]||null);
  }
}
async function pollTickets(){
  if(!token)return;
  if(ticketPollActive){ticketPollQueued=true;return;}
  const view=archiveView();
  ticketPollActive=true;
  try{
    const data=await api("/api/tickets?archived="+view);
    if(view===archiveView())paintTickets(data);
  }
  catch(e){if(!$("ticket-panel").hidden && !($("ticket-status").textContent))ticketStatus("工单列表未刷新："+e.message);}
  finally{ticketPollActive=false;if(ticketPollQueued){ticketPollQueued=false;void pollTickets();}}
}
$("ticket-view").addEventListener("change",()=>{ticketStatus();void pollTickets();});
$("ticket-refresh").addEventListener("click",()=>void pollTickets());
$("ticket-form").addEventListener("submit",async(e)=>{
  e.preventDefault();if(initialTicketBusy||!token)return;
  const input={source:$("ticket-source").value,title:$("ticket-goal").value.trim(),action:$("ticket-action").value,path:$("ticket-path").value.trim()};
  if(!input.title||!input.source || (input.action==="file"&&!input.path)){ticketStatus("请填写工单名称、选择来源；读取文件须填相对路径。");return;}
  if(!initialTicketDraft || Object.keys(input).some(key=>input[key]!==initialTicketDraft[key]))initialTicketDraft={...input,requestId:requestId()};
  initialTicketBusy=true;$("ticket-submit").disabled=true;ticketStatus();
  try{
    await api("/api/tickets",initialTicketDraft);
    initialTicketDraft=undefined;
    if($("ticket-goal").value.trim()===input.title)$("ticket-goal").value="";
    if($("ticket-path").value.trim()===input.path)$("ticket-path").value="";
    ticketStatus("已收到创建回执。");await pollTickets();
  }catch(e){ticketStatus(e.message+(e.uncertain?" 原样重发会沿用原请求号。":""));}
  finally{initialTicketBusy=false;$("ticket-submit").disabled=false;}
});
void launch();
