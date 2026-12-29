import { spawn } from 'node:child_process';

// A5 MCP stdio 客户端：零依赖 JSON-RPC over stdio。
// 服务器进程来自管理员/Bot 配置（bot.mcp），不是模型参数。
// 发现的工具一律以 outbound/never_auto 保守归类入注册表语义（本模块只执行调用）。
const TIMEOUT = 20_000;
const LIMIT = 4 * 1024 * 1024;

export function mcpServers(bot) {
  const list = bot?.mcp;
  if (!Array.isArray(list) || list.length > 4 || list.some(s => !s || typeof s.name !== 'string' ||
      !/^[a-z][a-z0-9_-]{0,39}$/.test(s.name) || typeof s.command !== 'string' || !s.command.trim() || s.command.length > 200 ||
      (s.args !== undefined && (!Array.isArray(s.args) || s.args.length > 12 || s.args.some(a => typeof a !== 'string' || a.length > 200))))) {
    throw Error('此 Bot 未配置有效的 MCP 服务器，调用未执行。');
  }
  return list;
}

function rpc(client, method, params, timeoutMs) {
  return new Promise((resolve, reject) => {
    const id = ++client.seq;
    const timer = setTimeout(() => { cleanup(); reject(Error('MCP 服务器响应超时。')); }, timeoutMs).unref();
    const onMessage = raw => {
      let message;
      try { message = JSON.parse(raw); } catch { return; }
      if (message?.id !== id) return;
      cleanup();
      if (message.error) reject(Error('MCP 调用被拒绝：' + String(message.error.message ?? '未知错误').slice(0, 200)));
      else resolve(message.result);
    };
    const onClose = () => { cleanup(); reject(Error('MCP 服务器已退出，调用未完成。')); };
    const cleanup = () => {
      clearTimeout(timer);
      client.child.stdout.off('data', onData);
      client.child.removeListener('close', onClose);
    };
    let buffer = '';
    const onData = chunk => {
      buffer += chunk;
      if (buffer.length > LIMIT) { cleanup(); reject(Error('MCP 服务器输出超上限。')); return; }
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (line.trim()) onMessage(line);
      }
    };
    client.child.stdout.on('data', onData);
    client.child.once('close', onClose);
    client.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n', () => {});
  });
}

// Sessions are keyed per bot+server so tools/list runs once per process.
const sessions = new Map();

async function openSession(bot, serverName, extraEnv={}) {
  const server = mcpServers(bot).find(s => s.name === serverName);
  if (!server) throw Error('MCP 服务器不在本 Bot 配置内，调用未执行。');
  const key = JSON.stringify([bot.id,server,extraEnv]);
  const existing = sessions.get(key);
  if (existing && existing.child.exitCode === null && !existing.child.killed) return existing;
  const child = spawn(server.command, server.args ?? [], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', LANG: 'C.UTF-8', ...extraEnv } });
  child.stderr.resume();
  const client = { child, seq: 0 };
  sessions.set(key, client);
  child.on('error',()=>sessions.delete(key));
  child.stdin.on('error',()=>{});
  child.on('close',()=>{if(sessions.get(key)===client)sessions.delete(key);});
  child.stdout.setEncoding('utf8');
  try {
    const info=await rpc(client, 'initialize', {protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'crewbot',version:'0.2'}},TIMEOUT);
    client.info=info.serverInfo;
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  } catch(e){ child.kill();throw e; }
  return client;
}

export async function mcpListTools(bot) {
  const found = [];
  for (const server of mcpServers(bot)) {
    const client = await openSession(bot, server.name);
    const result = await rpc(client, 'tools/list', {}, TIMEOUT);
    for (const tool of result?.tools ?? []) {
      // 未显式归类一律 outbound/never_auto 保守处理。
      found.push({ server: server.name, name: String(tool.name ?? '').slice(0, 120), description: String(tool.description ?? '').slice(0, 300) });
    }
  }
  return found;
}

export async function mcpCall({ bot, call, timeoutMs = TIMEOUT } = {}) {
  const client = await openSession(bot, call.args.server);
  let args;
  if (call.args.args !== undefined) {
    try { args = JSON.parse(call.args.args); } catch { throw Error('MCP 参数必须是 JSON 文本。'); }
  }
  const result = await rpc(client, 'tools/call', { name: call.args.tool, arguments: args ?? {} }, timeoutMs);
  const text = (result?.content ?? []).map(c => typeof c.text === 'string' ? c.text : '').join('\n').slice(0, 64000);
  return { server: call.args.server, tool: call.args.tool, isError: result?.isError === true, text };
}

export async function closeMcpSessions() {
  const open = [...sessions.values()];
  sessions.clear();
  for (const client of open) client.child.kill();
}

// 指定发行包的内置 profile，模型不能改命令、profile 或环境变量。
export async function cuaCall(botId,tool,args){
  const entry=process.env.CREWBOT_DSH_CLI;
  if(!entry)return {error:'请设置 CREWBOT_DSH_CLI 为 DSH RC2 的 lib/bin.js 路径'};
  const env={};
  for(const k of ['USERPROFILE','APPDATA','LOCALAPPDATA','SystemRoot','TEMP','TMP','DSH_HOME','DSH_CUA_WORKSPACE','DSH_CUA_CONSENT'])
    if(process.env[k])env[k]=process.env[k];
  const bot={id:botId,mcp:[{name:'dsh_cua',command:process.execPath,args:[entry,'--profile','cua-mcp']}]};
  const client=await openSession(bot,'dsh_cua',env);
  if(client.info?.name!=='dsh_cua'||client.info.version!=='0.4.0-rc.2')return {error:'电脑操作需要 DSH 0.4.0 RC2'};
  const {tools}=await rpc(client,'tools/list',{},TIMEOUT);
  if(!tools.some(t=>t.name===tool))return {error:'DSH 未在本机启用此能力，请检查 Windows 或 macOS 桌面权限'};
  if(tool==='cua_run_code'&&!client.reference)return {error:'请先读取本机电脑操作接口说明'};
  const result=await rpc(client,'tools/call',{name:tool,arguments:args},TIMEOUT);
  const text=result.content.filter(c=>c.type==='text').map(c=>c.text).join('\n').slice(0,32000);
  if(tool==='cua_get_api_reference')client.reference=!result.isError;
  if(tool==='cua_reset')client.reference=false;
  return {provider:client.info,tools:tools.map(t=>t.name),text,...(result.isError?{error:'DSH 拒绝或未能完成操作'}:{})};
}
