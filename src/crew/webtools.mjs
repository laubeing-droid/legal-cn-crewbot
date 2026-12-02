// A5 网络只读工具：web_fetch / web_search。归类 read（可重放）。
const LIMIT = 64 * 1024;
const TIMEOUT = 15_000;

export async function webFetch({ call }) {
  const url = new URL(call.args.url);
  const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT) });
  if (res.status >= 300 && res.status < 400) throw Error('目标返回重定向，已按禁重定向规则拒绝。');
  if (!res.ok) throw Error('抓取失败：HTTP ' + res.status);
  const length = Number(res.headers.get('content-length'));
  if (length > LIMIT) throw Error('响应超过 64 KiB 上限，未读取。');
  const reader = res.body.getReader();
  const chunks = []; let seen = 0, done = false;
  try {
    for (;;) {
      const { value, done: end } = await reader.read();
      if (end) { done = true; break; }
      seen += value.byteLength;
      if (seen > LIMIT) throw Error('响应超过 64 KiB 上限，已截停。');
      chunks.push(value);
    }
  } finally {
    if (!done) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const type = res.headers.get('content-type') ?? '';
  const text = new TextDecoder('utf-8', { fatal: false }).decode(Buffer.concat(chunks));
  return { url: url.href, status: res.status, contentType: type, bytes: seen, text: text.slice(0, LIMIT) };
}

// 端点读环境变量 CREWBOT_SEARCH_URL；端点须返回 {results:[{title,url,snippet}]}。
export async function webSearch({ call, env = process.env }) {
  const base = env.CREWBOT_SEARCH_URL;
  if (typeof base !== 'string' || !base.trim()) throw Error('未配置 CREWBOT_SEARCH_URL，无法检索。');
  const url = new URL(base);
  url.searchParams.set('q', call.args.query);
  const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT) });
  if (res.status >= 300 && res.status < 400) throw Error('搜索端点返回重定向，已拒绝。');
  if (!res.ok) throw Error('搜索端点返回 HTTP ' + res.status + '。');
  const raw = await res.text();
  if (raw.length > LIMIT) throw Error('搜索结果超过 64 KiB 上限。');
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw Error('搜索端点未返回 JSON。'); }
  const results = Array.isArray(parsed.results) ? parsed.results.slice(0, 10).map(r => ({
    title: String(r.title ?? '').slice(0, 300), url: String(r.url ?? '').slice(0, 2048), snippet: String(r.snippet ?? '').slice(0, 600),
  })) : [];
  return { query: call.args.query, results };
}
