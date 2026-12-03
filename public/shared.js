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
    standingGrants: "/api/standing-grants",
    outbox: (id) => "/api/outbox/" + encodeURIComponent(id),
  };
  // 契约下载端点：产物与工作区文件按任务取，服务端做越界拒绝并带 Content-Disposition。
  const downloadUrl = (taskId, path) => "/api/work/" + encodeURIComponent(taskId) + "/artifacts/" + String(path).split("/").map(encodeURIComponent).join("/");
  // 与 src/crew/actions.mjs 的 STANDING_ELIGIBLE 对齐：文件写入按工作区常设，run_command 绑定具体命令。
  const STANDING_ELIGIBLE = new Set(["create_file", "edit_file", "run_command"]);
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
        let failure = null;
        try {
          controller = new AbortController();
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
        if (closed) return;
        onStatus?.(failure?.status === 401 ? "unauthorized" : "down");
        await new Promise((resolve) => setTimeout(resolve, Math.min(++attempt * 1000, 8000)));
      }
    };
    void run();
    return { close() { closed = true; controller?.abort(); } };
  }
  const make = (tag, cls, content) => { const node = document.createElement(tag); if (cls) node.className = cls; if (content != null) node.textContent = content; return node; };
  const kv = (label, value, cls) => { const row = make("div", "work-key-value"); row.append(make("dt", "", label), make("dd", cls, value)); return row; };
  // 审批卡：聊天流与工作台共用同一卡面（自 work.js 原 approvalCard 抽出）。
  // 契约：没答复不执行由后端保证（卡上明示）；「始终允许」仅对可常设类别显示，
  // 走 /api/standing-grants；「拒绝」须带原因，POST approval 附 reason。
  function approvalCard(task, handlers = {}) {
    const data = task.approval;
    const call = data?.call, args = call?.args, hash = data?.argHash, approvalId = data?.approvalId;
    const valid = typeof approvalId === "string" && approvalId.length > 0 && isHash(hash) && call?.name === "create_file" && typeof args?.path === "string" && args.path.length > 0 && typeof args?.content === "string";
    const box = make("section", "approval-card");
    const controls = [];
    const run = async (fn) => {
      for (const b of controls) b.disabled = true;
      try { await fn(); } catch { /* 错误由页面处理器呈现；这里只负责恢复按钮 */ } finally { for (const b of controls) b.disabled = false; }
    };
    const button = (label, cls, fn) => { const b = make("button", cls, label); b.type = "button"; b.addEventListener("click", () => void run(fn)); controls.push(b); return b; };
    box.append(
      make("h4", "", "待审批：仅这次写入"),
      make("p", "approval-note", "没答复就不会执行：你决定之前，这次写入不会发生。"),
      make("p", "work-muted", data?.reason || "需要你批准此工具调用。"),
    );
    const fields = make("dl", "work-fields");
    fields.append(
      kv("机器人", task.botName || task.botId || "未知"),
      kv("要做什么", task.goal || "未提供"),
      kv("工具", call?.name || "未识别"),
      kv("对象路径", args?.path || "未提供", "work-code"),
      kv("哪台电脑", handlers.hostname || "本机"),
      kv("审批哈希", typeof hash === "string" ? hash : "未提供", "work-code"),
      kv("调用编号", approvalId || "未提供", "work-code"),
    );
    box.append(fields);
    if (typeof args?.content === "string") {
      const preview = make("pre", "work-preview", args.content);
      preview.tabIndex = 0;
      preview.setAttribute("aria-label", "完整写入内容");
      const raw = make("details", "work-evidence");
      raw.append(make("summary", "", "查看精确输入（含空格和换行）"), make("pre", "work-preview", JSON.stringify({ path: args.path, content: args.content }, null, 2)));
      box.append(make("div", "work-meta", "精确写入正文 · " + new TextEncoder().encode(args.content).length + " 字节"), preview, raw);
    }
    if (!valid) box.append(make("p", "work-warning", "没有足够信息核对具体写入，不能批准。"));
    const actions = make("div", "work-actions");
    if (valid) actions.append(button("允许一次", "primary", () => handlers.allow?.()));
    if (valid && STANDING_ELIGIBLE.has(call.name)) actions.append(button("始终允许", "quiet", () => handlers.standing?.()));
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
  globalThis.CrewUI = { store, token, endpoints, downloadUrl, STANDING_ELIGIBLE, lastSeq, saveSeq, connectEvents, approvalCard };
})();
