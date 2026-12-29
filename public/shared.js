// CrewUI：聊天页与工作台共享的薄工具层（经典脚本，无构建，无导入）。
// 页面加载顺序：先本文件，再各自的 type=module 页面脚本。
// 契约端点集中登记在 endpoints，服务端联调调整只改这一处。
(() => {
  "use strict";
  const store = {
    get(key) { try { return localStorage.getItem(key); } catch { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch {} },
    remove(key) { try { localStorage.removeItem(key); } catch {} },
  };
  const token = () => { try { return (window.crewbotDeviceToken || localStorage.getItem("pangdun-token")) || ""; } catch { return ""; } };
  const endpoints = {
    events: "/api/events",
    outbox: (id) => "/api/outbox/" + encodeURIComponent(id),
  };
  // 契约下载端点：产物与工作区文件按任务取，服务端做越界拒绝并带 Content-Disposition。
  const downloadUrl = (taskId, path) => "/api/work/" + encodeURIComponent(taskId) + "/artifacts/" + String(path).split("/").map(encodeURIComponent).join("/");
  // 与 src/crew/actions.mjs 的 ACTIONS 注册表对齐（前端只读镜像，服务端仍是最终裁决）：
  // bot.auto_run 仅允许新建工作区文件自动执行，其他写操作须单独审批。
  const TOOL_LABELS={read_file:'读取文件',web_fetch:'抓取网页',web_search:'网页搜索',browser_open:'打开网页',browser_read:'读取网页',create_file:'新建文件',edit_file:'修改文件',delete_file:'删除文件',run_command:'运行命令',mcp_call:'MCP 调用',webhook_post:'Webhook 外发',browser_click:'网页点击',browser_fill:'网页填写',browser_submit:'网页提交',create_routine:'新建暂停的例程',computer_use:'电脑操作（需本机配置）'};
  const EFFECT = {
    read_file: "read", web_fetch: "read", web_search: "read", browser_open: "read", browser_read: "read",
    create_routine: "local_write", computer_use: "command", create_file: "local_write", edit_file: "local_write", delete_file: "destructive",
    run_command: "command", mcp_call: "outbound", webhook_post: "outbound",
    browser_click: "command", browser_fill: "command", browser_submit: "command",
  };
  // 与 src/crew/actions.mjs 的 ACTIONS 注册表对齐（前端只读镜像，服务端仍是最终裁决）：
  // required=必填参数（与 workspace.mjs describeCall 的参数校验同口径，齐了才允许批准）；
  // target=[卡面目标标签, 取值函数]，取不到就显示「（无目标信息）」。
  const ACTION_UI = {
    read_file:      { required: ["path"],              target: ["对象路径", (a) => a.path] },
    web_fetch:      { required: ["url"],               target: ["网址", (a) => a.url] },
    web_search:     { required: ["query"],             target: ["检索词", (a) => a.query] },
    browser_open:   { required: ["url"],               target: ["网址", (a) => a.url] },
    browser_read:   { required: [],                    target: ["目标", () => null] },
    create_routine: { required: ["title", "goal"], target: ["例程", (a) => a.title] },
    computer_use:   { required: ["action"], target: ["电脑操作", (a) => a.action] },
    create_file:    { required: ["path", "content"],   target: ["对象路径", (a) => a.path] },
    edit_file:      { required: ["path", "content"],   target: ["对象路径", (a) => a.path] },
    delete_file:    { required: ["path"],              target: ["对象路径", (a) => a.path] },
    run_command:    { required: ["command"],           target: ["命令", (a) => a.command] },
    mcp_call:       { required: ["server", "tool"],    target: ["服务器 / 工具", (a) => [a.server, a.tool].filter((v) => typeof v === "string" && v).join(" / ") || null] },
    webhook_post:   { required: ["url", "body"],       target: ["目标网址", (a) => a.url] },
    browser_click:  { required: ["selector"],          target: ["页面元素", (a) => a.selector] },
    browser_fill:   { required: ["selector", "value"], target: ["页面元素", (a) => a.selector] },
    browser_submit: { required: ["selector"],          target: ["页面元素", (a) => a.selector] },
  };
  const isHash = (value) => typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
  const lastSeq = () => { const value = Number(store.get("pangdun-lastseq")); return Number.isFinite(value) && value > 0 ? value : 0; };
  const saveSeq = (value) => store.set("pangdun-lastseq", String(value));
  // SSE 消费端（EventSource 同款接口语义）：契约的 /api/events 与其他 /api 面一样
  // 只认 Authorization 头，EventSource 无法自定义请求头，因此用 fetch 流式读取
  // 同一帧格式（id:<seq>\nevent:<topic>\ndata:<json>）；seq 落 localStorage，
  // 断线按 ?since= 重连补缺。
  function connectEvents({ onEvent, onStatus } = {}) {
    if (typeof fetch !== "function" || typeof TextDecoder !== "function") { onStatus?.("unsupported"); return null; }
    let closed = false, controller = null;
    const frame = (raw) => {
      let seq = null, topic = "", data = "";
      for (const line of raw.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("id:")) seq = Number(line.slice(3).trim());
        else if (line.startsWith("event:")) topic = line.slice(6).trim();
        else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).trimStart();
      }
      if (!topic || !data) return null;
      try { return { seq, topic, payload: JSON.parse(data) }; } catch { return null; }
    };
    const run = async () => {
      let attempt = 0;
      while (!closed) {
        let failure = null, watchdog = null;
        // Grok 口径看门狗：最近一次收到任何帧（含心跳）后 45 秒无帧即主动 abort 当前连接，
        // 走下方既有重连流程（abort 令 read() 抛错 → failure → onStatus("down")）。
        const armWatchdog = () => {
          if (watchdog) clearTimeout(watchdog);
          watchdog = setTimeout(() => controller?.abort(), 45000);
        };
        try {
          controller = new AbortController();
          armWatchdog();
          const response = await fetch(endpoints.events + "?since=" + lastSeq(), { headers: { Authorization: "Bearer " + token() }, signal: controller.signal, cache: "no-store" });
          if (!response.ok || !response.body) throw Object.assign(new Error("推送通道未接通（" + response.status + "）"), { status: response.status });
          attempt = 0;
          onStatus?.("live");
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { done, value } = await reader.read();
            if (closed) { controller.abort(); return; }
            if (done) break;
            armWatchdog(); // 任何帧（含心跳）都算活着
            buffer += decoder.decode(value, { stream: true });
            let boundary;
            while ((boundary = buffer.indexOf("\n\n")) >= 0) {
              const event = frame(buffer.slice(0, boundary));
              buffer = buffer.slice(boundary + 2);
              if (!event) continue;
              if (Number.isFinite(event.seq) && event.seq > lastSeq()) saveSeq(event.seq);
              onEvent?.(event);
            }
          }
        } catch (e) { /* 断线：经 onStatus("down") 让页面做一次性全量恢复，随后按 since 补缺重连；401 单独上报 */ failure = e; }
        finally { if (watchdog) { clearTimeout(watchdog); watchdog = null; } }
        if (closed) return;
        onStatus?.(failure?.status === 401 ? "unauthorized" : "down");
        // 退避照 Grok 1–60 秒：起始仍 1 秒，上限自 8 秒放宽到 60 秒。
        await new Promise((resolve) => setTimeout(resolve, Math.min(++attempt * 1000, 60000)));
      }
    };
    void run();
    return { close() { closed = true; controller?.abort(); } };
  }
  const make = (tag, cls, content) => { const node = document.createElement(tag); if (cls) node.className = cls; if (content != null) node.textContent = content; return node; };
  const kv = (label, value, cls) => { const row = make("div", "work-key-value"); row.append(make("dt", "", label), make("dd", cls, value)); return row; };
  // 审批卡：聊天流与工作台共用同一卡面（自 work.js 原 approvalCard 抽出）。
  // 「始终允许（自动运行）」只对新建工作区文件显示，确认后由页面处理器打开该岗位文件新建免审并放行本单。
  // 「拒绝」须带原因，POST approval 附 reason。
  // 终态驻留（Grok 已证口径）：已批准／已拒绝／始终允许／已过期 四态留在消息流，
  // 终态卡不再可交互——decision 由聊天侧传入（{decision:'granted'|'denied', standing?, reason?}），
  // 未批而卡死（task.blockReason 为 approval_expired/approval_missing）渲染「已过期」。
  function approvalCard(task, handlers = {}) {
    const data = task.approval;
    const call = data?.call, args = call?.args, hash = data?.argHash, approvalId = data?.approvalId;
    const spec = ACTION_UI[call?.name];
    const lacking = spec ? spec.required.some((key) => typeof args?.[key] !== "string" || args[key].length === 0) : true;
    const malformed = (call?.name==="create_routine" && (!Number.isInteger(args?.intervalMinutes) || args.intervalMinutes<15 || args.intervalMinutes>10080)) ||
      (call?.name==="computer_use" && (!["read","save","reset","reference","program","type"].includes(args?.action) ||
      (["program","type"].includes(args.action) && (typeof args.value!=="string" || !args.value))));
    const valid = typeof approvalId === "string" && approvalId.length > 0 && isHash(hash) && !!spec && !lacking && !malformed;
    const decision = data?.decision;
    const badge = ["granted","denied"].includes(decision?.decision)
      ? decision.decision === "denied"
        ? "已拒绝" + (decision.reason ? "：" + decision.reason : "")
        : (decision.standing ? "始终允许" : "已批准")
      : (["approval_expired", "approval_missing"].includes(task.blockReason) ? "已过期" : null);
    const box = make("section", "approval-card");
    const failure = make("p", "error");
    failure.setAttribute("role", "alert");
    const controls = [];
    const run = async (fn) => {
      for (const b of controls) b.disabled = true;
      try { failure.textContent = ""; await fn(); } catch (error) { failure.textContent = "未收到审批结果，请先刷新核对。" + error.message; } finally { for (const b of controls) b.disabled = false; }
    };
    const button = (label, cls, fn) => { const b = make("button", cls, label); b.type = "button"; b.addEventListener("click", () => void run(fn)); controls.push(b); return b; };
    if (badge) box.append(make("p", "work-badge approval-final", badge));
    else box.append(
      make("h4", "", "待审批：仅这次调用"),
      make("p", "approval-note", "没答复就不会执行：你决定之前，这次调用不会发生。"),
      make("p", "work-muted", data?.reason || "需要你批准此工具调用。"),
    );
    const fields = make("dl", "work-fields");
    fields.append(
      kv("机器人", task.botName || task.botId || "未知"),
      kv("要做什么", task.goal || "未提供"),
      kv("工具", TOOL_LABELS[call?.name] || call?.name || "未识别"),
    );
    // 卡面目标按动作类型取（Grok 已证口径）；取不到就明示「（无目标信息）」，不装样子。
    const [targetLabel, targetPick] = spec?.target ?? ["目标", () => null];
    const target = args && typeof args === "object" ? targetPick(args) : null;
    const targetText = typeof target === "string" && target ? target : "（无目标信息）";
    if (call?.name === "run_command") {
      // 命令原文用 pre 展示（保留换行与缩进）。
      const row = make("div", "work-key-value");
      const dd = make("dd");
      dd.append(make("pre", "work-preview", targetText));
      row.append(make("dt", "", "命令"), dd);
      fields.append(row);
    } else {
      fields.append(kv(targetLabel, targetText, "work-code"));
    }
    const evidence = make("details", "work-evidence");
    const identifiers = make("dl","work-fields");
    identifiers.append(
      kv("哪台电脑", handlers.hostname || "本机"),
      kv("审批哈希", typeof hash === "string" ? hash : "未提供", "work-code"),
      kv("调用编号", approvalId || "未提供", "work-code"),
    );
    evidence.append(make("summary","","核对设备和审批编号"), identifiers);
    box.append(fields, evidence);
    if (call?.name==="computer_use" && typeof args?.value==="string") {
      const program=make("pre","work-preview",args.value);
      program.tabIndex=0;
      box.append(make("strong","","请核对电脑上将执行的内容"),program);
    }
    if (call?.name==="create_routine" && valid) {
      fields.append(kv("任务目标",args.goal),kv("启用后间隔",args.intervalMinutes+" 分钟"));
    }
    if (typeof args?.content === "string") {
      const preview = make("pre", "work-preview", args.content);
      preview.tabIndex = 0;
      preview.setAttribute("aria-label", "完整写入内容");
      box.append(make("div", "work-meta", "精确写入正文 · " + new TextEncoder().encode(args.content).length + " 字节"), preview);
    }
    // 查看精确输入对所有登记动作可用；标题按动作写（run_command=查看命令，其他=查看完整输入）。
    if (args && typeof args === "object") {
      const raw = make("details", "work-evidence");
      raw.append(make("summary", "", call?.name === "run_command" ? "查看命令" : "查看完整输入"), make("pre", "work-preview", JSON.stringify(args, null, 2)));
      box.append(raw);
    }
    if(task.reviewId && handlers.renew){
      box.append(make("p","work-warning","这次审批已过期，操作尚未执行。重新提审后仍需批准。"),
        button("重新提审原操作","primary",()=>handlers.renew()),failure);
      return box;
    }
    if (badge) return box; // 终态驻留：只留记录与徽标，不再可交互
    if (!valid) box.append(make("p", "work-warning", "没有足够信息核对这次调用，不能批准。"));
    const actions = make("div", "work-actions");
    if (valid) actions.append(button("允许一次", "primary", () => {
      if (EFFECT[call.name]!=="read" && call.name!=="create_file" && !window.confirm("确认允许此次操作？请核对目标和内容，执行后可能无法撤销。"))return;
      return handlers.allow?.();
    }));
    if (task.canManage!==false && valid && call.name === "create_file") actions.append(button("始终允许（自动运行）", "quiet", () => {
      if (!window.confirm("打开自动运行："+(task.botName||task.botId)+" 将可自动新建工作区文件。修改、删除和外发等操作仍需逐次审批。可随时在岗位页关闭。")) return;
      return handlers.standing?.();
    }));
    const denyBox = make("div", "approval-deny");
    denyBox.hidden = true;
    actions.append(button("拒绝", "quiet", () => { denyBox.hidden = false; reason.focus(); }));
    const reason = make("textarea", "approval-reason");
    reason.placeholder = "一句话原因，落账备查";
    reason.maxLength = 600;
    reason.rows = 2;
    reason.setAttribute("aria-label", "拒绝原因");
    const denyHint = make("p", "approval-hint");
    denyBox.append(make("p", "work-muted", "拒绝后任务按失败收场，写明原因便于回查。"), reason, denyHint);
    const denyRow = make("div", "work-actions");
    denyRow.append(
      button("确认拒绝", "primary", async () => {
        const text = reason.value.trim();
        if (!text) { denyHint.textContent = "请写一句拒绝原因，落账备查。"; return; }
        denyHint.textContent = "";
        await handlers.deny?.(text);
        denyBox.hidden = true;
        reason.value = "";
      }),
      button("取消", "quiet", () => { denyBox.hidden = true; denyHint.textContent = ""; reason.value = ""; }),
    );
    denyBox.append(denyRow);
    box.append(actions, denyBox, failure);
    return box;
  }
  // 文件交付只认服务器的读回清单，不采信模型自述。
  const deliveryKind = task => {
    if(task.blockReason==="artifact_changed")return "changed";
    if(task.blockReason==="artifact_missing")return "missing";
    if (!["complete","completed","delivered"].includes(task.state)) return "";
    const verified=task.verification?.state;
    if (["tool_errors","mutation_uncertain","not_completed"].includes(verified)) return "unverified";
    if (Array.isArray(task.verification?.verifiedArtifacts) && task.verification.verifiedArtifacts.length) return "files";
    if (task.requireArtifact) return "missing";
    if (verified==="response_only") return "text";
    return "receipt";
  };
  const deliveryLabel = task => ({
    files:"已交付 · 文件已核验",
    text:"仅文字回复",
    receipt:"已完成 · 无核验文件",
    missing:"受阻 · 未交付文件",
    changed:"受阻 · 文件已变化",
    unverified:"验收未通过",
  })[deliveryKind(task)] || "";
  const workGroup = task => {
    const {state}=task;
    if (state === "awaiting_approval") return "review";
    if (["queued","running","stopping"].includes(state)) return "active";
    if (["files","text","receipt"].includes(deliveryKind(task))) return "done";
    return "other";
  };
  globalThis.CrewUI = { toolLabels:TOOL_LABELS, workGroup, deliveryKind, deliveryLabel, store, token, endpoints, downloadUrl, EFFECT, lastSeq, saveSeq, connectEvents, approvalCard };
})();

// 站内导航共用原生控件。命令面板只跳转或聚焦，不能直接提交有副作用的请求。
if (typeof globalThis.document?.addEventListener === "function") document.addEventListener("DOMContentLoaded", () => {
  const node = (tag, label, cls) => Object.assign(document.createElement(tag), {textContent:label, className:cls || ""});
  const id = key => document.getElementById(key);
  const routes = [
    ["/","会话","M4 5h16v12H9l-5 4V5Zm4 4h8m-8 4h4"],
    ["/work","任务","M5 3h14v18H5zM9 8h6m-6 6 2 2 4-5"],
    ["/bots","同事","M8 6V3h8v3M3 7h18v13H3zM8 12v2m8-2v2"],
    ["/routines","例程","M4 12a8 8 0 1 1 2 5M1 9l3 4 4-4m4-2v5l3 2"],
    ["/overview","总管","M3 5h18v14H3zM8 9v6m4-4v4m4-7v7"],
    [null,"搜索","M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6"],
  ];
  const rail = node("nav", "", "rail");
  rail.setAttribute("aria-label", "主导航");
  const logo = node("a", "", "mark");
  logo.href = "/";
  logo.setAttribute("aria-label","CrewBot 首页");
  rail.append(logo);
  for(const [href,label,d] of routes) {
    const control = node(href ? "a" : "button",label);
    if (href) {
      control.href = href;
      if (location.pathname === href) control.setAttribute("aria-current","page");
    } else {
      control.setAttribute("aria-keyshortcuts","Control+k Meta+k");
      control.title = "搜索同事或功能（Ctrl / ⌘ + K）";
      control.addEventListener("click", openSearch);
    }
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox","0 0 24 24");
    svg.setAttribute("aria-hidden","true");
    const path = document.createElementNS(svg.namespaceURI,"path");
    path.setAttribute("d",d);
    svg.append(path);
    control.prepend(svg);
    rail.append(control);
  }
  document.body.prepend(rail);
  const dialog = node("dialog", "", "commands");
  dialog.setAttribute("aria-labelledby","command-title");
  const title = node("h2","搜索同事或功能");
  title.id = "command-title";
  const search = node("input","");
  search.type = "search";
  search.placeholder = "输入同事、群聊或功能名称";
  search.setAttribute("aria-label","关键词");
  const results = node("div","","results");
  const status = node("small","");
  status.setAttribute("role","status");
  const close = node("button","关闭","quiet");
  close.addEventListener("click",()=>dialog.close());
  const header = node("div","","work-section-head");
  header.append(title,close);
  dialog.append(header,search,status,results);
  document.body.append(dialog);
  const links = [
    ["/","我的会话"], ["/work","交办任务"], ["/work?show=active","进行中的任务"], ["/work?show=review","待审批"], ["/work?show=done","已交付成果"],
    ["/work?show=other","需处理 · 失败或受阻"], ["/work?show=files","已核验文件"], ["/work?show=text","仅文字回复"],
    ["/bots","管理同事与工具"], ["/bots?new=1","添加机器人"], ["/bots?tab=memory","记忆与更正"], ["/bots?tab=skills","技能预设"],
    ["/routines","自动化例程"], ["/overview","总管 · 团队状态与用量"], ["/network","跨机协作与设备配对"], ["/work?tickets=1","分析工单与归档"],
  ];
  function filter() {
    const query = search.value.trim().toLowerCase();
    const matching = links.filter(([,text])=>text.toLowerCase().includes(query));
    results.replaceChildren(...matching.map(([href,text])=>Object.assign(node("a",text),{href})));
    for(const trigger of document.querySelectorAll(".room-link, #new-group, #voice-call, #team-work")) {
      if (trigger.disabled || trigger.hidden) continue;
      const label = trigger.querySelector("strong")?.textContent || trigger.textContent;
      if (!label.toLowerCase().includes(query)) continue;
      const option = node("button",label);
      option.addEventListener("click",()=>{dialog.close();trigger.click();});
      results.append(option);
    }
    status.textContent = results.childElementCount ? results.childElementCount+" 项 · ↑↓ 选择，Enter 打开，Esc 关闭" : "没有匹配项，试试“审批”或“同事”。";
  }
  function openSearch() {
    if (document.querySelector("dialog[open]")) return;
    search.value = ""; filter(); dialog.showModal(); search.focus();
  }
  search.addEventListener("input",filter);
  dialog.addEventListener("keydown",event=>{
    if (event.isComposing) return;
    const rows = Array.from(results.children);
    if (!rows.length || event.target===close) return;
    if (event.key==="Enter" && event.target===search) {event.preventDefault();rows[0].click();}
    if (event.key==="ArrowDown" || event.key==="ArrowUp") {
      event.preventDefault();
      const next = rows.indexOf(event.target) + (event.key==="ArrowDown"?1:-1);
      (rows[next] || search).focus();
    }
  });
  document.addEventListener("keydown",event=>{
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase()==="k") {
      event.preventDefault(); if(dialog.open)dialog.close();else openSearch();
    }
  });
  id("find")?.addEventListener("click",openSearch);
  // 原生链接不携带控制口令。仅对同源的下载端点加请求头，正文作为本地文件保存。
  document.addEventListener("click",async event=>{
    const link=event.target.closest("a[href]");
    if(!link || link.origin!==location.origin || !/^\/api\/(attachments\/|network\/(?:receipts|files)\/|work\/[^/]+\/artifacts\/)/.test(link.pathname))return;
    event.preventDefault();
    if(!link.hasAttribute('download') && window.CrewPreview?.postMessage){window.CrewPreview.postMessage(link.href);return;}
    if(window.CrewDownloads?.postMessage){window.CrewDownloads.postMessage(link.href);return;}
    if(link.getAttribute("aria-busy")==="true")return;
    const note=node("span"," 正在读取文件…","work-muted");note.setAttribute("role","status");
    link.after(note);link.setAttribute("aria-busy","true");
    try{
      const res=await fetch(link.href,{headers:{Authorization:"Bearer "+CrewUI.token()},redirect:"error"});
      if(!res.ok)throw Error("读取失败（"+res.status+"）");
      const linkOut=node("a","");
      const data=await res.blob();
      const preview=!link.hasAttribute("download");
      // 只把预览当纯文本显示，避免以本应用权限运行上传内容。
      const url=URL.createObjectURL(preview?new Blob([data],{type:"text/plain;charset=utf-8"}):data);
      linkOut.href=url;
      if(preview){linkOut.target="_blank";linkOut.rel="noopener noreferrer";}
      else linkOut.download=link.download || "crewbot-file";
      linkOut.click();setTimeout(()=>URL.revokeObjectURL(url),60000);
      note.textContent=preview?" 已请求打开文本预览":" 已请求保存文件";
      setTimeout(()=>note.remove(),4000);
    }catch(e){note.textContent="文件未打开，请重试。"+e.message;note.className="error";}
    finally{link.removeAttribute("aria-busy");}
  });
});
