import { constants as F } from 'node:fs';
import { mkdir, lstat, realpath, open, link, unlink, rename } from 'node:fs/promises';
import { join, dirname, resolve, sep } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { classify } from './actions.mjs';

export const sha256 = v => createHash('sha256').update(v).digest('hex');
const MAX = 65536;
const textArg = { type: 'string' };
export const toolDefinitions = [
  {name:'computer_use',description:'操作本机应用。DSH 先 reference 读取接口，再 program 传 code 到 value，reset 清会话。隔离 Linux 窗口支持 read/type/save，type 仅英文数字空格。每次须审批。',parameters:{type:'object',properties:{action:{type:'string',enum:['reference','program','reset','read','type','save']},value:textArg},required:['action'],additionalProperties:false}},
  { name:'create_routine', description:'为本岗位新建暂停的例程。本人另行开启才会定期执行和产生费用。', parameters:{
    type:'object',properties:{title:textArg,goal:textArg,intervalMinutes:{type:'integer',minimum:15,maximum:10080}},
    required:['title','goal','intervalMinutes'],additionalProperties:false} },
  { name: 'read_file', description: '读取当前 Bot 工作区已有的 UTF-8 文件', parameters: { type: 'object', properties: { path: textArg }, required: ['path'], additionalProperties: false } },
  { name: 'create_file', description: '在当前 Bot 工作区新建 UTF-8 文件。必须经本人审批，永不覆盖。', parameters: { type: 'object', properties: { path: textArg, content: textArg }, required: ['path', 'content'], additionalProperties: false } },
  { name: 'edit_file', description: '整文替换当前 Bot 工作区内已有的 UTF-8 文件。必须经本人审批，写后读回。', parameters: { type: 'object', properties: { path: textArg, content: textArg }, required: ['path', 'content'], additionalProperties: false } },
  { name: 'delete_file', description: '把当前 Bot 工作区内的文件移入 .trash/ 回收站（不真删）。必须经本人审批。', parameters: { type: 'object', properties: { path: textArg }, required: ['path'], additionalProperties: false } },
  { name: 'web_fetch', description: '以 GET 只读抓取一个网页文本（禁重定向，64 KiB 上限）。', parameters: { type: 'object', properties: { url: textArg }, required: ['url'], additionalProperties: false } },
  { name: 'web_search', description: '用管理员配置的搜索端点检索关键词。', parameters: { type: 'object', properties: { query: textArg }, required: ['query'], additionalProperties: false } },
  { name: 'run_command', description: '执行 Bot 配置白名单内的命令模板。必须经本人审批，绝不自动重试。', parameters: { type: 'object', properties: { command: textArg }, required: ['command'], additionalProperties: false } },
  { name: 'mcp_call', description: '调用已接入的 MCP 服务器工具（默认按外发处理，须审批）。', parameters: { type: 'object', properties: { server: textArg, tool: textArg, args: { type: 'string' } }, required: ['server', 'tool'], additionalProperties: false } },
  { name: 'webhook_post', description: '向 Bot 白名单内的 webhook 地址发送 JSON。必须经本人审批，无常设授权。', parameters: { type: 'object', properties: { url: textArg, body: textArg }, required: ['url', 'body'], additionalProperties: false } },
  { name: 'browser_open', description: '打开浏览器并导航到网址，返回页面标题（只读，可重放）。', parameters: { type: 'object', properties: { url: textArg }, required: ['url'], additionalProperties: false } },
  { name: 'browser_read', description: '读取当前浏览器页面的渲染文本（只读，可重放）。', parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'browser_click', description: '点击页面元素。必须经本人审批，绝不自动重试。', parameters: { type: 'object', properties: { selector: textArg }, required: ['selector'], additionalProperties: false } },
  { name: 'browser_fill', description: '填写页面输入框。必须经本人审批，绝不自动重试。', parameters: { type: 'object', properties: { selector: textArg, value: textArg }, required: ['selector', 'value'], additionalProperties: false } },
  { name: 'browser_submit', description: '提交页面表单（登录、发送等）。必须经本人审批，结果不明即冻结。', parameters: { type: 'object', properties: { selector: textArg }, required: ['selector'], additionalProperties: false } },
];
function relativePath(v) {
  if (typeof v !== 'string' || v.length > 240 || v.includes('\\')) throw Error('路径必须是工作区内的相对路径');
  const parts = v.split('/');
  if (parts.length > 6 || parts.some(p => !p || p.length > 64 || !/^[-\p{L}\p{N}_][-\p{L}\p{N}_. ]*$/u.test(p) || /[ .]$/.test(p) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) throw Error('路径包含不允许的段');
  return parts;
}
const cleanUrl = v => {
  if (typeof v !== 'string' || v.length > 2048) throw Error('网址无效');
  let u;
  try { u = new URL(v); } catch { throw Error('网址无效'); }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.hash) throw Error('网址须为不带凭据与片段的 http(s) 绝对地址');
  return u;
};
// A3：describeCall 与注册表同源分派——效果类别、审批决策和重放策略
// 全部来自 actions.mjs 的登记，不再按工具名硬编码。
export function describeCall(call) {
  if (!call || typeof call.id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,200}$/.test(call.id)) throw Error('缺少合法调用编号');
  const policy = classify(call.name);
  if (!policy) throw Error('此工具未开放');
  const args = call.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('工具参数无效');
  const keys = Object.keys(args).sort();
  const expect = (...names) => { if (keys.join(',') !== names.sort().join(',')) throw Error('工具参数与该工具不匹配'); };
  if (['read_file', 'create_file', 'edit_file', 'delete_file'].includes(call.name)) {
    relativePath(args.path);
    if (call.name === 'read_file' || call.name === 'delete_file') expect('path');
    else expect('content', 'path');
    if (args.content !== undefined && (typeof args.content !== 'string' || Buffer.byteLength(args.content) > MAX)) throw Error('写入内容或参数无效');
  } else if (call.name === 'web_fetch' || call.name === 'browser_open') {
    expect('url'); cleanUrl(args.url);
  } else if (call.name === 'create_routine') {
    expect('title','goal','intervalMinutes');
    if(typeof args.title!=='string'||!args.title.trim()||args.title.length>120||
       typeof args.goal!=='string'||!args.goal.trim()||args.goal.length>4000||
       !Number.isInteger(args.intervalMinutes)||args.intervalMinutes<15||args.intervalMinutes>10080)
      throw Error('例程需要标题、任务与 15–10080 分钟间隔');
  } else if (call.name === 'web_search') {
    expect('query');
    if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 400) throw Error('检索词无效');
  } else if (call.name === 'computer_use') {
    if(!['reference','program','reset','read','type','save'].includes(args.action))throw Error('电脑动作无效');
    if(['program','type'].includes(args.action)){expect('action','value');if(typeof args.value!=='string'||!args.value||args.value.length>12000)throw Error('电脑操作参数无效');}
    else expect('action');
  } else if (call.name === 'run_command') {
    expect('command');
    if (typeof args.command !== 'string' || !args.command.trim() || args.command.length > 200) throw Error('命令无效');
  } else if (call.name === 'mcp_call') {
    expect(keys.includes('args') ? 'args,server,tool' : 'server,tool');
    if (typeof args.server !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(args.server) ||
        typeof args.tool !== 'string' || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(args.tool) ||
        (args.args !== undefined && (typeof args.args !== 'string' || args.args.length > 32000))) throw Error('MCP 调用参数无效');
  } else if (call.name === 'webhook_post') {
    expect('body', 'url'); cleanUrl(args.url);
    if (typeof args.body !== 'string' || Buffer.byteLength(args.body) > MAX) throw Error('外发内容无效');
  } else if (call.name === 'browser_read') {
    expect();
  } else {
    if (call.name === 'browser_fill') expect('selector', 'value');
    else expect('selector');
    if (typeof args.selector !== 'string' || !args.selector.trim() || args.selector.length > 300 ||
        (args.value !== undefined && (typeof args.value !== 'string' || args.value.length > 8000))) throw Error('页面操作参数无效');
  }
  const decision = policy.effect === 'read' ? 'allow' : 'require_approval';
  const reason = call.name==='create_routine' ? '只新建暂停的例程。另行确认开启后才会定期消耗额度。' : decision === 'allow'
    ? '仅读取，不改变工作区或外部状态。'
    : { local_write: '写入会改变工作区，须由当前用户确认实际路径和内容。',
        command: '命令与页面操作影响面大，须由当前用户逐次确认。',
        outbound: '这是向本机之外发送数据的动作，须由当前用户逐次确认。',
        destructive: '删除（含移入回收站）不可自动重试，须由当前用户逐次确认。' }[policy.effect];
  return { decision, reason, effect: policy.effect, redo: policy.redo, argHash: sha256(JSON.stringify({ name: call.name, ...args })) };
}
async function ensureDirectory(name) {
  try { await mkdir(name, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const s = await lstat(name);
  if (!s.isDirectory() || s.isSymbolicLink()) throw Error('工作区经过了非普通目录');
}
async function rooted(root, botId, file) {
  if (typeof botId !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(botId)) throw Error('Bot 无效');
  root = await realpath(root);
  const home = join(root, botId);
  await ensureDirectory(home);
  if (resolve(await realpath(home)) !== resolve(home)) throw Error('工作区不可重定向');
  const parts = relativePath(file);
  let parent = home;
  for (const seg of parts.slice(0, -1)) {
    parent = join(parent, seg);
    const s = await lstat(parent);
    if (!s.isDirectory() || s.isSymbolicLink() || resolve(await realpath(parent)) !== resolve(parent)) throw Error('路径不在普通工作区目录内');
  }
  const full = join(parent, parts.at(-1));
  if (!full.startsWith(home + sep)) throw Error('范围外路径');
  return full;
}
async function readBounded(f) {
  const before = await lstat(f);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > MAX) throw Error('只允许读取 64 KiB 内、非链接的普通文件');
  const fd = await open(f, F.O_RDONLY | (F.O_NOFOLLOW ?? 0) | (F.O_NONBLOCK ?? 0));
  try {
    const opened = await fd.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1) throw Error('文件已变化，未读取');
    const b = Buffer.alloc(MAX + 1);
    let total = 0;
    while (total <= MAX) {
      const { bytesRead } = await fd.read(b, total, b.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > MAX) throw Error('文件过大，未读取');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, total));
  } finally { await fd.close(); }
}
async function writeThrough(f, content) {
  // Same-directory temp + verify, then atomic rename into place. The caller
  // read-back decides whether the bytes actually landed.
  const temp = join(dirname(f), '.crewbot-' + randomUUID());
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    await rename(temp, f);
  } finally {
    await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
  }
}
export async function useTool({ root, botId, call, approvedHash }) {
  const p = describeCall(call);
  if (p.decision === 'require_approval' && approvedHash !== p.argHash) throw Error('尚未批准这份输入');
  const f = await rooted(root, botId, call.args.path);
  if (call.name === 'read_file') {
    const content = await readBounded(f);
    return { path: call.args.path, content, bytes: Buffer.byteLength(content), sha256: sha256(content) };
  }
  if (call.name === 'delete_file') {
    // 移入回收站仍是删除：整目录 .trash/ 每次 delete_file 都要审批，永不真删。
    const before = await readBounded(f);
    const trash = join(dirname(f), '.trash');
    await mkdir(trash, { mode: 0o700 });
    const kept = join(trash, randomUUID() + '-' + call.args.path.replace(/\//g, '~'));
    await rename(f, kept);
    const keptBytes = await readBounded(kept);
    if (keptBytes !== before) throw Error('回收站内容与原文件不一致');
    await lstat(f).then(() => { throw Error('原文件仍存在'); }, e => { if (e.code !== 'ENOENT') throw e; });
    return { path: call.args.path, deleted: true, trash: true, bytes: Buffer.byteLength(before), sha256: sha256(before) };
  }
  const { content } = call.args;
  if (call.name === 'edit_file') {
    const before = await readBounded(f);   // 整文替换只针对已存在的普通文件
    await writeThrough(f, content);
    const read = await readBounded(f);
    if (read !== content) throw Error('写入内容未通过读回');
    return { path: call.args.path, edited: true, bytes: Buffer.byteLength(content), sha256: sha256(content), previous: { bytes: Buffer.byteLength(before), sha256: sha256(before) }, verified: true };
  }
  const temp = join(dirname(f), '.crewbot-' + randomUUID());
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    try { await link(temp, f); }
    catch (e) { if (e.code === 'EEXIST') throw Error('目标已经存在，未覆盖；请查实上一次执行结果'); throw e; }
    return { path: call.args.path, created: true, bytes: Buffer.byteLength(content), sha256: sha256(content) };
  } finally {
    await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
  }
}

// The owner accepted a hash-checked attachment. Never overwrite a working copy.
export async function importAttachment(root,botId,name,data){
  const target=await rooted(root,botId,name);
  const temp=join(dirname(target),'.crewbot-'+randomUUID());
  const fd=await open(temp,'wx',0o600);
  try{
    try{await fd.writeFile(data);await fd.sync();}finally{await fd.close();}
    try{await link(temp,target);}catch(e){if(e.code!=='EEXIST')throw e;}
  }finally{await unlink(temp);}
  const stat=await lstat(target);
  if(!stat.isFile()||stat.nlink!==1||stat.size!==data.length)throw Error('收件目标已变化');
  const saved=await open(target,F.O_RDONLY|(F.O_NOFOLLOW??0)|(F.O_NONBLOCK??0));
  try{
    const check=await saved.stat();
    if(!check.isFile()||check.dev!==stat.dev||check.ino!==stat.ino||check.nlink!==1||
       !(await saved.readFile()).equals(data))throw Error('收件内容与原件不符');
  }finally{await saved.close();}
}
