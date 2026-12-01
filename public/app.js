const $ = (id) => document.getElementById(id);
const make = (tag, cls, content) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (content != null) n.textContent = content;
  return n;
};
const byId = new Map();
const drafts = new Map();
const pending = new Map();
const taskActions = new Set();
const fmt = new Intl.DateTimeFormat("zh-CN", {hour:"2-digit", minute:"2-digit", month:"numeric", day:"numeric"});
const stamp = (time) => Number.isFinite(new Date(time).getTime()) ? fmt.format(new Date(time)) : "";
const roomCache = new Map();
let token = "";
try { token = sessionStorage.getItem("pangdun-token") || ""; } catch {}
let epoch = 0, roomId = null, rooms = [], rendered = "", directories = "", roomEpoch = 0, busy = false;

function stateLine(value) { $("connection").textContent = value; }
function rememberToken(value) {
  token = value;
  try { if (value) sessionStorage.setItem("pangdun-token", value); else sessionStorage.removeItem("pangdun-token"); } catch {}
}

async function api(path, body) {
  const init = {headers:{"Authorization":"Bearer " + token}, cache:"no-store"};
  if (body !== undefined) {
    init.method = "POST";
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let response;
  try { response = await fetch(path, init); }
  catch { throw Object.assign(new Error("没收到服务器回执。请检查连接。"), {uncertain: true}); }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw Object.assign(new Error(data?.error || "请求未完成（" + response.status + "）"), {status:response.status, uncertain:response.status >= 500});
  if (!data || typeof data !== "object") throw Object.assign(new Error("服务器回执无法读取。"), {uncertain: true});
  return data;
}

function loginView(message = "") {
  epoch++;
  rememberToken("");
  rooms = []; roomId = null; rendered = ""; directories = ""; byId.clear(); drafts.clear(); pending.clear(); taskActions.clear(); roomCache.clear();
  for (const id of ["contacts","groups","messages","tasks","recipient","member-picker"]) $(id).replaceChildren();
  for (const id of ["compose-error","group-error","room-name","room-meta","room-avatar","route-hint"]) $(id).textContent = "";
  $("draft").value = "";
  $("group-form").reset();
  if ($("group-dialog").open) $("group-dialog").close();
  $("chat").hidden = true; $("placeholder").hidden = false;
  $("app").dataset.pane = "directory";
  $("sign-out").hidden = true;
  $("new-group").disabled = true;
  $("auth-error").textContent = message;
  stateLine("尚未连接");
  if (!$("auth-dialog").open) $("auth-dialog").showModal();
  $("auth-token").focus();
}

function botLabel(id) { return byId.get(id)?.name || id || "机器人"; }
function avatar(name, isGroup) { return isGroup ? "群" : Array.from(name.trim())[0] || "聊"; }

function directory(force = false) {
  const signature = JSON.stringify([rooms, [...byId.values()], roomId]);
  if (!force && signature === directories) return;
  directories = signature;
  for (const [kind, key] of [["dm","contacts"],["group","groups"]]) {
    const frag = document.createDocumentFragment();
    for (const room of rooms.filter((r) => r.kind === kind)) {
      const label = make("div", "room-label");
      const bot = kind === "dm" && byId.get(room.members[0]);
      label.append(make("strong", "", room.name), make("small", "", bot ? [bot.role, bot.model].filter(Boolean).join(" · ") || "私聊" : room.members.map(botLabel).join("、")));
      const b = make("button", "room-link"); b.type = "button";
      if (room.id === roomId) b.setAttribute("aria-current","true");
      b.append(make("span","avatar",avatar(room.name,kind === "group")), label);
      b.addEventListener("click", () => selectRoom(room.id));
      frag.append(b);
    }
    if (!frag.childNodes.length) frag.append(make("p","empty",kind === "group" ? "还没有群聊" : "没有已配置的联系人"));
    $(key).replaceChildren(frag);
  }
}

const handoffs = new Map();
function displayHandoff() {
  const src=handoffs.get(roomId);
  $("handoff").hidden=!src;
  $("handoff-label").textContent=src ? "转交 "+botLabel(src.botId)+" 的上一步结果。请选接手人并写交代。" : "";
}
$("cancel-handoff").addEventListener("click",()=>{handoffs.delete(roomId);displayHandoff();});

function roomHeader(room) {
  const isGroup = room.kind === "group";
  $("room-work").setAttribute("href","/work?room="+encodeURIComponent(room.id)+(isGroup?"":"&bot="+encodeURIComponent(room.members[0])));
  $("team-work").hidden=!isGroup;
  $("team-work").setAttribute("href","/team?room="+encodeURIComponent(room.id));
  $("room-name").textContent = room.name;
  $("room-avatar").textContent = avatar(room.name,isGroup);
  const bot = !isGroup && byId.get(room.members[0]);
  $("room-meta").textContent = isGroup ? room.members.map(botLabel).join("、") : [bot?.role,bot?.backend,bot?.model].filter(Boolean).join(" · ") || "私聊";
  const select = $("recipient");
  const before = drafts.get(room.id)?.to ?? select.value;
  const options = [];
  if (isGroup) options.push(makeOption("", room.members.find(id=>byId.get(id)?.primary) ? "默认（"+botLabel(room.members.find(id=>byId.get(id)?.primary))+"）" : "请选择群成员"));
  for (const id of room.members) options.push(makeOption(id, isGroup ? "@" + botLabel(id) : botLabel(id)));
  const next = JSON.stringify(options.map((o)=>[o.value,o.textContent]));
  if (select.dataset.signature !== next) {
    select.replaceChildren(...options); select.dataset.signature = next;
    if (options.some((o)=>o.value === before)) select.value = before;
  }
  select.disabled = !isGroup;
  $("route-hint").textContent = isGroup ? "可以在开头连续 @ 多个群成员" : "";
}

function makeOption(value,label) { const opt = make("option","",label); opt.value=value; return opt; }

function snapshotDraft() {
  if (roomId) drafts.set(roomId, {text:$("draft").value,to:$("recipient").value});
}

function selectRoom(id) {
  const room = rooms.find((r)=>r.id===id);
  if (!room) return;
  if (roomId === id && $("app").dataset.pane === "chat") return;
  snapshotDraft();
  roomId=id; rendered=""; roomEpoch++;
  $("placeholder").hidden=true; $("chat").hidden=false; $("app").dataset.pane="chat";
  $("compose-error").textContent="";
  $("recipient").dataset.signature="";
  $("recipient").value="";
  $("draft").value=drafts.get(id)?.text || "";
  roomHeader(room); displayHandoff(); directory();
  $("messages").replaceChildren(make("p","empty","正在加载会话…"));
  $("tasks").replaceChildren();
  if (roomCache.has(id)) renderRoom(roomCache.get(id),true);
  void pollRoom();
}

const statuses = {queued:"排队中",running:"进行中",stopping:"正在停手",stopped:"已停手",failed:"失败",interrupted:"中断，待检查",complete:"已完成",completed:"已完成",uncertain:"结果未知",blocked:"受阻"};
function renderRoom(room, newRoom = false) {
  roomHeader(room);
  const messages = room.messages || [], tasks = room.tasks || [];
  const signature=JSON.stringify([messages,tasks,room.crewTasks,room.teamFinals]);
  if (rendered === signature && !newRoom) return;
  rendered=signature;
  const timeline=$("timeline");
  const nearBottom = newRoom || timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 120;
  const messageNodes = messages.map((m)=>{
    const authorId = m.botId || m.author;
    const mine = m.role==="user" || ["user","owner","human","你"].includes(m.author);
    const who = mine ? "你" : botLabel(authorId);
    const node=make("article","msg" + (mine?" mine":""));
    node.append(make("p","meta",[who,stamp(m.createdAt)].filter(Boolean).join(" · ")),make("div","bubble",m.text));
    if(!mine && room.kind==="group" && room.members.includes(authorId)){
      const reply=make("button","quiet reply-button","回复 "+who);
      reply.type="button";
      reply.addEventListener("click",()=>{ $("recipient").value=authorId; snapshotDraft(); $("draft").focus(); });
      node.append(reply);
    }
    return node;
  });
  $("messages").replaceChildren(...(messageNodes.length ? messageNodes : [make("p","empty","还没有消息。")]));
  const taskNodes = tasks.map((task)=>{
    const s=task.state || task.status;
    const card=make("article","task"); const head=make("div","task-header");
    const title=make("span","task-status",botLabel(task.botId) + " · " + (statuses[s] || s || "未知状态"));
    head.append(title);
    const action=["running","queued"].includes(s) ? "stop" : ["stopped","failed","interrupted","uncertain","blocked"].includes(s) ? "resume" : "";
    if (action) {
      const button=make("button","quiet",action === "stop" ? "停手" : "续办");
      button.type="button"; button.disabled=taskActions.has(task.id); button.dataset.taskId=task.id;
      button.addEventListener("click",()=>doTaskAction(task, action, button));
      head.append(button);
    }
    if(s==="complete" && room.kind==="group" && room.members.some(id=>id!==task.botId)){
      const button=make("button","quiet","转交");
      button.type="button";
      button.addEventListener("click",()=>{
        handoffs.set(room.id,task); $("recipient").value=""; snapshotDraft(); displayHandoff(); $("draft").focus();
      });
      head.append(button);
    }
    card.append(head);
    if (task.error) card.append(make("p","error",task.error));
    return card;
  });
  for(const task of room.crewTasks||[]){
    const card=make("article","task");
    card.append(make("p","task-status",botLabel(task.botId)+" · "+(task.state==="awaiting_approval"?"需要你审批":task.state==="completed"?"已交付":statuses[task.state]??task.state)));
    card.append(make("p","",task.goal));
    if(task.result)card.append(make("p","",task.result));
    const link=make("a","work-link","查看审批、工具回执和文件证据");
    link.setAttribute("href","/work?room="+encodeURIComponent(room.id)+"&bot="+encodeURIComponent(task.botId));
    card.append(link);taskNodes.push(card);
  }
  for(const delivery of room.teamFinals||[]){
    const card=make("article","task");
    card.append(make("p","task-status","协作最终交付 · "+(delivery.status==="completed"?"完成":"受阻")),
      make("p","",delivery.reason),make("small","",delivery.messageId));
    taskNodes.push(card);
  }
  $("tasks").replaceChildren(...taskNodes);
  if (nearBottom) timeline.scrollTop=timeline.scrollHeight;
}

async function doTaskAction(task, action, button) {
  if (taskActions.has(task.id)) return;
  const s=task.state || task.status;
  if (action==="resume" && ["stopped","interrupted","uncertain","failed"].includes(s) && !window.confirm("请先确认上一轮没有完成。续办可能重新请求模型，是否继续？")) return;
  const current=roomId, generation=epoch;
  taskActions.add(task.id); button.disabled=true;
  try {
    await api("/api/tasks/"+encodeURIComponent(task.id)+"/"+action,{});
    if (generation===epoch && roomId===current) await pollRoom();
  } catch (e) {
    if (generation===epoch && roomId===current) $("compose-error").textContent=e.message;
  } finally {
    taskActions.delete(task.id);
    button.disabled=false;
    if (generation===epoch && roomId===current) {
      for (const control of $("tasks").querySelectorAll("button[data-task-id]")) {
        if (control.dataset.taskId===task.id) control.disabled=false;
      }
    }
  }
}

async function pollRoom() {
  if (!token || !roomId) return;
  const generation=roomEpoch, session=epoch, id=roomId;
  try {
    const room=await api("/api/rooms/"+encodeURIComponent(id));
    if (session!==epoch || roomId!==id || generation!==roomEpoch) return;
    roomCache.set(id,room); renderRoom(room);
  } catch (e) {
    if (session!==epoch || roomId!==id || generation!==roomEpoch) return;
    if (e.status===401) loginView("访问口令无效或已失效。");
    else stateLine(e.message);
  }
}

async function refresh() {
  if (!token || busy) return;
  busy=true;
  const generation=epoch;
  try {
    const state=await api("/api/state");
    if (generation!==epoch) return;
    rooms=state.rooms; byId.clear();
    for (const bot of state.bots) byId.set(bot.id,bot);
    directory();
    $("new-group").disabled=byId.size<2;
    $("sign-out").hidden=false;
    if ($("auth-dialog").open) $("auth-dialog").close();
    stateLine("服务在线 · 本地工作区");
    await pollRoom();
  } catch (e) {
    if (generation!==epoch) return;
    if (e.status===401) loginView("访问口令无效或已失效。");
    else {
      stateLine(e.message);
      if (!$("auth-dialog").open && !$("sign-out").hidden) return;
      if (!$("auth-dialog").open) $("auth-dialog").showModal();
      $("auth-error").textContent=e.message;
    }
  } finally { busy=false; }
}

$("auth-dialog").addEventListener("cancel",(e)=>e.preventDefault());
$("auth-form").addEventListener("submit",async (e)=>{
  e.preventDefault(); $("auth-error").textContent="";
  if (busy) return;
  rememberToken($("auth-token").value.trim()); $("auth-token").value="";
  $("auth-submit").disabled=true;
  await refresh();
  $("auth-submit").disabled=false;
});
$("sign-out").addEventListener("click",()=>loginView());
$("back").addEventListener("click",()=>{snapshotDraft(); $("app").dataset.pane="directory";});
$("recipient").addEventListener("change",snapshotDraft);
$("draft").addEventListener("input",snapshotDraft);

function requestId() {
  return globalThis.crypto.randomUUID?.() || [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map((b)=>b.toString(16).padStart(2,"0")).join("");
}

$("composer").addEventListener("submit",async (e)=>{
  e.preventDefault();
  if (!roomId || !token || $("send").disabled) return;
  const id=roomId, generation=epoch;
  let text=$("draft").value.trim(), botId=$("recipient").value;
  if (!text) return;
  const room=rooms.find((r)=>r.id===id);
  if (room?.kind==="group") {
    if (!botId && !text.startsWith("@") && !room.members.some(id=>byId.get(id)?.primary)) {
      $("compose-error").textContent="群里没有配置默认接话人，请选一位群成员。"; return;
    }
  }
  const sourceTaskId=handoffs.get(id)?.id;
  if(sourceTaskId && (!botId || botId===handoffs.get(id)?.botId)){
    $("compose-error").textContent="请选择另一位群成员接手。";return;
  }
  const previous=pending.get(id);
  const key=previous?.text===text && previous.botId===botId && previous.sourceTaskId===sourceTaskId ? previous.requestId : requestId();
  pending.set(id,{text,botId,sourceTaskId,requestId:key});
  $("send").disabled=true; $("compose-error").textContent="";
  try {
    await api("/api/rooms/"+encodeURIComponent(id)+"/messages",{text, ...(botId ? {botId}:{}), ...(sourceTaskId ? {sourceTaskId}:{}), requestId:key});
    if (generation!==epoch) return;
    if (roomId===id && $("draft").value.trim()===text) {
      $("draft").value=""; snapshotDraft();
    } else if (drafts.get(id)?.text.trim()===text && roomId!==id) {
      drafts.set(id,{...drafts.get(id),text:""});
    }
    pending.delete(id); if(handoffs.get(id)?.id===sourceTaskId)handoffs.delete(id); if(roomId===id){displayHandoff();await pollRoom();}
  } catch (e) {
    if (generation!==epoch) return;
    if (!e.uncertain) pending.delete(id);
    if (roomId===id) $("compose-error").textContent=e.message + (e.uncertain ? " 原文重发会沿用同一请求编号。" : "");
  } finally { $("send").disabled=false; }
});

$("new-group").addEventListener("click",()=>{
  $("group-form").reset(); $("group-error").textContent="";
  $("member-picker").replaceChildren(...[...byId.values()].map((bot)=>{
    const node=make("label"); const box=make("input");
    box.type="checkbox"; box.value=bot.id; box.name="members";
    node.append(box, document.createTextNode(bot.name + (bot.role ? " · "+bot.role : ""))); return node;
  }));
  $("group-dialog").showModal(); $("group-name").focus();
});
$("cancel-group").addEventListener("click",()=>$("group-dialog").close());
$("group-form").addEventListener("submit",async (e)=>{
  e.preventDefault();
  if ($("create-group").disabled) return;
  const name=$("group-name").value.trim(), members=new FormData(e.target).getAll("members"), generation=epoch;
  $("group-error").textContent="";
  if (!name || members.length<2) { $("group-error").textContent="请输入群名，并至少选择两个机器人。"; return; }
  $("create-group").disabled=true;
  try {
    const created=await api("/api/groups",{name,members});
    if (generation!==epoch) return;
    const group=created.room || created;
    if (!group.id) throw new Error("建群已返回，但未收到群编号。请刷新列表后再决定是否重试。");
    if (!rooms.some((r)=>r.id===group.id)) rooms.push({id:group.id, name, members, kind:"group"});
    if ($("group-dialog").open) $("group-dialog").close();
    selectRoom(group.id);
    void refresh();
  } catch (e) {
    if (generation===epoch) {
      $("group-error").textContent=e.message+(e.uncertain?" 请先回联系人核对群是否已创建，再决定是否重试。":"");
      if (e.uncertain) void refresh();
    }
  } finally { $("create-group").disabled=false; }
});

if (token) void refresh(); else loginView();
setInterval(()=>{if(!document.hidden) void refresh();}, 2500);
document.addEventListener("visibilitychange",()=>{if(!document.hidden) void refresh();});
