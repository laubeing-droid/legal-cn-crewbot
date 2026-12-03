// A3 动作归类注册表（裁决2 落地）：每个模型可调用工具在此显式登记
// effect —— 动作的物理效果类别：
//   read         纯读/纯检索，不改变任何外部状态
//   local_write  只改动本 Bot 工作区内的文件
//   command      在本机执行命令（影响面超出单个文件）
//   outbound     向本机之外发送数据（网络、外部进程）
//   destructive  删除或不可逆改动（移入回收站仍属此类）
// redo —— 结果不明时的重做策略（裁决2）：
//   rerunnable   纯读可重新执行
//   verify_first 本机写入：仅查实未执行（读回/EEXIST/原样比对）或声明幂等才重放
//   never_auto   结果不明一律冻结交人，绝不自动重试
// idempotent —— 显式声明的幂等性（重复执行不产生第二次效果）。
// 裁决2 逐项归类依据：
//   read_file/web_fetch/web_search/browser_open/browser_read：纯读 → rerunnable。
//   create_file/edit_file：本机写入，写后读回可查实 → verify_first。
//   delete_file：移入 .trash/ 仍是删除 → destructive，结果不明交人。
//   run_command：命令副作用不可枚举 → command，never_auto。
//   mcp_call/webhook_post：出网动作，送达与对方处理结果本机不可知 → outbound，never_auto。
//   browser_click/browser_fill/browser_submit：网页交互/提交（登录、下单、发帖）→ command，never_auto。
export const ACTIONS = {
  read_file:      { effect: 'read',         redo: 'rerunnable',  idempotent: true },
  web_fetch:      { effect: 'read',         redo: 'rerunnable',  idempotent: true },
  web_search:     { effect: 'read',         redo: 'rerunnable',  idempotent: true },
  browser_open:   { effect: 'read',         redo: 'rerunnable',  idempotent: true },
  browser_read:   { effect: 'read',         redo: 'rerunnable',  idempotent: true },
  create_file:    { effect: 'local_write',  redo: 'verify_first', idempotent: false },
  edit_file:      { effect: 'local_write',  redo: 'verify_first', idempotent: false },
  delete_file:    { effect: 'destructive',  redo: 'never_auto',   idempotent: false },
  run_command:    { effect: 'command',      redo: 'never_auto',   idempotent: false },
  mcp_call:       { effect: 'outbound',     redo: 'never_auto',   idempotent: false },
  webhook_post:   { effect: 'outbound',     redo: 'never_auto',   idempotent: false },
  browser_click:  { effect: 'command',      redo: 'never_auto',   idempotent: false },
  browser_fill:   { effect: 'command',      redo: 'never_auto',   idempotent: false },
  browser_submit: { effect: 'command',      redo: 'never_auto',   idempotent: false },
};

// Grok 逻辑（学习记录 §1④）：审批卡「始终允许」按动作落常设授权，撤销即时生效。
// 裁决3/硬口径收口：外发（outbound）、删除（destructive）、网页提交（browser_submit 等）永不常设；
// 文件写入按工作区常设；run_command 常设绑定到具体命令原文——换命令即重新批（改对象参数范围须重新批）。
export const STANDING_PER_WORKSPACE = new Set(['create_file', 'edit_file']);
export const STANDING_PER_COMMAND = new Set(['run_command']);
export const STANDING_ELIGIBLE = new Set([...STANDING_PER_WORKSPACE, ...STANDING_PER_COMMAND]);
// 常设授权绑定口径：workspace=该岗位工作区内的同类动作；command=精确命令文本。
export const standingBinding = name =>
 STANDING_PER_WORKSPACE.has(name) ? 'workspace' :
 STANDING_PER_COMMAND.has(name) ? 'command' : null;

export const classify = name => ACTIONS[name] ?? null;
// isWrite 不再按工具名判定：一切非 read 效果都走审批与不确定冻结路径。
export const isWriteAction = name => classify(name)?.effect !== 'read';
