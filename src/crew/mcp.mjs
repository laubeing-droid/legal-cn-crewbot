import { spawn } from 'node:child_process';

// A5 MCP stdio 客户端：零依赖 JSON-RPC over stdio。
// 服务器进程来自管理员/Bot 配置（bot.mcp），不是模型参数。
// 发现的工具一律以 outbound/never_auto 保守归类入注册表语义（本模块只执行调用）。
const TIMEOUT = 20_000;
const LIMIT = 256 * 1024;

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

async function openSession(bot, serverName) {
  const key = bot.id + ':' + serverName;
  const existing = sessions.get(key);
  if (existing && existing.child.exitCode === null) return existing;
  const server = mcpServers(bot).find(s => s.name === serverName);
  if (!server) throw Error('MCP 服务器不在本 Bot 配置内，调用未执行。');
  const child = spawn(server.command, server.args ?? [], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', LANG: 'C.UTF-8' } });
  child.stderr.resume();
  const client = { child, seq: 0 };
  sessions.set(key, client);
  await rpc(client, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'crewbot', version: '0.2.0' } }, TIMEOUT);
  await rpc(client, 'notifications/initialized', undefined, TIMEOUT).catch(() => {});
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
  const text = (result?.content ?? []).map(c => typeof c.text === 'string' ? c.text : '').join('\n').slice(0, LIMIT);
  return { server: call.args.server, tool: call.args.tool, isError: result?.isError === true, text };
}

export async function closeMcpSessions() {
  const open = [...sessions.values()];
  sessions.clear();
  for (const client of open) client.child.kill();
}
