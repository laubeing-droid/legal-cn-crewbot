import { spawn } from 'node:child_process';
import { accessSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';

// A5 浏览器自动化：零依赖，Node 26 内置 WebSocket 客户端直连 Chrome DevTools Protocol。
// 浏览器可执行文件按 Bot 配置显式指定（bot.browser.executable）；
// Windows 缺省探测 Edge；未配置且找不到 → 诚实报错，绝不冒充成功。
// browser_open/browser_read 归类 read 可重放；click/fill/submit 归类 command=never_auto。
const TIMEOUT = 10_000;
const READ_TEXT_LIMIT = 8_000;   // browser_read 可读正文的字符上限
const READ_HTML_LIMIT = 1_000_000; // 送入正文提取的页面 HTML 字符上限（页内截断）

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

const sessions = new Map();

// 等浏览器停止写入后再移除独立配置，避免退出时又生成缓存和偏好文件。
async function disposeSession({child,profile}) {
  if (child.exitCode === null && !child.signalCode && child.pid) {
    const exited=new Promise(resolve=>child.once('exit',resolve));
    child.kill();
    if(!await Promise.race([exited.then(()=>true),delay(1500,false,{ref:false})])){
      child.kill('SIGKILL');
      await Promise.race([exited,delay(500,undefined,{ref:false})]);
    }
  }
  await rm(profile,{recursive:true,force:true,maxRetries:4}).catch(()=>{});
}

async function newSession(bot, env) {
  const executable = browserExecutable(bot, env);
  const profile = await mkdtemp(join(tmpdir(), 'crewbot-browser-'));
  const child = spawn(executable, [
    '--headless=new', '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--user-data-dir=' + profile, 'about:blank',
    // Edge 在 Windows 会做 compat-layer relaunch：原始进程退出、重启的新进程不继承
    // stdio 管道，导致「DevTools listening」永远收不到。加此开关跳过重启
    // （Edge 自身重启时也带同名标记；Chrome 不认识该开关，静默忽略）。
    '--edge-skip-compat-layer-relaunch',
  ], { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.on('error',()=>{});
  try {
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
  // 调试 HTTP 端点挂在 origin 根上（/json/list）；ws 地址带的 /devtools/browser/<id>
  // 路径不能拼进去，否则 404 空响应导致 JSON 解析失败。
  const origin = new URL(endpoint.replace('ws://', 'http://')).origin;
  child.stdout.resume();
  child.stderr.resume();
  // 调试服务可能早于首个标签页就绪。只轮询页面清单，不重放任何业务动作。
  const signal = AbortSignal.timeout(3000);
  let page;
  while (!signal.aborted && child.exitCode === null && !child.signalCode) {
    const list = await (await fetch(origin + '/json/list', {signal})).json();
    page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
    if (page) break;
    await delay(50);
  }
  if (!page) throw Error('浏览器未提供页面调试通道。');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(Error('调试通道连接失败。')), { once: true });
  });
  const client = { child, ws, profile, seq: 0 };
  return client;
  }catch(error){
    await disposeSession({child,profile});
    throw error;
  }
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

async function withSession(bot, env, taskId, opening, fn) {
  const key = JSON.stringify([bot.id,taskId??null]);
  let client=sessions.get(key);
  if(client?.ws.readyState!==WebSocket.OPEN||client.child.exitCode!==null){
    if(client)await closeBrowser(key);
    if(!opening)return {error:'浏览器会话已断开，未执行操作。请重新打开页面并核对状态。'};
    if(sessions.size>=4)throw Error('浏览器会话已满，请稍后重试');
    client=await newSession(bot,env);
    sessions.set(key,client);
  }
  clearTimeout(client.idle);
  try {
    return await fn(client);
  } finally {
    client.idle=setTimeout(()=>closeBrowser(key),300000).unref();
  }
}

async function evaluate(client, expression, timeoutMs) {
  const out = await cdp(client, 'Runtime.evaluate', { expression, returnByValue: true },timeoutMs);
  if (out?.exceptionDetails) throw Error('页面脚本执行失败：' + String(out.exceptionDetails.exception?.description ?? '未知').slice(0, 200));
  return out?.result?.value;
}

// 从 HTML 字符串提取可读正文：去 head/script/style/noscript/template/svg 与注释，
// 块级标签转换行，解码常见实体，折叠空白。browser_read 与测试共用同一实现。
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function extractReadable(html) {
  let out = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*\/?>/gi, ' ')
    .replace(/<\/(?:p|div|section|article|h[1-6]|li|tr|blockquote|pre|td|th|table|ul|ol|dl|dt|dd|form|main|figure|figcaption)>/gi, '\n')
    .replace(/<(?:br)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  out = out.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z][a-zA-Z0-9]*));/g, (m, hex, dec, name) => {
    if (hex) { const n = parseInt(hex, 16); return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : ' '; }
    if (dec) { const n = parseInt(dec, 10); return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : ' '; }
    return ENTITIES[name] ?? ' ';
  });
  return out.replace(/[ \t\r\f\v]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Show the next model turn the page's own labels and unambiguous selectors.
// No input values, hidden fields or page source are sent as control metadata.
const controlLabel=`el=>(el.getAttribute('aria-label')||el.labels?.[0]?.innerText||
  (!el.matches('input,textarea,select')&&el.innerText)||el.placeholder||el.title||el.name||el.localName).trim().slice(0,100)`;
async function controls(client){
  const view=await evaluate(client, `(() => {
    const rows=[];
    let checked=0;
    for(const el of document.querySelectorAll('button,a[href],input,select,textarea,[role="button"]')){
      if(rows.length===32||++checked>1000)break;
      if(el.matches(':disabled,[aria-disabled="true"],input[type=hidden],input[type=password]')||
         !el.getClientRects().length||getComputedStyle(el).visibility!=='visible')continue;
      const label=(${controlLabel})(el);
      let node=el,selector='';
      while(node&&selector.length<=300){
        const id=node.id&&'#'+CSS.escape(node.id);
        const unique=id&&document.querySelectorAll(id).length===1;
        const tag=CSS.escape(node.localName);
        const siblings=unique||!node.parentElement?[]:[...node.parentElement.children].filter(child=>child.localName===node.localName);
        const part=unique?id:siblings.length>1?tag+':nth-of-type('+(siblings.indexOf(node)+1)+')':tag;
        selector=part+(selector?' > '+selector:'');
        if(unique||document.querySelectorAll(selector).length===1)break;
        node=node.parentElement;
      }
      if(selector.length<=300&&document.querySelector(selector)===el)rows.push({label,selector});
    }
    return {page:[location.href,performance.timeOrigin],rows};
  })()`,2000).catch(()=>null);
  client.page=view?.page;
  client.controls=view?.rows??[];
  return client.controls;
}

export async function browserAction({ bot, call, taskId, env = process.env } = {}) {
  return withSession(bot, env, taskId, call.name==='browser_open', async client => {
    if (call.name === 'browser_open') {
      const url = new URL(call.args.url);
      await cdp(client,'Page.enable');
      const nav = await cdp(client,'Page.navigate',{url:url.href});
      if(nav.errorText)throw Error('页面导航失败：'+String(nav.errorText).slice(0,200));
      // 识别目标文档，避免在同页或极快加载时错过 load 事件而固定等待八秒。
      const deadline=Date.now()+8500;
      while(true){
        const {frameTree}=await cdp(client,'Page.getFrameTree');
        if((!nav.loaderId||frameTree.frame.loaderId===nav.loaderId)&&
           await evaluate(client,'document.readyState').catch(()=>null)==='complete')break;
        if(Date.now()>=deadline)throw Error('页面尚未加载完成，请重新核对状态');
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      const title = await evaluate(client, 'document.title');
      return { action: 'open', url: url.href, title: String(title ?? '').slice(0, 300), controls:await controls(client) };
    }
    if (call.name === 'browser_read') {
      // 对齐 Grok「浏览→阅读」：返回可读正文（title + 去脚本/样式后的主文本 + 元信息），
      // 不再是生 DOM 快照文本；既有字段（action/bytes/text/truncated）保持兼容，只增不改名。
      const page = await evaluate(client, `(() => {
        const html = document.documentElement ? document.documentElement.outerHTML : '';
        return {
          title: String(document.title ?? ''),
          finalUrl: String(location.href ?? ''),
          status: Number(performance.getEntriesByType('navigation')[0]?.responseStatus) || null,
          pageChars: html.length,
          html: html.slice(0, ${READ_HTML_LIMIT}),
        };
      })()`);
      if (!page || typeof page !== 'object') throw Error('页面内容读取失败。');
      const full = extractReadable(page.html);
      const truncated = full.length > READ_TEXT_LIMIT || page.pageChars > READ_HTML_LIMIT;
      let text = full.slice(0, READ_TEXT_LIMIT);
      if (truncated) text += '\n…（已截断）';
      return {
        action: 'read',
        title: String(page.title ?? '').slice(0, 300),
        finalUrl: String(page.finalUrl ?? '').slice(0, 2048),
        status: page.status ?? null,
        bytes: Buffer.byteLength(text),
        text,
        controls:await controls(client),
        truncated,
      };
    }
    const selector=call.args.selector;
    const expected=client.controls?.find(row=>row.selector===selector)?.label;
    const guard=`(() => {
      const page=${JSON.stringify(client.page)};
      if(!page||location.href!==page[0]||performance.timeOrigin!==page[1])return 'navigation';
      let matches;
      try { matches=document.querySelectorAll(${JSON.stringify(selector)}); }
      catch { return 'invalid'; }
      if(matches.length!==1)return 'ambiguous';
      const el=matches[0];
      const expected=${JSON.stringify(expected)};
      if(expected!==undefined&&(${controlLabel})(el)!==expected)return 'changed';
      if(el.matches(':disabled,[aria-disabled="true"]')||
         (el.tagName!=='FORM'&&(!el.getClientRects().length||getComputedStyle(el).visibility!=='visible')))return 'unavailable';
    `;
    const code=call.name==='browser_click'?'el.click()'
      :call.name==='browser_fill'?`
        if(!el.matches('textarea,input:not([type=file])')||el.readOnly)return 'unavailable';
        el.focus();
        el.value=${JSON.stringify(call.args.value)};
        el.dispatchEvent(new Event('input',{bubbles:true}))`
      :'if(el.form)el.form.submit();else if(el.tagName==="FORM")el.submit();else el.click()';
    // Only pre-dispatch checks return an ordinary tool error. A broken
    // connection or exception after dispatch must still freeze the job.
    const result=await evaluate(client,guard+code+'; return "sent"; })()');
    if(result==='navigation')return {error:'浏览器页面已改变，未执行操作。请先重新读取页面。',selector};
    if(['invalid','ambiguous','unavailable','changed'].includes(result)){
      const current=await controls(client);
      // Until an explicit fresh read, keep guarding the same selector
      // against an unrelated button that took its place.
      if(expected)client.controls=[{label:expected,selector},...current.filter(row=>row.selector!==selector)];
      return {error:'控件已变化、不可用或选择器不唯一，未执行操作。请核对当前控件。',selector,
        ...(expected?{previousLabel:expected,controls:current.filter(row=>row.label===expected)}:{controls:current})};
    }
    if(result!=='sent')throw Error('无法核对页面动作，请检查当前页面。');
    if(call.name==='browser_submit')return {action:'submit',selector,sent:true,delivered:'unknown'};
    if(call.name==='browser_fill')return {action:'fill',selector};
    // Immediate visible state is useful for inline results. Navigation or
    // async updates may require browser_read; never repeat a click here.
    const text=await evaluate(client,'document.body?.innerText.slice(0,1200)',2000).catch(()=>undefined);
    return {action:'click',selector,...(text&&{text})};
  });
}

export async function closeBrowser(key) {
  if(!key)return Promise.all([...sessions.keys()].map(k=>closeBrowser(k)));
  const current = sessions.get(key);
  sessions.delete(key);
  clearTimeout(current?.idle);
  if (!current) return;
  try { current.ws.close(); } catch {}
  await disposeSession(current);
}
