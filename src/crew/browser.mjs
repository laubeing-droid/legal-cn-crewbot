import { spawn } from 'node:child_process';
import { accessSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A5 浏览器自动化：零依赖，Node 26 内置 WebSocket 客户端直连 Chrome DevTools Protocol。
// 浏览器可执行文件按 Bot 配置显式指定（bot.browser.executable）；
// Windows 缺省探测 Edge；未配置且找不到 → 诚实报错，绝不冒充成功。
// browser_open/browser_read 归类 read 可重放；click/fill/submit 归类 command=never_auto。
const TIMEOUT = 20_000;
const LIMIT = 64 * 1024;

const EDGE_PROBES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
];

export function browserExecutable(bot, env = process.env) {
  const configured = typeof bot?.browser?.executable === 'string' ? bot.browser.executable.trim() : '';
  if (configured) {
    if (configured.length > 400 || (!configured.includes('/') && !configured.includes('\\') && !/^[A-Za-z]:/.test(configured) && configured !== 'chrome')) {
      throw Error('浏览器可执行文件配置无效。');
    }
    try { accessSync(configured); } catch { throw Error('配置的浏览器可执行文件不存在；动作未执行，不冒充成功。'); }
    return configured;
  }
  if (env.CREWBOT_BROWSER) return env.CREWBOT_BROWSER;
  if (process.platform === 'win32') {
    for (const probe of EDGE_PROBES) {
      try { accessSync(probe); return probe; } catch {}
    }
  }
  throw Error('未配置浏览器且未找到可用的浏览器，动作未执行。');
}

let session = null;

async function newSession(bot, env) {
  const executable = browserExecutable(bot, env);
  const profile = await mkdtemp(join(tmpdir(), 'crewbot-browser-'));
  const child = spawn(executable, [
    '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--user-data-dir=' + profile, 'about:blank',
  ], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(Error('浏览器未在时限内开放调试端口。')), 10_000).unref();
    const onData = chunk => {
      buffer += chunk;
      const hit = /DevTools listening on (ws:\/\/\S+)/.exec(buffer);
      if (hit) { clearTimeout(timer); cleanup(); resolve(hit[1]); }
    };
    const onExit = () => { clearTimeout(timer); cleanup(); reject(Error('浏览器进程已退出，未开放调试端口。')); };
    const cleanup = () => { child.stderr.off('data', onData); child.off('close', onExit); };
    child.stderr.on('data', onData);
    child.once('close', onExit);
  });
  const http = endpoint.replace('ws://', 'http://');
  const list = await (await fetch(http + '/json/list', { signal: AbortSignal.timeout(3000) })).json();
  const page = list.find(t => t.type === 'page');
  if (!page?.webSocketDebuggerUrl) throw Error('浏览器未提供页面调试通道。');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(Error('调试通道连接失败。')), { once: true });
  });
  const client = { child, ws, profile, seq: 0 };
  return client;
}

async function cdp(client, method, params = {}, timeoutMs = TIMEOUT) {
  const id = ++client.seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(Error('浏览器调试指令超时。')); }, timeoutMs).unref();
    const onMessage = event => {
      let data;
      try { data = JSON.parse(typeof event.data === 'string' ? event.data : ''); } catch { return; }
      if (data?.id !== id) return;
      cleanup();
      if (data.error) reject(Error('浏览器指令被拒绝：' + String(data.error.message ?? '').slice(0, 200)));
      else resolve(data.result);
    };
    const onClose = () => { cleanup(); reject(Error('浏览器调试通道已关闭。')); };
    const cleanup = () => {
      clearTimeout(timer);
      client.ws.removeEventListener('message', onMessage);
      client.ws.removeEventListener('close', onClose);
    };
    client.ws.addEventListener('message', onMessage);
    client.ws.addEventListener('close', onClose);
    client.ws.send(JSON.stringify({ id, method, params }));
  });
}

async function withSession(bot, env, fn) {
  if (!session || session.child.exitCode !== null) session = await newSession(bot, env);
  try {
    return await fn(session);
  } catch (error) {
    await closeBrowser().catch(() => {});
    throw error;
  }
}

async function evaluate(client, expression) {
  const out = await cdp(client, 'Runtime.evaluate', { expression, returnByValue: true });
  if (out?.exceptionDetails) throw Error('页面脚本执行失败：' + String(out.exceptionDetails.exception?.description ?? '未知').slice(0, 200));
  return out?.result?.value;
}

export async function browserAction({ bot, call, env = process.env } = {}) {
  return withSession(bot, env, async client => {
    if (call.name === 'browser_open') {
      const url = new URL(call.args.url);
      await cdp(client, 'Page.navigate', { url: url.href });
      await Promise.race([
        new Promise(resolve => {
          const onMessage = event => {
            try {
              const data = JSON.parse(typeof event.data === 'string' ? event.data : '');
              if (data?.method === 'Page.loadEventFired') { client.ws.removeEventListener('message', onMessage); resolve(); }
            } catch {}
          };
          client.ws.addEventListener('message', onMessage);
          setTimeout(() => { client.ws.removeEventListener('message', onMessage); resolve(); }, 8000).unref();
        }),
      ]);
      const title = await evaluate(client, 'document.title');
      return { action: 'open', url: url.href, title: String(title ?? '').slice(0, 300) };
    }
    if (call.name === 'browser_read') {
      const text = await evaluate(client, 'document.body ? document.body.innerText : ""');
      const value = String(text ?? '');
      return { action: 'read', bytes: Buffer.byteLength(value), text: value.slice(0, LIMIT), truncated: Buffer.byteLength(value) > LIMIT };
    }
    const guard = `(() => { const el = document.querySelector(${JSON.stringify(call.args.selector)}); if (!el) return 'selector-not-found'; `
    if (call.name === 'browser_click') {
      const found = await evaluate(client, guard + ' el.click(); return "clicked"; })()');
      if (found !== 'clicked') throw Error('页面元素未找到，未点击。');
      return { action: 'click', selector: call.args.selector };
    }
    if (call.name === 'browser_fill') {
      const found = await evaluate(client, guard + ` el.focus(); el.value = ${JSON.stringify(call.args.value)}; el.dispatchEvent(new Event('input', {bubbles:true})); return "filled"; })()`);
      if (found !== 'filled') throw Error('页面输入框未找到，未填写。');
      return { action: 'fill', selector: call.args.selector };
    }
    const found = await evaluate(client, guard + ' if (el.form) { el.form.submit(); return "submitted"; } if (el.tagName === "FORM") { el.submit(); return "submitted"; } el.click(); return "clicked-as-submit"; })()');
    if (found === 'selector-not-found') throw Error('页面元素未找到，未提交。');
    // 提交类动作的远端处理结果本机不可知：回执明示“已发出、未确认送达”。
    return { action: 'submit', selector: call.args.selector, sent: true, delivered: 'unknown' };
  });
}

export async function closeBrowser() {
  const current = session;
  session = null;
  if (!current) return;
  try { current.ws.close(); } catch {}
  current.child.kill();
  await rm(current.profile, { recursive: true, force: true }).catch(() => {});
}
