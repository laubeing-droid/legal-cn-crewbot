let canManage=false;
const $ = (id) => document.getElementById(id);
const make = (tag, cls, content) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (content != null) n.textContent = content;
  return n;
};
const byId = new Map();
const drafts = new Map();
const ledger = new Map();      // B6 四步发送账：requestId -> {roomId,text,botId,sourceTaskId,taskId,outboxId,state,at}
const readCursor = new Map();  // B5 已读/对账游标：roomId -> 已对账的 outbox rowid
const taskActions = new Set();
const fmt = new Intl.DateTimeFormat("zh-CN", {hour:"2-digit", minute:"2-digit", month:"numeric", day:"numeric"});
const clock = new Intl.DateTimeFormat("zh-CN", {hour:"2-digit", minute:"2-digit"});
const stamp = (time) => Number.isFinite(new Date(time).getTime()) ? fmt.format(new Date(time)) : "";
const roomCache = new Map();
const Crew = globalThis.CrewUI; // /shared.js；缺失时页面退回无实时功能的基础模式
let token = "";
try { token = (window.crewbotDeviceToken || localStorage.getItem("pangdun-token")) || ""; } catch {}
let epoch = 0, roomId = null, rooms = [], rendered = "", directories = "", roomEpoch = 0, busy = false;
let hostname = "", offlineNet = false;

// D2/B5：草稿、发送记录、已读游标落 localStorage（重启找回）；访问口令同样落
// localStorage（Grok 登录态口径：保持登录，退出登录时清除）。
const local = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch {} },
  remove(key) { try { localStorage.removeItem(key); } catch {} },
};
function revive(key) {
  try {
    const parsed = JSON.parse(local.get(key) || "null");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return new Map(Object.entries(parsed));
  } catch {}
  return new Map();
}
for (const [key, value] of revive("pangdun-drafts")) if (value && typeof value === "object") drafts.set(key, {
  text:String(value.text ?? ""), to:String(value.to ?? ""),
  // Grok §1.2③42：草稿条目扩展回复引用与附件暂存（重启找回）。
  ...(typeof value.replyToId === "string" && value.replyToId ? {replyToId: value.replyToId, replyQuote: String(value.replyQuote ?? "")} : {}),
  ...(value.isFork === true ? {isFork: true} : {}),
  ...(typeof value.taskId === "string" && value.taskId ? {taskId: value.taskId} : {}),
  ...(Array.isArray(value.attachments) ? {attachments: value.attachments.filter((a)=>a && typeof a.stagedId === "string")} : {}),
});
// B6 四步账：prepared → queued（POST 发出）→ sent（服务端 202）→ delivered（SSE 回声）；
// 失败/超 30 秒未 sent 标 unsent（未送达红点），原文留输入框，重发沿用同一 requestId。
for (const [key, value] of revive("pangdun-pending")) {
  if (value && typeof value === "object" && typeof value.requestId === "string") {
    ledger.set(key, {...value, requestId: key,
      state: ["prepared","queued","sent","delivered","unsent"].includes(value.state) ? value.state : "queued",
      taskId: typeof value.taskId === "string" ? value.taskId : null,
      outboxId: typeof value.outboxId === "string" ? value.outboxId : null,
      at: Number.isFinite(value.at) ? value.at : Date.now()});
  }
}
for (const [key, value] of revive("pangdun-read-cursor")) if (Number.isFinite(value) && value > 0) readCursor.set(key, value);
const persist = () => {
  local.set("pangdun-drafts", JSON.stringify(Object.fromEntries(drafts)));
  local.set("pangdun-pending", JSON.stringify(Object.fromEntries(ledger)));
  local.set("pangdun-read-cursor", JSON.stringify(Object.fromEntries(readCursor)));
};
const UNSENT_MS = 30000;
// 重启找回：上一次关页时还停在 queued 的发送，超过时限如实标「未送达」。
for (const [, e] of ledger) if ((e.state === "prepared" || e.state === "queued") && Date.now() - e.at > UNSENT_MS) e.state = "unsent";
function sweepUnsent() {
  let changed = false;
  for (const [, e] of ledger) if ((e.state === "prepared" || e.state === "queued") && Date.now() - e.at > UNSENT_MS) { e.state = "unsent"; changed = true; }
  if (changed) { persist(); paintPending(); }
}
if (typeof setTimeout === "function") {
  const sweep = () => { sweepUnsent(); setTimeout(sweep, 10000); };
  setTimeout(sweep, 10000);
}

// C4/C5：由 SSE 活动事件驱动的本地视图状态。
const streams = new Map();     // taskId -> {botId, roomId, text} 正在生成的草稿
const presence = new Map();    // botId -> {label, until} 在场标记（按动作细分文案）
const pendingClear = new Map(); // botId -> 终态结算定时器（停留 8 秒再归位；重复事件清旧）
const blockedSince = new Map(); // botId -> 进入 blocked/awaiting_approval 的时刻
const botState = new Map();    // botId -> 最新任务态（六态）
const unread = new Map();      // roomId -> 未读计数
const pendingRead = new Map(); // roomId -> Set(outbox 编号)，会话展开才上报 read
const stateDot = {queued:"dot-queued", running:"dot-running", awaiting_approval:"dot-review", blocked:"dot-blocked", failed:"dot-blocked", completed:"dot-done", complete:"dot-done", delivered:"dot-delivered", prepared:"dot-queued", sent:"dot-sent", unsent:"dot-unsent"};
const stateTitle = {queued:"排队", running:"在干活", awaiting_approval:"待审", blocked:"受阻", failed:"受阻", completed:"完成", complete:"完成", delivered:"已交付", prepared:"排队", sent:"已发出", unsent:"未送达"};
const terminal = ["complete","completed","delivered","failed","blocked","interrupted"];
// B6 四步发送账的展示词与前进序：unsent 只是本机「尚未听到回音」的标记，
// 服务器侧的 sent/delivered 证据（202/回声/对账）仍可把它推进回去；重发则直接置回 queued。
const sendStates = {prepared:"排队中", queued:"排队中", sent:"已发出", delivered:"已送达", unsent:"未送达"};
const sendRank = {prepared:0, unsent:1, queued:2, sent:3, delivered:4};

// 离线期间状态行统一钳到离线文案；联网后由重连成功的「连接已恢复」接棒（Grok 断线三态）。
function stateLine(value) { $("connection").textContent = offlineNet ? "离线，联网后自动恢复" : value; }
function rememberToken(value) {
  token = value;
  try { if (value) localStorage.setItem("pangdun-token", value); else localStorage.removeItem("pangdun-token"); } catch {}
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
  rooms = []; roomId = null; rendered = ""; directories = ""; roomEpoch = 0; hostname = "";
  events?.close(); events = null; liveDown = false;
  streams.clear(); presence.clear(); botState.clear(); unread.clear(); pendingRead.clear();
  for (const timer of pendingClear.values()) clearTimeout(timer);
  pendingClear.clear(); blockedSince.clear();
  abortVoice(); // 登出/掉线重登：进行中的通话静默收尾并关浮层
  for (const key of ["active","review","done","other"]) $(key+"-count").textContent="—";
  byId.clear(); drafts.clear(); ledger.clear(); readCursor.clear(); taskActions.clear(); roomCache.clear();
  local.remove("pangdun-drafts"); local.remove("pangdun-pending"); local.remove("pangdun-read-cursor");
  for (const id of ["contacts","groups","messages","pending","tasks","recipient","member-picker","streams","new-chat-bot"]) $(id).replaceChildren();
  for (const id of ["compose-error","group-error","room-name","room-meta","room-avatar","route-hint","presence"]) $(id).textContent = "";
  $("draft").value = "";
  quoteBar.replaceChildren(); quoteBar.hidden = true;
  attachBar.replaceChildren(); attachBar.hidden = true;
  $("group-form").reset();
  if ($("group-dialog").open) $("group-dialog").close();
  $("chat").hidden = true; $("placeholder").hidden = false;
  $("app").dataset.pane = "directory";
  $("sign-out").hidden = true;
  $("new-group").disabled = true;
  $("new-chat-open").disabled = true;
  $("mention-all").hidden = true;
  $("auth-error").textContent = message;
  stateLine("尚未连接");
  if (!$("auth-dialog").open) $("auth-dialog").showModal();
  if(window.crewbotDeviceToken) $("auth-submit").focus();
  else $("auth-token").focus();
}

function botLabel(id) { return byId.get(id)?.name || id || "机器人"; }
function avatar(name, isGroup, bot) { if (!isGroup && bot?.avatar) return bot.avatar; return isGroup ? "群" : Array.from(name.trim())[0] || "聊"; }
function makeOption(value,label) { const opt = make("option","",label); opt.value=value; return opt; }

function dotFor(state) {
  const cls = stateDot[state];
  if (!cls) return null;
  const dot = make("span", "status-dot " + cls, cls === "dot-done" || cls === "dot-sent" ? "✓" : cls === "dot-delivered" ? "✓✓" : cls === "dot-unsent" ? "!" : "");
  dot.dataset.state = state;
  dot.title = stateTitle[state] || state;
  dot.setAttribute("aria-hidden","true");
  return dot;
}
function roomDot(room, kind) {
  if (kind === "dm") return dotFor(botState.get(room.members[0]));
  const priority = ["awaiting_approval","blocked","failed","running","queued","delivered","completed"];
  const states = room.members.map((id) => botState.get(id)).filter(Boolean);
  for (const key of priority) if (states.includes(key)) return dotFor(key);
  return null;
}

function directory(force = false) {
  const signature = JSON.stringify([rooms, [...byId.values()], roomId, [...botState], [...unread]]);
  if (!force && signature === directories) return;
  directories = signature;
  paintNewChat();
  for (const [kind, key] of [["dm","contacts"],["group","groups"]]) {
    const frag = document.createDocumentFragment();
    for (const room of rooms.filter((r) => r.kind === kind)) {
      const label = make("div", "room-label");
      const bot = kind === "dm" && byId.get(room.members[0]);
      if (bot?.visibility === "hidden" && room.id!==roomId && !unread.has(room.id)) continue;
      label.append(make("strong", "", room.name), make("small", "", bot ? bot.title || (bot.primary ? "默认接话人" : "私聊") : room.members.map(botLabel).join("、")));
      const b = make("button", "room-link"); b.type = "button";
      if (room.id === roomId) b.setAttribute("aria-current","true");
      const dot = roomDot(room, kind);
      b.dataset.room = room.id;
      if (dot) label.append(make("small","room-state",dot.title));
      b.append(make("span","avatar",avatar(room.name,kind === "group", kind === "group" ? undefined : byId.get(room.members[0]))), label);
      if (dot) b.append(dot);
      const count = unread.get(room.id);
      if (count) b.append(make("span","unread-badge",String(count)));
      b.addEventListener("click", () => selectRoom(room.id));
      frag.append(b);
    }
    if (!frag.childNodes.length) frag.append(make("p","empty",kind === "group" ? "建个群，让几位同事一起做事。" : "暂无可见联系人，可查看全部机器人。"));
    const focused=document.activeElement?.dataset?.room;
    $(key).replaceChildren(frag);
    if(focused)Array.from($(key).children).find(b=>b.dataset.room===focused)?.focus({preventScroll:true});
  }
}

// C1：新聊天面板（选 Bot 开 dm）。
function paintNewChat() {
  const select = $("new-chat-bot");
  const signature = JSON.stringify([...byId.values()].map((b) => [b.id, b.name, b.role]));
  if (select.dataset.signature === signature && byId.size) return;
  select.dataset.signature = signature;
  select.replaceChildren(makeOption("", "选一位机器人开聊"), ...[...byId.values()].map((b) => makeOption(b.id, b.name)));
  $("new-chat-open").disabled = !select.value;
}
$("new-chat-bot").addEventListener("change",()=>$("new-chat-open").disabled=!$("new-chat-bot").value);
$("new-chat-open").addEventListener("click",async()=>{
  const id = $("new-chat-bot").value;
  if (!id) return;
  const dmId = "dm:" + id;
  if (!rooms.some((r) => r.id === dmId)) await refresh();
  if (rooms.some((r) => r.id === dmId)) selectRoom(dmId);
});

const handoffs = new Map();
function displayHandoff() {
  const src=handoffs.get(roomId);
  $("handoff").hidden=!src;
  $("handoff-label").textContent=src ? "转交 "+botLabel(src.botId)+" 的上一步结果。请选接手人并写交代。" : "";
}
$("cancel-handoff").addEventListener("click",()=>{handoffs.delete(roomId);displayHandoff();});
// 群聊须知：首次打开任一群会话显示，「知道了」后落 localStorage 永不再显。
$("group-notice-ok").addEventListener("click",()=>{ local.set("pangdun-group-notice-dismissed","1"); $("group-notice").hidden=true; });

// C4：在场标记按动作细分（Grok 口径）：task.phase {phase,name} 映射文案，name 缺失回落「在干活…」。
const phaseLabels = {reconnecting:"暂时连不上模型，正在重连…",generating:"正在思考…", web_search:"正在搜索…", browser_open:"正在浏览网页…", browser_read:"正在浏览网页…", run_command:"正在运行命令…", create_file:"正在写文件…", edit_file:"正在写文件…", webhook_post:"正在发送…", mcp_call:"正在发送…"};
function activityLabel(phase, name) {
  return phaseLabels[phase === "tool" ? name : phase] || "在干活…";
}
function paintPresence() {
  const room = rooms.find((r) => r.id === roomId);
  const active = room?.members.map((id) => [id, currentPresence(id)]).find(([, label]) => label);
  $("presence").textContent = active ? botLabel(active[0]) + " " + active[1] : "";
}
function currentPresence(botId) {
  const entry = presence.get(botId);
  if (!entry) return null;
  if (entry.until < Date.now()) { presence.delete(botId); return null; }
  return entry.label;
}
function clearPresenceTimer(botId) {
  const timer = pendingClear.get(botId);
  if (timer) { clearTimeout(timer); pendingClear.delete(botId); }
}
function setPresence(payload, label) {
  if (!payload.botId) return;
  if (!label) presence.delete(payload.botId);
  else { clearPresenceTimer(payload.botId); presence.set(payload.botId, {label, until: Date.now() + 20000}); }
  directory();
  paintPresence();
}
// 终态结算：停留 8 秒再归位；同一 bot 重复事件先清旧定时器。
function settlePresence(botId) {
  if (typeof setTimeout !== "function") return;
  clearPresenceTimer(botId);
  pendingClear.set(botId, setTimeout(() => {
    pendingClear.delete(botId);
    blockedSince.delete(botId);
    setPresence({botId}, null);
  }, 8000));
}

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
// Grok §1.2⑦87：通知内存去重——key=taskId+kind，上限 256，超出淘汰最旧；命中不重复弹。
const notifySeen = new Map();
function notifyOnce(key) {
  if (notifySeen.has(key)) return false;
  notifySeen.set(key, true);
  if (notifySeen.size > 256) notifySeen.delete(notifySeen.keys().next().value);
  return true;
}

function roomHeader(room) {
  const isGroup = room.kind === "group";
  $("room-work").setAttribute("href","/work?room="+encodeURIComponent(room.id)+(isGroup?"":"&bot="+encodeURIComponent(room.members[0])));
  $("team-work").hidden=!isGroup;
  $("team-work").setAttribute("href","/team?room="+encodeURIComponent(room.id));
  $("room-name").textContent = room.name;
  $("room-avatar").textContent = avatar(room.name,isGroup, !isGroup && byId.get(room.members[0]));
  const bot = !isGroup && byId.get(room.members[0]);
  $("room-meta").textContent = isGroup ? room.members.length+" 位同事" : [bot?.title,bot?.backend==="synthetic"?"合成演示":bot?.model].filter(Boolean).join(" · ") || "私聊";
  $("routing").hidden = !isGroup;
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
  $("mention-all").hidden = !isGroup;
  $("route-hint").textContent = "";
  paintPresence();
  paintVoiceButton(room);
}

function snapshotDraft() {
  if (roomId) {
    const prev = drafts.get(roomId) || {};
    drafts.set(roomId, {text:$("draft").value,to:$("recipient").value,
      ...(prev.replyToId ? {replyToId: prev.replyToId, replyQuote: String(prev.replyQuote ?? "")} : {}),
      ...(prev.isFork ? {isFork: true} : {}),
      ...(prev.taskId ? {taskId: prev.taskId} : {}),
      ...(Array.isArray(prev.attachments) && prev.attachments.length ? {attachments: prev.attachments} : {})});
    persist();
  }
}

// —— Grok §1.2③42：回复引用条 + 附件暂存条。动态插进 composer（不改 index.html）；
// 静态桩没有 insertBefore 时退回 append。——
const quoteBar = make("div","reply-quote");
const attachBar = make("div","attach-bar");
quoteBar.hidden = true; attachBar.hidden = true;
const insertOrAppend = (parent, node, anchor) => {
  if (typeof parent.insertBefore === "function" && anchor) parent.insertBefore(node, anchor);
  else parent.append(node);
};
insertOrAppend($("composer"), quoteBar, $("handoff"));
insertOrAppend($("composer"), attachBar, $("handoff"));

function setReply(roomKey, patch) {
  const prev = drafts.get(roomKey) || {};
  if (!patch) { delete prev.replyToId; delete prev.replyQuote; delete prev.isFork; }
  else {
    prev.replyToId = patch.replyToId;
    prev.replyQuote = String(patch.replyQuote ?? "").slice(0, 400);
    prev.isFork = patch.isFork === true;
  }
  drafts.set(roomKey, prev);
  persist(); paintQuote();
}
function paintQuote() {
  const entry = roomId ? drafts.get(roomId) : null;
  const q = entry && entry.replyToId ? entry : null;
  quoteBar.replaceChildren();
  quoteBar.hidden = !q;
  if (!q) return;
  const head = make("p","quote-title",(q.isFork ? "在线程中回复" : "回复") + "：" + String(q.replyQuote ?? "").slice(0, 80));
  const pre = make("pre","quote-text",String(q.replyQuote ?? ""));
  const cancel = make("button","quiet","取消引用");
  cancel.type = "button";
  cancel.addEventListener("click", () => setReply(roomId, null));
  quoteBar.append(head, pre, cancel);
}

// —— Grok §1.2③42：附件先暂存后提交。选文件即逐个 stage（base64 JSON，≤20MiB），
// 进度列在草稿上方；发送时随 chat 提交带 stagedId 列表。——
const ATTACHMENT_MAX = 20 * 1024 * 1024;
const ATTACHMENTS_PER_MESSAGE = 8;
const filePick = make("input");
filePick.setAttribute("type","file");
filePick.setAttribute("multiple","multiple");
filePick.setAttribute("aria-label","选择要发送的附件");
filePick.hidden = true;
filePick.addEventListener("change", () => {
  const files = [...(filePick.files || [])];
  filePick.value = "";
  for (const file of files) void stageOne(file);
});
const attachBtn = make("button","quiet","+ 附件");
attachBtn.type = "button";
attachBtn.setAttribute("aria-label","添加附件");
attachBtn.addEventListener("click", () => filePick.click());
insertOrAppend($("compose-row"), attachBtn, $("send"));
$("composer").append(filePick);

function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function stageOne(file) {
  if (!roomId) return;
  const roomKey = roomId; // 上传期间可能切会话：暂存归属锁定发起时的会话
  if (file.size > ATTACHMENT_MAX) { $("compose-error").textContent = "「" + file.name + "」超过 20MiB 上限，未上传。"; return; }
  const draft = drafts.get(roomKey) || {};
  const attachments = [...(draft.attachments || [])];
  if (attachments.length >= ATTACHMENTS_PER_MESSAGE) { $("compose-error").textContent = "一条消息最多带 " + ATTACHMENTS_PER_MESSAGE + " 个附件。"; return; }
  const pending = {name: file.name, bytes: file.size, stagedId: null};
  attachments.push(pending);
  drafts.set(roomKey, {...draft, attachments});
  persist(); paintAttach();
  try {
    if (typeof Blob !== "function" || typeof file.arrayBuffer !== "function" || typeof btoa !== "function") throw new Error("此环境无法读取文件。");
    const staged = await api("/api/attachments/stage", {name: file.name, dataBase64: bytesToBase64(await file.arrayBuffer())});
    pending.stagedId = staged.stagedId;
    if (typeof staged.name === "string" && staged.name) pending.name = staged.name;
    if (Number.isFinite(staged.bytes)) pending.bytes = staged.bytes;
    persist(); paintAttach();
  } catch (e) {
    const rest = (drafts.get(roomKey)?.attachments || []).filter((a) => a !== pending);
    const d = drafts.get(roomKey) || {};
    if (rest.length) d.attachments = rest; else delete d.attachments;
    drafts.set(roomKey, d);
    persist(); paintAttach();
    $("compose-error").textContent = "附件未上传：" + e.message;
  }
}
function paintAttach() {
  const list = roomId ? (drafts.get(roomId)?.attachments || []) : [];
  attachBar.replaceChildren();
  attachBar.hidden = !list.length;
  for (const [index, item] of list.entries()) {
    const row = make("div","attach-row");
    row.append(make("span","attach-name",(item.stagedId ? "已暂存 · " : "上传中 · ") + item.name + " · " + (item.bytes ?? "?") + " 字节"));
    const drop = make("button","quiet","移除");
    drop.type = "button";
    drop.addEventListener("click", () => {
      const d = drafts.get(roomId) || {};
      const rest = (d.attachments || []).filter((_, i) => i !== index);
      if (rest.length) d.attachments = rest; else delete d.attachments;
      drafts.set(roomId, d);
      persist(); paintAttach();
    });
    row.append(drop);
    attachBar.append(row);
  }
}

function selectRoom(id) {
  const room = rooms.find((r)=>r.id===id);
  if (!room) return;
  if (voice.state !== "idle" && voice.state !== "ended" && voice.roomId !== id) abortVoice(); // 切会话：进行中/播纪要的通话静默收尾
  if (roomId === id && $("app").dataset.pane === "chat") { markRead(); return; }
  snapshotDraft();
  local.set("pangdun-last-room", id);
  roomId=id; rendered=""; roomEpoch++;
  $("placeholder").hidden=true; $("chat").hidden=false; $("app").dataset.pane="chat";
  $("group-notice").hidden = room.kind !== "group" || !!local.get("pangdun-group-notice-dismissed");
  $("compose-error").textContent="";
  $("recipient").dataset.signature="";
  $("recipient").value="";
  $("draft").value=drafts.get(id)?.text || "";
  roomHeader(room); displayHandoff(); directory();
  paintQuote(); paintAttach();
  $("messages").replaceChildren(make("p","empty","正在加载会话…"));
  $("streams").replaceChildren();
  $("tasks").replaceChildren();
  markRead();
  paintPending();
  if (roomCache.has(id)) renderRoom(roomCache.get(id),true);
  $("room-name").tabIndex=-1;
  $("room-name").focus({preventScroll:true});
  void pollRoom();
  void reconcileOutbox(id);
}

const statuses = {queued:"排队中",running:"进行中",stopping:"正在停手",stopped:"已停手",failed:"失败",interrupted:"中断，待检查",complete:"已完成",completed:"已完成",uncertain:"结果未知",blocked:"受阻",awaiting_approval:"待你审批",delivered:"已交付"};
// C2：多点名批次（锚点 request_id + batch: 前缀成员）聚合出「在等谁答复」卡。
function waitingCards(tasks) {
  const families = new Map();
  for (const t of tasks) {
    const key = typeof t.requestId === "string" && t.requestId
      ? (t.requestId.startsWith("batch:") ? t.requestId.split(":").slice(1, -1).join(":") : t.requestId)
      : t.id;
    const list = families.get(key) || [];
    list.push(t);
    families.set(key, list);
  }
  const cards = [];
  for (const list of families.values()) {
    if (list.length < 2) continue;
    const done = list.filter((t) => ["complete","completed"].includes(t.state || t.status));
    if (done.length === list.length) continue;
    const card = make("article", "task waiting-card");
    card.append(make("p", "task-status", "在等谁答复 · 已回 " + done.length + "/" + list.length));
    for (const t of list) {
      const s = t.state || t.status;
      card.append(make("p", "waiting-row", botLabel(t.botId) + " · " + (statuses[s] || s || "未知状态") + (["complete","completed"].includes(s) ? " ✓" : "")));
    }
    cards.push(card);
  }
  return cards;
}

function renderRoom(room, newRoom = false) {
  roomHeader(room);
  const messages = room.messages || [], tasks = room.tasks || [];
  const signature=JSON.stringify([messages,tasks,room.crewTasks,room.teamFinals]);
  if (rendered === signature && !newRoom) { paintStreams(); return; }
  rendered=signature;
  const timeline=$("timeline");
  const nearBottom = newRoom || timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 120;
  const messageNodes = messages.map((m)=>{
    const authorId = m.botId || m.author;
    const mine = m.role==="user" || ["user","owner","human","你"].includes(m.author);
    const who = mine ? "你" : botLabel(authorId);
    const node=make("article","msg" + (mine?" mine":""));
    const meta=make("p","meta",[who,stamp(m.createdAt)].filter(Boolean).join(" · "));
    // B6：自己的消息带四步账状态点（排队/已发出/已送达/未送达）。
    if (mine) {
      const entry = entryForMessage(m);
      const dot = entry ? dotFor(entry.state) : null;
      if (dot) meta.append(" ", dot, " ",sendStates[entry.state]);
    }
    node.append(meta);
    // Grok §1.2③42：被引消息以引用块渲染在回复上方。
    if (m.replyToId) {
      const quoted = messages.find((x) => x.id === m.replyToId);
      if (quoted) node.append(make("blockquote","quote-block",(quoted.role === "user" || ["user","owner","human","你"].includes(quoted.author) ? "你" : botLabel(quoted.botId || quoted.author)) + "：" + quoted.text));
    }
    node.append(make("div","bubble",m.text));
    // Grok §1.2③42：消息落账的附件渲染为下载链接（走 /api/attachments/:ticketId/:name）。
    if (Array.isArray(m.attachments) && m.attachments.length) {
      const list = make("ul","attachment-list");
      for (const item of m.attachments) {
        const segs = String(item?.path || "").split("/");
        const tid = segs.shift();
        if (!tid || !segs.length) continue;
        const row = make("li","attachment-row");
        const link = make("a","work-link","附件：" + (item.name || segs.join("/")));
        link.href = "/api/attachments/" + encodeURIComponent(tid) + "/" + segs.map(encodeURIComponent).join("/");
        link.setAttribute("download", item.name || segs.at(-1));
        row.append(link);
        if (Number.isFinite(item.bytes)) row.append(make("small",""," · " + item.bytes + " 字节"));
        list.append(row);
      }
      if (list.childNodes.length) node.append(list);
    }
    // Grok §1.2③42：每条消息两个轻量动作——回复 / 在线文中回复（引用随草稿提交）。
    if (m.id) {
      const replyGo = make("select","reply-go");
      replyGo.setAttribute("aria-label","回复这条消息");
      replyGo.append(makeOption("","回复…"), makeOption("reply","回复"), makeOption("thread","在线程中回复"));
      replyGo.addEventListener("change", () => {
        const mode = replyGo.value;
        replyGo.value = "";
        if (!mode || !roomId) return;
        setReply(roomId,{replyToId: m.id, replyQuote: m.text, isFork: mode === "thread"});
        $("draft").focus();
      });
      node.append(replyGo);
    }
    if(!mine && room.kind==="group" && room.members.includes(authorId)){
      const reply=make("button","quiet reply-button","回复 "+who);
      reply.type="button";
      reply.addEventListener("click",()=>{ $("recipient").value=authorId; snapshotDraft(); $("draft").focus(); });
      node.append(reply);
      // C2：带着当前草稿去找——以该消息的任务为上一步（sourceTaskId）转交另一位成员。
      if (m.taskId) {
        const go = make("select", "handoff-go");
        go.setAttribute("aria-label", "带着当前草稿去找另一位成员");
        go.append(makeOption("", "带着当前草稿去找…"));
        for (const id of room.members) if (id !== authorId) go.append(makeOption(id, "去找 " + botLabel(id)));
        go.addEventListener("change", ()=>{
          const to = go.value;
          go.value = "";
          if (!to) return;
          if (!$("draft").value.trim()) { $("compose-error").textContent = "先在输入框写下要带走的草稿，再选人去找。"; return; }
          $("recipient").value = to;
          handoffs.set(room.id, {id: m.taskId, botId: authorId});
          displayHandoff();
          void sendCurrent();
        });
        node.append(go);
      }
    }
    return node;
  });
  $("messages").replaceChildren(...(messageNodes.length ? messageNodes : [make("p","empty","还没有消息。可以先发一句问候，或点「交办」安排任务。")]));
  const taskNodes = tasks.filter(t => room.kind==="group" || !["complete","completed"].includes(t.state||t.status)).map((task)=>{
    const s=task.state || task.status;
    const card=make("article","task"); const head=make("div","task-header");
    const title=make("span","task-status",botLabel(task.botId) + " · " + (statuses[s] || s || "未知状态"));
    head.append(title);
    if (turnLost(task)) head.append(make("span","turn-lost",TURN_LOST_TEXT));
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
    const awaiting = task.state==="awaiting_approval" && task.approval;
    const outcome=Crew?.deliveryLabel(task);
    card.append(make("p","task-status",botLabel(task.botId)+" · "+(awaiting?"需要你审批":outcome || statuses[task.state] || task.state)));
    if (turnLost(task)) card.append(make("p","turn-lost",TURN_LOST_TEXT));
    card.append(make("p","",task.goal));
    if(task.requireArtifact)card.append(make("small","","必须交付文件"));
    if(awaiting && Crew){
      // C3：审批卡进聊天流（与工作台共享同一卡面片段）。
      card.append(Crew.approvalCard({...task, canManage, botName: botLabel(task.botId)}, {
        hostname,
        renew: async () => {
          await api("/api/work/"+encodeURIComponent(task.id)+"/approval/renew",{confirmed:true,approvalId:task.reviewId});
          await pollRoom();
        },
        allow: () => chatApproval(task, {approvalId: task.approval.approvalId, argHash: task.approval.argHash, allow: true}),
        standing: () => chatStanding(task),
        deny: (reason) => chatApproval(task, {approvalId: task.approval.approvalId, argHash: task.approval.argHash, allow: false, reason}),
      }));
    } else {
      if(task.result)card.append(make("p","",task.result));
      // C5：已核产物给出打开/下载链接（契约下载端点）。
      if (Crew && !["changed","missing"].includes(Crew.deliveryKind(task))) for (const item of task.verification?.verifiedArtifacts || []) {
        const row = make("p", "artifact-links");
        const href = Crew.downloadUrl(task.id, item.path);
        const open = make("a", "work-link", "打开 " + item.path);
        open.href = href; open.target = "_blank"; open.rel = "noreferrer";
        const save = make("a", "work-link", "下载");
        save.href = href; save.setAttribute("download", String(item.path).split("/").at(-1) || item.path);
        row.append(open, " · ", save);
        card.append(row);
      }
    }
    const link=make("a","work-link","查看审批、工具回执和文件证据");
    link.setAttribute("href","/work?room="+encodeURIComponent(room.id)+"&bot="+encodeURIComponent(task.botId)+"&task="+encodeURIComponent(task.id));
    card.append(link);taskNodes.push(card);
  }
  for(const delivery of room.teamFinals||[]){
    const card=make("article","task");
    card.append(make("p","task-status","协作最终交付 · "+(delivery.status==="completed"?"完成":"受阻")),
      make("p","",delivery.reason),make("small","",delivery.messageId));
    taskNodes.push(card);
  }
  $("tasks").replaceChildren(...[...waitingCards(tasks), ...taskNodes]);
  paintPending();
  paintStreams();
  if (nearBottom) timeline.scrollTop=timeline.scrollHeight;
}

// B6：本机还没在服务器消息列表里出现的发送（排队中/未送达）先以本地气泡示出，
// 状态点随四步账推进；服务器列表里已有同一条（按 taskId 或同室同文本对应）就不再重复。
function entryForMessage(m) {
  if (m.taskId) {
    for (const [, e] of ledger) if (e.taskId === m.taskId) return e;
    return null;
  }
  let hit = null;
  for (const [, e] of ledger) {
    if (e.roomId === roomId && e.text === m.text && ["prepared","queued","sent"].includes(e.state)) hit = e;
  }
  return hit;
}
function paintPending() {
  const nodes = [];
  const room = roomCache.get(roomId);
  const serverUser = new Set((room?.messages || []).filter((m) => m.role === "user" && m.taskId).map((m) => m.taskId));
  const serverUserTexts = new Set((room?.messages || []).filter((m) => m.role === "user").map((m) => m.text));
  for (const [key, e] of ledger) {
    if (e.roomId !== roomId) continue;
    if (e.state === "delivered" || (e.taskId && serverUser.has(e.taskId))) continue;
    if (e.state === "sent" && serverUserTexts.has(e.text)) continue;
    const node = make("article", "msg mine");
    node.dataset.requestId = key;
    // Grok §1.2⑥77：「已发出但无确认」改标 no_ack（纯标签替换，账目结构不动）。
    const label = e.state === "unsent" ? (e.rejected ? "发送失败" : "no_ack · 已发出，未获确认") : (sendStates[e.state] || e.state);
    const meta = make("p", "meta", "你 · " + label);
    const dot = dotFor(e.state);
    if (dot) meta.append(" ", dot);
    node.append(meta, make("div", "bubble", e.text));
    if (e.state === "unsent") {
      const again = make("button", "quiet resend-button", "重发");
      again.type = "button";
      again.addEventListener("click", () => void resendEntry(e, again));
      node.append(again);
    }
    nodes.push(node);
  }
  $("pending").replaceChildren(...nodes);
  if (nodes.length) $("timeline").scrollTop = $("timeline").scrollHeight;
}
function advance(entry, state) {
  // 只前进不回退（unsent 位置在 prepared 之后、queued 之前，故服务器证据能盖过它）。
  if (sendRank[entry.state] === undefined || sendRank[state] === undefined) return false;
  if (sendRank[state] <= sendRank[entry.state]) return false;
  entry.state = state;
  persist();
  paintPending();
  return true;
}
function ledgerByTask(taskId) {
  for (const [, e] of ledger) if (e.taskId === taskId) return e;
  return null;
}

// C5：task.delta 边生成边渲染；task.state 落定稿（pollRoom 拉回最终消息）。
function paintStreams() {
  const nodes = [];
  for (const [taskId, s] of streams) {
    if (s.roomId !== roomId) continue;
    const node = make("article", "msg streaming");
    node.dataset.taskId = taskId;
    node.append(make("p", "meta", botLabel(s.botId) + " · 正在写…"), make("div", "bubble", s.text || "…"));
    nodes.push(node);
  }
  $("streams").replaceChildren(...nodes);
  if (nodes.length) $("timeline").scrollTop = $("timeline").scrollHeight;
}
function onDelta(payload) {
  if (!payload.taskId) return;
  const prev = streams.get(payload.taskId);
  const chunk = typeof payload.delta === "string" ? payload.delta : "";
  if (!prev && !chunk) return;
  const next = {botId: payload.botId ?? prev?.botId, roomId: payload.roomId ?? prev?.roomId, text: (prev?.text || "") + chunk};
  streams.set(payload.taskId, next);
  if (next.botId) setPresence({botId: next.botId}, "正在输入…");
  if (next.roomId === roomId) paintStreams();
}
// task.state：聊天任务生命周期（queued/running/completed/failed/…）驱动六态点与落定稿。
function onTaskState(payload) {
  const state = payload.state;
  if (payload.botId && state) { botState.set(payload.botId, state); directory(); }
  if (payload.botId) {
    if (state === "running") {
      blockedSince.delete(payload.botId);
      setPresence({botId: payload.botId}, "在干活…");
    } else if (state && ["completed","failed","blocked","awaiting_approval","stopped","interrupted"].includes(state)) {
      // 受阻/待审带起始时刻；终态一律停留 8 秒再归位。
      if (state === "blocked" || state === "awaiting_approval") {
        if (!blockedSince.has(payload.botId)) blockedSince.set(payload.botId, Date.now());
        setPresence({botId: payload.botId}, "受阻 · 自 " + clock.format(blockedSince.get(payload.botId)));
      }
      settlePresence(payload.botId);
    }
  }
  const stream = streams.get(payload.taskId);
  const text = stream?.text;
  if (state && terminal.includes(state) && stream) {
    streams.delete(payload.taskId);
    if (stream.roomId === roomId) paintStreams();
  }
  if (state === "completed") notifyDone(payload, text);
  if (payload.roomId === roomId) void pollRoom();
}
// task.phase：generating/tool=按动作细分在场标记（{phase,name}）；idle=停笔。只动在场标记，不刷账。
function onTaskPhase(payload) {
  if (!payload.botId) return;
  if (payload.phase === "reconnecting" || payload.phase === "generating" || payload.phase === "tool") setPresence({botId: payload.botId}, activityLabel(payload.phase, payload.name));
  else setPresence({botId: payload.botId}, null);
}
function onMessage(payload) {
  // B6 第四步：SSE 回声（自己那条 user 消息经事件流回来）即 delivered，并向服务器回执 acked。
  if (payload.role === "user" && payload.taskId) {
    const entry = ledgerByTask(payload.taskId);
    if (entry && entry.state !== "delivered") {
      entry.taskId = payload.taskId;
      advance(entry, "delivered");
      if (Crew && entry.outboxId) api(Crew.endpoints.outbox(entry.outboxId), {acked: true}).catch((e) => stateLine("送达回执未完成：" + e.message));
    }
  }
  if (payload.roomId === roomId && !document.hidden) void pollRoom();
}
// outbox.updated：发出的账。自己的发送按事件推进四步账；开着的会话当场报 read；
// 否则他人消息计入未读，等会话展开再报（自己的消息不算未读）。
function onOutbox(payload) {
  if (!payload.id || !payload.roomId || payload.state === "read") return;
  if (payload.fromBot === "user") {
    const entry = ledgerByTask(payload.taskId) || [...ledger.values()].find((e) => e.roomId === payload.roomId && e.state === "queued" && !e.taskId);
    if (entry) {
      entry.taskId = entry.taskId || payload.taskId || null;
      entry.outboxId = entry.outboxId || payload.id;
      if (payload.state === "sent") advance(entry, "sent");
      persist();
      paintPending();
    }
    if (payload.roomId === roomId && !document.hidden) {
      api(Crew.endpoints.outbox(payload.id), {read: true}).catch((e) => stateLine("已读上报未完成：" + e.message));
    }
    return;
  }
  if (payload.roomId === roomId && !document.hidden) {
    api(Crew.endpoints.outbox(payload.id), {read: true}).catch((e) => stateLine("已读上报未完成：" + e.message));
    return;
  }
  unread.set(payload.roomId, (unread.get(payload.roomId) || 0) + 1);
  const ids = pendingRead.get(payload.roomId) || new Set();
  ids.add(payload.id);
  pendingRead.set(payload.roomId, ids);
  directory();
}
function notifyDone(payload, text) {
  if (!notifyOnce(payload.taskId + "|task.completed")) return; // 通知去重：同任务同类别只弹一次
  const bot = byId.get(payload.botId);
  if (!bot?.notify) return;
  if (typeof Notification !== "function" || Notification.permission !== "granted") return;
  const room = rooms.find((r) => r.id === payload.roomId);
  const body = String(text || room?.name || bot.name).slice(-140);
  const note = new Notification("CrewBot · " + bot.name + " 完成了任务", {body, tag: payload.taskId});
  note.addEventListener("click", () => { window.focus(); if (payload.roomId) selectRoom(payload.roomId); note.close(); });
}
// 未读计数只在会话展开（或回到已展开会话）时按 outbox 逐条上报 read 清零。
function markRead() {
  if (!roomId || !Crew) return;
  const ids = pendingRead.get(roomId);
  const had = unread.delete(roomId) || (ids && ids.size > 0);
  pendingRead.delete(roomId);
  if (had) directory();
  for (const id of ids || []) api(Crew.endpoints.outbox(id), {read: true}).catch((e) => stateLine("已读上报未完成：" + e.message));
}

// C4/D1/B5：SSE 订阅（EventSource 语义：自动重连 + since 补缺）；error 时一次性全量恢复
// （refresh），恢复后按已读游标对账发送账；401 回登录。
let events = null, liveDown = false;
// Grok 断线三态：navigator 离线 →「离线，联网后自动恢复」（stateLine 钳制兜住其他报错文案）；
// 恢复在线立即重连，成功后由 onStatus("live") 显示「连接已恢复」。
if (typeof window?.addEventListener === "function") {
  window.addEventListener("offline", () => { offlineNet = true; stateLine("离线，联网后自动恢复"); });
  window.addEventListener("online", () => {
    offlineNet = false;
    if (liveDown && events) { events.close(); events = null; }
    connectLive();
    if (!liveDown) stateLine("服务在线 · 实时推送");
  });
}
function connectLive() {
  if (events || !Crew || !token) return;
  events = Crew.connectEvents({
    onStatus(status) {
      if (status === "live") {
        const recovered = liveDown;
        liveDown = false;
        stateLine(recovered ? "连接已恢复 · 实时推送" : "服务在线 · 实时推送");
        if (recovered && roomId) void reconcileOutbox(roomId);
      } else if (status === "unauthorized") {
        if (token) loginView("访问口令无效或已失效。");
      } else if (status === "down") {
        if (!liveDown) { liveDown = true; stateLine("实时通道中断，正在重连…（先全量恢复一次）"); void refresh(); }
        else stateLine("重连中…");
      }
    },
    onEvent: handleEvent,
  });
}
// B5/B6：断线回来按已读游标 ?since= 补缺，把自己发送的服务端进度对回四步账。
async function reconcileOutbox(id) {
  if (!Crew || !token || !id) return;
  try {
    const data = await api("/api/outbox?room=" + encodeURIComponent(id) + "&since=" + (readCursor.get(id) || 0));
    let top = readCursor.get(id) || 0;
    for (const row of data.rows || []) {
      top = Math.max(top, row.seq);
      if (row.fromBot !== "user" || !row.taskId) continue;
      const entry = ledgerByTask(row.taskId);
      if (!entry) continue;
      entry.taskId = entry.taskId || row.taskId;
      entry.outboxId = entry.outboxId || row.id;
      if (row.state === "sent") advance(entry, "sent");
      if (row.state === "acked" || row.state === "read") advance(entry, "delivered");
    }
    readCursor.set(id, top);
    persist();
    paintPending();
  } catch (e) {
    stateLine("发送账对账未完成：" + e.message);
  }
}
// B3：推送点开跳原会话——深链用 URL hash（#room=<会话编号>），登录后读一次；
// 无深链时回落上次会话（pangdun-last-room），hash 优先。启动选房只做一次。
let deepLinkDone = false;
function openFromHash() {
  if (deepLinkDone) return;
  deepLinkDone = true;
  if (typeof location === "undefined") return;
  let target = new URLSearchParams(location.search).get("room");
  for (const part of (location.hash || "").replace(/^#/, "").split("&")) {
    const [k, v] = part.split("=");
    if (k === "room" && v) target = decodeURIComponent(v);
  }
  if (!target || !rooms.some((r) => r.id === target)) {
    const last = local.get("pangdun-last-room");
    if (last && rooms.some((r) => r.id === last)) target = last;
  }
  if (target) selectRoom(target);
}
function handleEvent(event) {
  const topic = event.topic || "", payload = event.payload || {};
  if (topic === "task.delta") return onDelta(payload);
  if (topic === "task.state") { queueCounts(); return onTaskState(payload); }
  if (topic === "task.phase") return onTaskPhase(payload);
  if (topic === "message.created") return onMessage(payload);
  if (topic === "outbox.updated") return onOutbox(payload);
  // 审批请求/决定落在 crew 工单面上：刷新当前视图让审批卡即时出现/收起。
  if (topic === "approval.required" || topic === "approval.decided") {
    if (payload.roomId === roomId) void pollRoom();
    return;
  }
  if (topic === "team.final" && payload.roomId === roomId) void pollRoom();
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

let countTimer, countRequest = 0;
function queueCounts() {
  if(!Crew || countTimer)return;
  countTimer=setTimeout(async()=>{
    countTimer=null;
    const session=epoch, sequence=++countRequest;
    if(!token)return;
    try{
      const {tasks}=await api("/api/work");
      if (session!==epoch || sequence!==countRequest) return;
      for(const key of ["active","review","done","other"])$(key+"-count").textContent=String(tasks.filter(t=>Crew.workGroup(t)===key).length);
    }catch{
      if(session===epoch && sequence===countRequest) for(const key of ["active","review","done","other"])$(key+"-count").textContent="—";
    }
  },180);
}
async function refresh() {
  if (!token || busy) return;
  busy=true;
  const generation=epoch;
  try {
    const state=await api("/api/state");
    canManage=state.canManage!==false;
    if (generation!==epoch) return;
    rooms=state.rooms; byId.clear();
    for (const bot of state.bots) byId.set(bot.id,bot);
    hostname = state.hostname || "";
    queueCounts();
    directory();
    $("new-group").disabled=byId.size<2;
    $("sign-out").hidden=false;
    if ($("auth-dialog").open) $("auth-dialog").close();
    stateLine("服务在线 · 本地工作区");
    connectLive();
    await pollRoom();
    openFromHash();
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

// C3：聊天流内审批三动作。「始终允许（自动运行）」= 打开岗位级总开关 + 放行本单。
async function chatApproval(task, body) {
  await api("/api/work/"+encodeURIComponent(task.id)+"/approval", body);
  await Promise.all([pollRoom(), refresh()]);
}
async function chatStanding(task) {
  const roster = await api("/api/bots");
  await api("/api/bots", { revision: roster.revision, bot: { id: task.botId, auto_run: true }, requestId: "auto-" + Date.now() + "-" + Math.floor(Math.random() * 1e9) });
  await chatApproval(task, {approvalId: task.approval.approvalId, argHash: task.approval.argHash, allow: true});
}

$("auth-dialog").addEventListener("cancel",(e)=>e.preventDefault());
if(window.crewbotDeviceToken){
  const form=$("auth-form");
  for(const item of form.querySelectorAll("input,label,a")){item.hidden=true;item.disabled=true;}
  $("auth-title").textContent="重新连接主机";
  $("auth-help").textContent="检查私网连接。若设备授权失效，请在连接设置重新配对，无需主机口令。";
  $("auth-submit").textContent="打开连接设置";
}
if(window.location?.hostname==="127.0.0.1" && new URLSearchParams(location.search).get("preview")==="1" && !window.crewbotDeviceToken){
  $("preview-entry").hidden=false;
  $("auth-title").textContent="进入本机体验团队";
  $("auth-help").textContent="请选择启动时提示的 login.crewbot 文件，再点连接。请只用样例资料。停止体验前记得下载文件。";
  $("login-file").onchange=async e=>{
    const file=e.target.files[0];
    $("auth-token").value="";
    if(!file)return;
    try{
      if(file.size>512 || file.name!=="login.crewbot")throw Error();
      const {origin,token}=JSON.parse(await file.text());
      if(e.target.files[0]!==file)return;
      if(origin!==location.origin||typeof token!=="string"||!/^[A-Za-z0-9_-]{43}$/.test(token))throw Error();
      $("auth-token").value=token;
      $("auth-error").textContent="";
      $("auth-submit").focus();
    }catch{
      e.target.value="";
      $("auth-error").textContent="请选本次体验生成的登录文件，并核对启动窗口中的地址。";
    }
  };
}
$("auth-form").addEventListener("submit",async (e)=>{
  e.preventDefault(); $("auth-error").textContent="";
  if(window.crewbotDeviceToken){window.CrewSession?.postMessage("reconnect");return;}
  if (busy) return;
  rememberToken($("auth-token").value.trim()); $("auth-token").value="";$("login-file").value="";
  $("auth-submit").disabled=true;
  await refresh();
  $("auth-submit").disabled=false;
});
$("sign-out").addEventListener("click",()=>{
  if (window.confirm("退出工作区并清除此浏览器中的访问口令、草稿与未发消息？")) loginView();
});
$("first-chat").addEventListener("click",()=>{
  const first=rooms.find(r=>r.kind==="dm" && byId.get(r.members[0])?.primary) || rooms.find(r=>r.kind==="dm");
  if(first)selectRoom(first.id);
});
$("draft").addEventListener("keydown",event=>{
  if (!event.isComposing && (event.ctrlKey || event.metaKey) && event.key==="Enter") {
    event.preventDefault();$("composer").requestSubmit();
  }
});
$("back").addEventListener("click",()=>{snapshotDraft(); $("app").dataset.pane="directory"; $("find").focus();});
$("recipient").addEventListener("change",snapshotDraft);
$("draft").addEventListener("input",snapshotDraft);

function requestId() {
  return globalThis.crypto.randomUUID?.() || [...globalThis.crypto.getRandomValues(new Uint8Array(16))].map((b)=>b.toString(16).padStart(2,"0")).join("");
}

// B6 四步账发送：先记 prepared/queued（含 requestId，持久化），POST 202 置 sent，
// 失败/超时标 unsent（未送达红点、原文留输入框），重发沿用同一 requestId（服务端同编号防重）。
async function postEntry(entry, button) {
  entry.state = "queued";
  entry.at = Date.now();
  delete entry.rejected; // 重发即重新计：旧「发送失败」标记不沿用
  persist();
  if (entry.roomId === roomId) paintPending();
  if (button) button.disabled = true;
  try {
    const task = await api("/api/rooms/" + encodeURIComponent(entry.roomId) + "/messages",
      {text: entry.text, ...(entry.botId ? {botId: entry.botId} : {}), ...(entry.sourceTaskId ? {sourceTaskId: entry.sourceTaskId} : {}),
       // Grok §1.2③42：回复/分叉与附件暂存号随发送提交。
       ...(entry.replyToId ? {replyToId: entry.replyToId, isFork: entry.isFork === true} : {}),
       ...(Array.isArray(entry.attachments) && entry.attachments.length ? {attachments: entry.attachments.map((a)=>a.stagedId).filter(Boolean)} : {}),
       requestId: entry.requestId});
    if (task?.id) entry.taskId = task.id;
    if (typeof task?.outboxId === "string") entry.outboxId = task.outboxId;
    // 202 是本次请求的权威回执：即便 sweep 先标了 unsent（响应慢于 30 秒），也回到 sent。
    if (entry.state !== "delivered") { entry.state = "sent"; persist(); if (entry.roomId === roomId) paintPending(); }
  } catch (e) {
    entry.state = "unsent";
    // 4xx 且非 uncertain：服务器明确拒收 =「发送失败」；其余（断网/5xx/超时）结果未知 =「可能已发出」。
    if (e.status >= 400 && e.status < 500 && !e.uncertain) entry.rejected = true;
    persist();
    if (entry.roomId === roomId) paintPending();
    if (entry.roomId === roomId) $("compose-error").textContent = e.message + " 原文留在输入框，可重发（沿用同一请求编号）。";
    return false;
  } finally {
    if (button) button.disabled = false;
  }
  return true;
}

async function resendEntry(entry, button) {
  if (!entry || entry.state === "queued" || entry.state === "delivered") return;
  if(!window.confirm("按原请求编号重发这条消息？请先核对接收人和内容。"))return;
  await postEntry(entry, button);
  if (entry.state === "sent" && roomId === entry.roomId) {
    if (handoffs.get(entry.roomId)?.id === entry.sourceTaskId) handoffs.delete(entry.roomId);
    await pollRoom();
  }
}

async function sendCurrent() {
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
  // Grok §1.2③42：引用与附件暂存随本条发送；发送成功后清掉（服务端已在落账事务里提交附件）。
  const draftMeta = drafts.get(id) || {};
  const reply = draftMeta.replyToId ? {replyToId: draftMeta.replyToId, replyQuote: draftMeta.replyQuote || "", isFork: draftMeta.isFork === true} : {};
  const stagedAttachments = (Array.isArray(draftMeta.attachments) ? draftMeta.attachments : []).filter((a)=>a && a.stagedId);
  if (draftMeta.attachments?.some(a=>!a.stagedId)) { $("compose-error").textContent="请等附件上传完成。"; return; }
  if (room?.kind==="group" && !botId && (draftMeta.replyToId || stagedAttachments.length) && /^@(所有人|all|everyone|\S+\s+@)/i.test(text)) {
    $("compose-error").textContent="带附件或引用时，请只选一位接话人。"; return;
  }
  const recipients = room?.kind==="group" ? room.name+(botId?" · "+botLabel(botId):"") : botLabel(botId);
  if(!window.confirm("确认发送给 "+recipients+"？"+(stagedAttachments.length?"包含 "+stagedAttachments.length+" 个附件。":"")+"发送后无法撤回。"))return;
  // 同文重发沿用原编号：找本会话最近一条还没送达、内容一致的账目。
  let previous = null;
  for (const [, e] of ledger) {
    if (e.roomId === id && e.text === text && e.botId === botId && e.sourceTaskId === sourceTaskId && e.state !== "delivered") previous = e;
  }
  const key=previous ? previous.requestId : requestId();
  const entry=previous || {requestId:key, roomId:id, text, botId, sourceTaskId, taskId:null, outboxId:null, state:"prepared", at:Date.now(),
    ...reply, ...(stagedAttachments.length ? {attachments: stagedAttachments} : {})};
  ledger.set(key,entry);
  persist();
  paintPending();
  $("send").disabled=true; $("compose-error").textContent="";
  // 传输结果不明的旧消息必须由本人逐条选择重发。
  try {
    const ok = await postEntry(entry);
    if (generation!==epoch) return;
    if (ok) {
      if (roomId===id && $("draft").value.trim()===text) {
        $("draft").value=""; snapshotDraft();
      } else if (drafts.get(id)?.text.trim()===text && roomId!==id) {
        drafts.set(id,{...drafts.get(id),text:""}); persist();
      }
      const d=drafts.get(id);
      if (d && (d.replyToId || d.attachments)) {
        delete d.replyToId; delete d.replyQuote; delete d.isFork; delete d.attachments;
        drafts.set(id,d); persist();
      }
      paintQuote(); paintAttach();
      if(handoffs.get(id)?.id===sourceTaskId)handoffs.delete(id);
      if(roomId===id){displayHandoff();await pollRoom();}
    }
  } finally { $("send").disabled=false; }
}
$("composer").addEventListener("submit",(e)=>{e.preventDefault(); void sendCurrent();});

$("new-group").addEventListener("click",()=>{
  $("group-form").reset(); $("group-error").textContent="";
  $("group-name").required = false; // Grok §1.2②33：建群允许名称留空，首条消息起名
  $("member-picker").replaceChildren(...[...byId.values()].map((bot)=>{
    const node=make("label"); const box=make("input");
    box.type="checkbox"; box.value=bot.id; box.name="members";
    node.append(box, document.createTextNode(bot.name)); return node;
  }));
  $("group-dialog").showModal(); $("group-name").focus();
});
$("cancel-group").addEventListener("click",()=>$("group-dialog").close());
$("group-form").addEventListener("submit",async (e)=>{
  e.preventDefault();
  if ($("create-group").disabled) return;
  const name=$("group-name").value.trim(), members=new FormData(e.target).getAll("members"), generation=epoch;
  $("group-error").textContent="";
  if (members.length<2) { $("group-error").textContent="请至少选择两个机器人；群名可留空，由首条消息起名。"; return; }
  $("create-group").disabled=true;
  try {
    const created=await api("/api/groups",{name: name || "未命名群聊", members});
    if (generation!==epoch) return;
    const group=created.room || created;
    if (!group.id) throw new Error("建群已返回，但未收到群编号。请刷新列表后再决定是否重试。");
    if (!rooms.some((r)=>r.id===group.id)) rooms.push({id:group.id, name: group.name || name || "未命名群聊", members, kind:"group"});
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

$("mention-all").addEventListener("click",()=>{
  if (!roomId) return;
  const current = $("draft").value;
  $("recipient").value="";
  if (!current.startsWith("@所有人")) $("draft").value = "@所有人 " + current.replace(/^@\S+\s*/, "");
  snapshotDraft();
  $("draft").focus();
});

// —— 岗位级语音通话（豆包只当流式识别的耳朵；理解与执行走 DeepSeek 岗位管线）——
// 连接：WS /api/voice?nonce=…&room=…&bot=…（短时单次通话凭证）；
// 上行：二进制帧 = 原始 PCM 16kHz 单声道 int16 小端，每包 20ms（320 样本 = 640 字节），按实时节奏发；
// 下行：JSON 控制帧（started/transcript/ack/reply/interrupted/summary/stopped/error）之后跟
//       二进制 WAV 分段（确认语/工单回执/通话纪要，头在第一帧，流式播报，走同一播放队列）；
// 半双工+打断：说话（中间转写一出现）自动清空播放队列并恢复上行采集；已提交的工单不受打断影响；
// 挂断：发 {event:"stop"} 后服务端保留连接出纪要（最长约 60s），收 summary_audio_done 且播完才收口。
const VOICE_UP_RATE = 16000;
const VOICE_DOWN_RATE = 24000;
const VOICE_FRAME_SAMPLES = 320; // 20ms @ 16kHz
const voiceClock = (secs) => String(Math.floor(secs / 60)).padStart(2, "0") + ":" + String(secs % 60).padStart(2, "0");
const voice = {state:"idle", roomId:null, botId:null, ws:null, ctx:null, src:null, processor:null, stream:null,
  box:null, resamplePos:0, playQueue:[], playing:false, uplinkOpen:false, speaker:null, startedAt:0, timer:0,
  seconds:0, interimRow:null, summaryReceived:false, summaryDone:false,
  wavStream:null, streamMeta:null, streamCarry:null, streamStatus:""};

// 通话入口：仅私聊可用；岗位未配置 voice 通道（/api/state 的 roster 里 bot.voice 缺失）时置灰并提示。
function paintVoiceButton(room) {
  const btn = $("voice-call");
  const isDm = room?.kind === "dm";
  btn.hidden = !isDm;
  if (!isDm) return;
  const ok = !!byId.get(room.members[0])?.voice;
  btn.disabled = !ok;
  btn.textContent = ok ? "通话" : "未开通话";
  btn.title = ok ? "语音通话" : "该岗位未配置语音通道";
}

async function startVoice() {
  if (voice.state !== "idle" && voice.state !== "ended") return; // 进行中（含播纪要）不可重入
  const room = rooms.find((r) => r.id === roomId);
  if (!room || room.kind !== "dm") return;
  const bot = byId.get(room.members[0]);
  if (!bot?.voice) return; // 按钮置灰时不可达；同口径兜底
  voice.state = "connecting"; voice.roomId = room.id; voice.botId = bot.id;
  voice.seconds = 0; voice.startedAt = 0; voice.resamplePos = 0;
  voice.playQueue = []; voice.playing = false; voice.uplinkOpen = false; voice.box = null; voice.speaker = null;
  voice.interimRow = null;
  voice.saved=null;voice.prefill="";
  voice.reviews=new Map();
  resetVoiceDraft();
  $("voice-playback").hidden=true;
  $("voice-error").hidden = true; $("voice-error").textContent = "";
  $("voice-transcript").replaceChildren();
  $("voice-avatar").textContent = avatar(room.name, false, bot);
  $("voice-timer").textContent = "00:00";
  $("voice-status").textContent = "连接中…";
  $("voice-hangup").textContent = "挂断";
  if (!$("voice-dialog").open) $("voice-dialog").showModal();
  // 麦克风：不支持/被拒都在浮层明示原因，不冒充通话。
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof AudioContext === "undefined") {
    voiceFail("此环境不支持麦克风采集（需要 getUserMedia 与 AudioContext）。");
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}});
  } catch (e) {
    voiceFail(e?.name === "NotAllowedError" || e?.name === "SecurityError"
      ? "麦克风权限被拒绝，无法通话。请在系统设置允许本应用使用麦克风后重试。"
      : "麦克风打开失败：" + (e?.message || e?.name || "未知原因"));
    return;
  }
  if (voice.state !== "connecting") { for (const track of stream.getTracks()) track.stop(); return; } // 等授权期间已被收尾
  voice.stream = stream;
  openVoiceSocket().catch(()=>voiceFail("通话授权失败，请检查连接并重新登录。"));
}

// 权限被拒/不支持：浮层明示原因，不冒充通话。
function voiceFail(message) {
  voiceTeardownGraph();
  voice.state = "ended";
  $("voice-status").textContent = "未接通";
  $("voice-error").hidden = false;
  $("voice-error").textContent = message;
  $("voice-hangup").textContent = "关闭";
}

async function openVoiceSocket() {
  const original=voice.stream;
  const {createVad}=await import('./vad.js');
  const {nonce}=await api('/api/voice/access',{room:voice.roomId,bot:voice.botId});
  if(voice.stream!==original||voice.state!=="connecting")return;
  voice.detector=createVad({stream:true,startVoicedMs:160,minActiveDbfs:-38});
  const proto = location.protocol === "https:" ? "wss://" : "ws://";
  const ws = new WebSocket(proto + location.host + "/api/voice?nonce=" + encodeURIComponent(nonce)
    + "&room=" + encodeURIComponent(voice.roomId) + "&bot=" + encodeURIComponent(voice.botId));
  voice.ws = ws;
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    ws.send(JSON.stringify({event:"start"}));
    startVoiceAudio();
  };
  ws.onmessage = (e) => {
    if (typeof e.data === "string") return onVoiceControl(e.data);
    if (voice.wavStream) return onWavAudio(e.data); // 二进制帧 = 确认语/回执/纪要的 WAV 分段
  };
  ws.onerror = () => { if (voice.state === "connecting") voiceFail("通话通道连接失败（服务器未接通 /api/voice）。"); };
  ws.onclose = () => {
    if (voice.state === "summary") {
      // 服务端发送最后一段 WAV 即关闭连接，本地播放队列仍需排空。
      voice.summaryDone = true;
      summaryMaybeFinish(false);
    }
    else if (voice.state === "live" || voice.state === "connecting") voiceEnded(voice.seconds, "连接已断开");
  };
}

// 采集：麦克风流 → AudioContext → 线性插值重采样到 16k int16 → 按 20ms 切帧上行。
function startVoiceAudio() {
  const ctx = new AudioContext();
  voice.ctx = ctx;
  if (ctx.state === "suspended") ctx.resume().catch((e) => { $("voice-status").textContent = "音频输出未能启动：" + e.message; });
  const src = ctx.createMediaStreamSource(voice.stream);
  const processor = ctx.createScriptProcessor(2048, 1, 1);
  processor.onaudioprocess = (e) => {
    if (!voice.ws || voice.ws.readyState !== 1 || voice.state!=="live") return;
    let pcm = voiceResample(e.inputBuffer.getChannelData(0), ctx.sampleRate);
    if(!voice.uplinkOpen){
      // 播报时只在本地检查人声，确认打断后把句首一起送给 ASR。
      const events=voice.detector.push(pcm);
      if(!events.some(x=>x.type==='speech-start'))return;
      voiceInterruptPlayback();
      pcm=Int16Array.from(events.filter(x=>x.type==='audio').flatMap(x=>Array.from(x.pcm)));
    }else voice.detector.reset();
    const box = voice.box;
    if (box.n + pcm.length > box.samples.length) box.n = 0; // 网络停顿兜底：弃旧防溢出
    box.samples.set(pcm, box.n);
    box.n += pcm.length;
    while (box.n >= VOICE_FRAME_SAMPLES) {
      voice.ws.send(box.samples.slice(0, VOICE_FRAME_SAMPLES)); // 640 字节/包
      box.samples.copyWithin(0, VOICE_FRAME_SAMPLES, box.n);
      box.n -= VOICE_FRAME_SAMPLES;
    }
  };
  src.connect(processor);
  processor.connect(ctx.destination); // 不写 outputBuffer（静音），只为让采集回调按实时驱动
  voice.src = src; voice.processor = processor;
  voice.box = {samples: new Int16Array(VOICE_UP_RATE), n: 0};
  voice.uplinkOpen = true; // 上行开通；下行开始播放时置 false（半双工切换标记）
}

// 线性插值重采样到 16k；跨采集回调的位置余量存 voice.resamplePos（恒在 [0, ratio) 内）。
function voiceResample(input, inRate) {
  const ratio = inRate / VOICE_UP_RATE;
  const pos = Math.max(0,voice.resamplePos);
  const out = new Int16Array(Math.max(0, Math.ceil((input.length - pos) / ratio)));
  for (let i = 0; i < out.length; i++) {
    const p = pos + i * ratio;
    const i0 = Math.floor(p), i1 = Math.min(i0 + 1, input.length - 1), frac = p - i0;
    const v = input[i0] * (1 - frac) + input[i1] * frac;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  voice.resamplePos = pos + out.length * ratio - input.length;
  return out;
}

// 下行语音（确认语/工单回执/通话纪要）：WAV 分段流（头在第一帧，后续帧为纯 PCM 续流）。
// 逐帧 int16 解出后按头里的采样率/声道建 AudioBuffer，进顺序播放队列，收到首帧即开始播报；
// 播放开始/结束切上行开关（半双工）。
function beginWavStream(statusLabel) {
  voice.wavStream = true;
  voice.streamMeta = null;
  voice.streamCarry = null;
  voice.streamStatus = statusLabel || "";
}
function onWavAudio(bytes) {
  const ctx = voice.ctx;
  if (!ctx || ctx.state === "closed" || voice.state === "idle" || !voice.wavStream) return;
  let u8 = new Uint8Array(bytes);
  if (!voice.streamMeta) {
    const meta = voiceWavHeader(u8);
    if (!meta || meta.format !== 1 || meta.bits !== 16 || meta.rate < 3000 || meta.rate > 384000) {
      voice.streamMeta = {dead:true};
      $("voice-status").textContent = "音频格式无法播放（文字已存会话）";
      return;
    }
    voice.streamMeta = meta;
    u8 = u8.subarray(meta.dataStart);
  }
  if(voice.streamMeta.dead)return;
  if (voice.streamCarry) { // 上一帧落下的半个样本字节，接到本帧开头
    const merged = new Uint8Array(voice.streamCarry.length + u8.length);
    merged.set(voice.streamCarry); merged.set(u8, voice.streamCarry.length);
    u8 = merged; voice.streamCarry = null;
  }
  if (u8.length % 2) voice.streamCarry = u8.slice(u8.length - 1);
  const n = u8.length >> 1;
  if (!n) return;
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i++) pcm[i] = (u8[2 * i] | (u8[2 * i + 1] << 8)) << 16 >> 16; // 小端 int16
  const channels = Math.max(1, voice.streamMeta.channels | 0);
  const frames = Math.floor(n / channels);
  const buf = ctx.createBuffer(channels, frames, voice.streamMeta.rate);
  for (let c = 0; c < channels; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < frames; i++) ch[i] = pcm[i * channels + c] / 32768;
  }
  if(voice.saved && voice.state==="live"){
    if(voice.saved.rest.reduce((seconds,part)=>seconds+part.duration,0)+buf.duration<=60)
      voice.saved.rest.push(buf);
    else $("voice-status").textContent="播报暂停较久，后续回复请查看文字。";
    return;
  }
  const wasIdle = !voice.playing && !voice.playQueue.length;
  voice.playQueue.push(buf);
  if (!voice.playing) playNextVoiceBuffer();
  if (wasIdle && voice.playing && voice.streamStatus) $("voice-status").textContent = voice.streamStatus;
}
function playNextVoiceBuffer(offset=0) {
  const ctx = voice.ctx;
  const buf = voice.playQueue.shift();
  if (!buf || !ctx || ctx.state === "closed") {
    voice.playing = false;
    voice.speaker = null;
    paintVoicePlayback();
    if(voice.state==="live")$("voice-status").textContent=voice.draft?"口述中 · 确认前不会建单":"通话中 · 正在倾听";
    if (voice.state === "live") voice.uplinkOpen = true; // 半双工：下行播完，自动恢复上行采集
    summaryMaybeFinish(false); // 纪要场景：队列收尾即落最终状态
    return;
  }
  voice.playing = true;
  voice.uplinkOpen = false; // 半双工：播放期间暂停上行采集，避免喇叭声进麦克风
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.onended = () => playNextVoiceBuffer();
  voice.speaker = src;
  voice.bufferStart=ctx.currentTime-offset;
  src.start(0,offset);
  paintVoicePlayback();
}

function paintVoicePlayback(){
  $("voice-playback").hidden=voice.state!=="live"||(!voice.playing&&!voice.saved);
  $("voice-playback").textContent=voice.saved?"继续播报":"暂停播报";
}
$("voice-playback").onclick=()=>{
  if(!voice.saved)return voiceInterruptPlayback();
  const {buffer,offset,rest}=voice.saved;
  voiceInterruptPlayback();
  voice.saved=null;
  voice.playQueue=[buffer,...rest];
  playNextVoiceBuffer(offset);
  $("voice-status").textContent="从打断处继续播报";
};

function resetVoiceDraft(){
  voice.draft=null;
  voice.edit=null;
  $("voice-goal").value="";
  $("voice-goal").readOnly=false;
  $("voice-discard").disabled=false;
  $("voice-draft").hidden=true;
  $("voice-dictate").hidden=voice.state!=="live";
  $("voice-dictate").disabled=false;
}
function voiceNotice(message){
  $("voice-error").hidden=false;
  $("voice-error").textContent=message;
  $("voice-submit").disabled=false;
}
function sendVoiceAction(event,options={}){
  if(voice.state!=="live"||voice.ws?.readyState!==1)return voiceNotice("连接已断开，请复制未发的文字并核对任务列表。");
  $("voice-error").hidden=true;
  voice.ws.send(JSON.stringify({event,...voice.draft,...options}));
}
function dictate(prefill="",edit=null){
  if(voice.draft||$("voice-dictate").disabled)return voiceNotice("请先核对当前草稿。");
  voiceInterruptPlayback();
  voice.edit=edit;
  voice.prefill=prefill;
  $("voice-dictate").disabled=true;
  sendVoiceAction("dictate");
}
$("voice-dictate").onclick=()=>dictate();
$("voice-goal").oninput=()=>{
  const length=$("voice-goal").value.length;
  $("voice-submit").disabled=!$("voice-goal").value.trim()||length>8000;
  $("voice-hint").textContent=length>8000?"超过 8000 字，精简后才能交办。":"草稿未发送 · "+length+" / 8000";
};
$("voice-discard").onclick=()=>{
  if(!$("voice-goal").value||confirm("放弃未提交的口述任务？"))sendVoiceAction("discard");
};
$("voice-submit").onclick=()=>{
  $("voice-submit").disabled=true;
  sendVoiceAction("submit",{text:$("voice-goal").value,requireArtifact:$("voice-file").checked,confirmed:true});
};
function receiveVoiceDraft(msg){
  if(!voice.draft){
    $("voice-goal").value=voice.prefill;
    voice.prefill="";
    $("voice-file").checked=msg.requireArtifact;
    $("voice-draft").hidden=false;
    $("voice-dictate").hidden=true;
    $("voice-status").textContent="口述中 · 停顿后可接着说，确认前不会建单";
  }
  voice.draft={draftId:msg.draftId,revision:msg.revision};
  if(voice.interimRow){voice.interimRow.remove();voice.interimRow=null;}
  const input=$("voice-goal");
  if(msg.text)input.value+=(input.value?"\n":"")+msg.text;
  input.oninput();
}

// 服务端 JSON 控制帧（协议见 src/crew/voice.mjs）。坏帧属外边界输入，丢弃不中断通话。
function onVoiceControl(text) {
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  const event = msg?.event;
  if (event === "started") { voice.state = "live"; $("voice-dictate").hidden=false; $("voice-status").textContent = "说“交办”直接派活。点“口述任务”可分段说、改字后再发。"; startVoiceTimer(); return; }
  if (event === "draft") return receiveVoiceDraft(msg);
  if (event === "draft_closed") { resetVoiceDraft(); $("voice-status").textContent="已放弃草稿 · 通话中";return; }
  if (event === "notice") return voiceNotice(msg.message);
  if (event === "audio_start") return beginWavStream("播报中…");
  if (event === "progress") {
    const progress=make("p","voice-progress",msg.text);
    progress.dataset.ticket=msg.ticketId;
    progress.setAttribute("role","status");
    $("voice-transcript").append(progress);
    return;
  }
  if (event === "transcript") {
    if (msg.final) return addVoiceLine("user", msg.text); // 终稿（这句话已成为一笔工单）
    voiceInterruptPlayback(); // 说话自动打断播报，不用点任何东西
    if (typeof msg.text === "string" && msg.text) paintVoiceInterim(msg.text);
    return;
  }
  if (event === "ack") {
    if(msg.draftId&&msg.draftId===voice.draft?.draftId){
      voice.edit?.remove();
      resetVoiceDraft();
      $("voice-status").textContent="已交办 · 通话中";
    }
    addVoiceAck(msg.ticketId,msg.kind,msg.resumed,msg.goal);
    return;
  }
  if (event === "approval") {
    if (Crew) void reviewVoiceTask(msg.ticketId);
    else addVoiceLine("assistant",msg.text);
    return;
  }
  if(event==="review_closed"){
    const row=voice.reviews.get(msg.ticketId);
    if(row?.querySelector("button"))row.textContent="审批已处理，请查看任务进度。";
    voice.reviews.delete(msg.ticketId);
    return;
  }
  if (event === "reply") {
    for(const p of $("voice-transcript").querySelectorAll(".voice-progress"))if(p.dataset.ticket===msg.ticketId)p.remove();
    addVoiceLine("assistant", msg.text);
    return;
  }
  if (event === "interrupted") { voiceInterruptPlayback(); return; }
  if (event === "summary") { addVoiceSummary(msg.text); beginWavStream("纪要已生成，正在播报"); return; }
  if (event === "summary_audio_done") { voice.summaryDone = true; summaryMaybeFinish(false); return; }
  if (event === "stopped") { enterSummary(voice.seconds); return; }
  if (event === "error") { voiceEnded(voice.seconds, "通话出错：" + (msg.message || "未知原因")); return; }
}

// 说话自动打断播报：清空播放队列、停当前播放源，并恢复上行采集（已提交工单的 ack 与落账不受影响）。
function voiceInterruptPlayback() {
  if (!voice.playing && !voice.playQueue.length) return;
  const current=voice.speaker;
  if(current&&voice.state==="live"){
    const offset=Math.max(0,voice.ctx.currentTime-voice.bufferStart);
    if(offset<current.buffer.duration)voice.saved={buffer:current.buffer,offset,rest:voice.playQueue};
  }
  voice.playQueue = []; // 打断清队列标记
  const speaker = voice.speaker;
  if (speaker) {
    voice.speaker = null;
    speaker.onended = null;
    try { speaker.stop(); } catch { /* WebAudio 对已停/未启动源再 stop 抛 InvalidStateError，幂等收尾 */ }
  }
  voice.playing = false;
  if (voice.state === "live") voice.uplinkOpen = true; // 半双工暂停解除，恢复采集
  if(voice.saved)$("voice-status").textContent="播报已暂停 · 可以继续说话";
  paintVoicePlayback();
}

function paintVoiceInterim(text) {
  if (!voice.interimRow) {
    voice.interimRow = make("p", "voice-line interim", "");
    $("voice-transcript").append(voice.interimRow);
  }
  voice.interimRow.textContent = "你（识别中）：" + text;
  $("voice-transcript").scrollTop = $("voice-transcript").scrollHeight;
}

function addVoiceLine(role, text) {
  if (typeof text !== "string" || !text) return;
  if (voice.interimRow) { voice.interimRow.remove(); voice.interimRow = null; }
  const who = role === "user" ? "你" : botLabel(voice.botId);
  if(role==="user")voice.lastText=text;
  $("voice-transcript").append(make("p", "voice-line", who + "：" + text));
  $("voice-transcript").scrollTop = $("voice-transcript").scrollHeight;
}

// 壳里没有第二个标签页。在通话内复用同一张审批卡，不导航、不扩大岗位权限。
async function reviewVoiceTask(id) {
  const transcript=$("voice-transcript"), row=make("div","voice-line","正在读取审批…");
  const prior=voice.reviews.get(id);
  if(prior?.isConnected)prior.replaceWith(row);else transcript.append(row);
  voice.reviews.set(id,row);
  try {
    const path="/api/work/"+encodeURIComponent(id);
    const task=await api(path);
    if (!row.isConnected) return;
    const renew=async()=>{
      await api(path+"/approval/renew",{confirmed:true,approvalId:task.reviewId});
      if(voice.state==="live")row.textContent="已重新提审，请核对新审批单。";
      else await reviewVoiceTask(id);
    };
    if(task?.state!=="awaiting_approval" || !task.approval){
      row.textContent="审批状态已变化，请在任务里核对。";
      if(task?.reviewId){
        const button=make("button","quiet","重新提审原操作");
        button.onclick=()=>renew().catch(()=>voiceNotice("提审未确认，请核对原任务。"));
        row.append(button);
      }
      return;
    }
    const {approvalId,argHash}=task.approval;
    const decide=async(allow,reason)=>{
      await chatApproval(task,{approvalId,argHash,allow,reason});
      row.textContent=allow?"已允许这一次操作。":"已拒绝这一次操作。";
    };
    row.replaceChildren(Crew.approvalCard({...task,canManage:false,botName:botLabel(task.botId)},
      {hostname,allow:()=>decide(true),deny:reason=>decide(false,reason),renew}));
  } catch {
    row.textContent="未能读取审批，挂断后可在任务中处理。";
  }
  if (row.isConnected) row.scrollIntoView({block:"start"});
}

// 语音交办提交成功的服务端确认：转写区追加一枚确认 chip。
function addVoiceAck(ticketId,kind,resumed,goal) {
  if (!ticketId) return;
  const chip = make("p", "voice-ack", "已记下 · 工单号 " + ticketId);
  if(resumed)chip.textContent="接续在办任务 · "+goal+" · 工单号 "+ticketId;
  if(kind==="chat"){
    chip.textContent="普通聊天 · 未派工作单";
    const text=voice.lastText;
    const edit=make("button","quiet","更正并交办");
    edit.onclick=()=>dictate(text,edit);
    chip.append(" ",edit);
  }
  if(kind==="work"&&!window.crewbotDeviceToken){
    const open=make("a","work-link","查看任务与审批");
    open.href="/work?task="+encodeURIComponent(ticketId);
    open.target="_blank";open.rel="noopener noreferrer";
    chip.append(" ",open);
  }
  $("voice-transcript").append(chip);
  $("voice-transcript").scrollTop = $("voice-transcript").scrollHeight;
}

function startVoiceTimer() {
  voice.startedAt = Date.now();
  const tick = () => {
    if (voice.state !== "live") return;
    voice.seconds = Math.floor((Date.now() - voice.startedAt) / 1000);
    $("voice-timer").textContent = voiceClock(voice.seconds);
    voice.timer = setTimeout(tick, 1000);
  };
  tick();
}
function stopVoiceTimer() {
  if (voice.timer) { clearTimeout(voice.timer); voice.timer = 0; }
}

// 挂断落账（ended）后进入摘要阶段：麦克风立即关（采集与上行停），WS 保留接纪要流；
// 浮层在 summary_audio_done 且队列播完前不落最终状态、不关。
function enterSummary(seconds) {
  voice.state = "summary";
  for(const edit of $("voice-transcript").querySelectorAll(".voice-ack button"))edit.remove();
  $("voice-dictate").hidden=true;
  $("voice-playback").hidden=true;
  $("voice-draft").hidden=true;
  $("voice-hangup").textContent = "关闭";
  stopVoiceTimer();
  const secs = Number.isFinite(seconds) && seconds > 0 ? seconds : voice.seconds;
  voice.seconds = secs;
  if (voice.interimRow) { voice.interimRow.remove(); voice.interimRow = null; }
  if (voice.processor) { voice.processor.onaudioprocess = null; voice.processor.disconnect(); voice.processor = null; }
  if (voice.src) { voice.src.disconnect(); voice.src = null; }
  for (const track of voice.stream?.getTracks() || []) track.stop();
  voice.stream = null;
  voice.uplinkOpen = false;
  voice.summaryReceived = false; voice.summaryDone = false; voice.streamMeta = null; voice.streamCarry = null; voice.wavStream = null; voice.streamStatus = "";
  $("voice-timer").textContent = voiceClock(secs);
  $("voice-status").textContent = "通话时长 " + voiceClock(secs) + " · 生成纪要中…";
}

// 纪要全文：转写区追加「通话纪要」段落（服务端同时落会话消息，前端不重复插消息）。
function addVoiceSummary(text) {
  if (typeof text !== "string" || !text) return;
  voice.summaryReceived = true;
  $("voice-status").textContent = "纪要已存会话，正在准备播报…";
  $("voice-transcript").append(make("p", "voice-summary-title", "通话纪要"));
  $("voice-transcript").append(make("p", "voice-line", text));
  $("voice-transcript").scrollTop = $("voice-transcript").scrollHeight;
}

// 纪要/回执/确认语共用 onWavAudio（见上）。

// WAV 头解析（RIFF/fmt/data），返回采样率、声道、位深与 PCM 起始偏移；不是 WAV 返回 null。
function voiceWavHeader(u8) {
  const tag = (o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  if (u8.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let off = 12, fmt = null;
  while (off + 8 <= u8.length) {
    const id = tag(off), size = dv.getUint32(off + 4, true);
    if (id === "fmt ") {
      fmt = {format: dv.getUint16(off + 8, true), channels: dv.getUint16(off + 10, true),
        rate: dv.getUint32(off + 12, true), bits: dv.getUint16(off + 22, true)};
    } else if (id === "data" && fmt) {
      return {...fmt, dataStart: off + 8};
    }
    off += 8 + size + (size % 2);
  }
  return fmt ? {...fmt, dataStart: u8.length} : null; // 头帧里还没有 data 块：后续帧全按 PCM 续流
}

// 摘要收尾：summary_audio_done 且播放队列播完才落最终状态；force=true 用于服务端提前断开。
function summaryMaybeFinish(force) {
  if (voice.state !== "summary") return;
  if (!force && (!voice.summaryDone || voice.playing || voice.playQueue.length)) return;
  voice.state = "ended";
  voiceTeardownGraph();
  $("voice-timer").textContent = voiceClock(voice.seconds);
  $("voice-status").textContent = "通话结束 · " + voiceClock(voice.seconds)
    + (voice.summaryReceived ? " · 纪要已存会话" : " · 纪要未送达");
  $("voice-hangup").textContent = "关闭";
  if (!$("voice-transcript").childNodes.length) $("voice-transcript").append(make("p", "empty", "本次通话没有转写内容。"));
}

// 挂断：发 {event:"stop"}；服务端保留连接生成纪要并播报（最长约 60s），随即收 summary_audio_done；
// 客户端立即转入摘要态（麦克风关、浮层保留），70 秒兜底后按现有内容收尾。
function stopVoice() {
  if (voice.state !== "live" && voice.state !== "connecting") return;
  if(voice.draft&&$("voice-goal").value&&!confirm("口述草稿尚未交办。放弃草稿并挂断？"))return;
  const ws = voice.ws;
  if (voice.state==="connecting")return abortVoice();
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify({event:"stop"})); }
    catch (e) { $("voice-status").textContent = "挂断指令未发出：" + e.message; }
  }
  enterSummary(voice.seconds);
  voice.summaryTimer=setTimeout(() => { if (voice.state === "summary") summaryMaybeFinish(true); }, 70000);
}

// 结束：显示时长与转写摘要（转写落账由后端完成，前端只展示）。
function voiceEnded(seconds, note) {
  if (voice.state === "ended" || voice.state === "idle") return;
  voice.state = "ended";
  stopVoiceTimer();
  voiceTeardownGraph();
  const secs = Number.isFinite(seconds) && seconds > 0 ? seconds
    : (voice.startedAt ? Math.max(0, Math.round((Date.now() - voice.startedAt) / 1000)) : 0);
  voice.seconds = secs;
  $("voice-timer").textContent = voiceClock(secs);
  $("voice-status").textContent = "已结束 · 通话时长 " + voiceClock(secs) + (note ? " · " + note : "");
  $("voice-hangup").textContent = "关闭";
  if (!$("voice-transcript").childNodes.length) $("voice-transcript").append(make("p", "empty", "本次通话没有转写内容。"));
}

function voiceTeardownGraph() {
  for(const edit of $("voice-transcript").querySelectorAll(".voice-ack button"))edit.remove();
  $("voice-dictate").hidden=true;
  $("voice-playback").hidden=true;
  voice.saved=null;
  if(voice.draft&&$("voice-goal").value&&!$("voice-draft").hidden){
    $("voice-hint").textContent="连接已结束，请复制未发的文字并核对任务列表。";
    $("voice-submit").disabled=true;
    $("voice-goal").readOnly=true;
    $("voice-discard").disabled=true;
  }
  if(voice.summaryTimer){clearTimeout(voice.summaryTimer);voice.summaryTimer=0;}
  if (voice.ws) {
    voice.ws.onopen = voice.ws.onmessage = voice.ws.onerror = voice.ws.onclose = null;
    voice.ws.close();
    voice.ws = null;
  }
  const speaker = voice.speaker;
  if (speaker) {
    voice.speaker = null;
    speaker.onended = null;
    try { speaker.stop(); } catch { /* 已停源再 stop 抛 InvalidStateError，幂等收尾 */ }
  }
  if (voice.processor) { voice.processor.onaudioprocess = null; voice.processor.disconnect(); voice.processor = null; }
  if (voice.src) { voice.src.disconnect(); voice.src = null; }
  for (const track of voice.stream?.getTracks() || []) track.stop();
  voice.stream = null;
  if (voice.ctx && voice.ctx.state !== "closed") voice.ctx.close();
  voice.ctx = null;
  voice.uplinkOpen = false;
  voice.playing = false;
  voice.playQueue = [];
  voice.interimRow = null;
}

// 静默收尾：切会话/登出/关浮层时用（服务器按 WS 断开自行结算通话；纪要播报被用户主动关闭即中断）。
function abortVoice() {
  voiceTeardownGraph();
  stopVoiceTimer();
  voice.state = "idle"; voice.roomId = null; voice.botId = null; voice.seconds = 0;
  voice.reviews?.clear();voice.lastText="";voice.prefill="";
  $("voice-transcript").replaceChildren();
  resetVoiceDraft();
  voice.summaryReceived = false; voice.summaryDone = false; voice.streamMeta = null; voice.streamCarry = null; voice.wavStream = null;
  if ($("voice-dialog").open) $("voice-dialog").close();
}

$("voice-dialog").addEventListener("cancel", e => {
  e.preventDefault();
  if(voice.state==="live")stopVoice();else abortVoice();
});
$("voice-call").addEventListener("click", () => {
  if (window.confirm("开始语音通话？每句最终转写都会发给当前同事，可能产生费用。")) void startVoice();
});
$("voice-hangup").addEventListener("click", () => {
  if (voice.state === "live" || voice.state === "connecting") return stopVoice();
  abortVoice(); // ended/summary/ending：关浮层并收尾
});

if (token) void refresh(); else loginView();
// D1：全量 2.5s 轮询已删；刷新由 SSE 事件、会话切换与 visibilitychange 驱动。
document.addEventListener("visibilitychange",()=>{
  if (document.hidden) return;
  void refresh();
  if (roomId) markRead();
});
