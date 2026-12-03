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
  const token = () => { try { return localStorage.getItem("pangdun-token") || ""; } catch { return ""; } };
  const endpoints = {
    events: "/api/events",
    outbox: (id) => "/api/outbox/" + encodeURIComponent(id),
  };
  // 契约下载端点：产物与工作区文件按任务取，服务端做越界拒绝并带 Content-Disposition。
  const downloadUrl = (taskId, path) => "/api/work/" + encodeURIComponent(taskId) + "/artifacts/" + String(path).split("/").map(encodeURIComponent).join("/");
  // 与 src/crew/actions.mjs 的 ACTIONS 注册表对齐（前端只读镜像，服务端仍是最终裁决）：
  // 「始终允许（自动运行）」对所有 effect≠read 的登记动作显示——常设授权已改为岗位级
  // 自动运行总开关（bot.auto_run），旧的按动作常设资格（STANDING_ELIGIBLE）机制已移除。
  const EFFECT = {
    read_file: "read", web_fetch: "read", web_search: "read", browser_open: "read", browser_read: "read",
    create_file: "local_write", edit_file: "local_write", delete_file: "destructive",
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
          const decoder = new TextDecoder();
          let buffer = "";
          for (;;) {
            const { done, value } = await response.body.read();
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
  // 契约：没答复不执行由后端保证（卡上明示）；「始终允许（自动运行）」对所有 effect≠read
  // 的登记动作显示，点击先弹确认文案，确认后由页面处理器打开岗位级自动运行并放行本单；
  // 「拒绝」须带原因，POST approval 附 reason。
  // 终态驻留（Grok 已证口径）：已批准／已拒绝／始终允许／已过期 四态留在消息流，
  // 终态卡不再可交互——decision 由聊天侧传入（{decision:'granted'|'denied', standing?, reason?}），
  // 未批而卡死（task.blockReason 为 approval_expired/approval_missing）渲染「已过期」。
  function approvalCard(task, handlers = {}) {
    const data = task.approval;
    const call = data?.call, args = call?.args, hash = data?.argHash, approvalId = data?.approvalId;
    const spec = ACTION_UI[call?.name];
    const lacking = spec ? spec.required.some((key) => typeof args?.[key] !== "string" || args[key].length === 0) : true;
    const valid = typeof approvalId === "string" && approvalId.length > 0 && isHash(hash) && !!spec && !lacking;
    const decision = data?.decision;
    const badge = decision
      ? decision.decision === "denied"
        ? "已拒绝" + (decision.reason ? "：" + decision.reason : "")
        : (decision.standing ? "始终允许" : "已批准")
      : (["approval_expired", "approval_missing"].includes(task.blockReason) ? "已过期" : null);
    const box = make("section", "approval-card");
    const controls = [];
    const run = async (fn) => {
      for (const b of controls) b.disabled = true;
      try { await fn(); } catch { /* 错误由页面处理器呈现；这里只负责恢复按钮 */ } finally { for (const b of controls) b.disabled = false; }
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
      kv("工具", call?.name || "未识别"),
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
    fields.append(
      kv("哪台电脑", handlers.hostname || "本机"),
      kv("审批哈希", typeof hash === "string" ? hash : "未提供", "work-code"),
      kv("调用编号", approvalId || "未提供", "work-code"),
    );
    box.append(fields);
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
    if (badge) return box; // 终态驻留：只留记录与徽标，不再可交互
    if (!valid) box.append(make("p", "work-warning", "没有足够信息核对这次调用，不能批准。"));
    const actions = make("div", "work-actions");
    if (valid) actions.append(button("允许一次", "primary", () => handlers.allow?.()));
    if (valid && EFFECT[call.name] !== "read") actions.append(button("始终允许（自动运行）", "quiet", () => {
      if (!window.confirm("打开自动运行：该岗位所有动作将自动执行（含外发与删除），结果不明时仍会停下等你查实。可随时在岗位页关闭。")) return;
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
    box.append(actions, denyBox);
    return box;
  }
  globalThis.CrewUI = { store, token, endpoints, downloadUrl, EFFECT, lastSeq, saveSeq, connectEvents, approvalCard };
})();
