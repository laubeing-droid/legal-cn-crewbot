// A5 网络只读工具：web_fetch / web_search。归类 read（可重放）。
const LIMIT = 64 * 1024;
const TIMEOUT = 15_000;
const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';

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
// 亦支持 DeepSeek 官方联网搜索后端：CREWBOT_SEARCH_URL 缺省且 CREWBOT_SEARCH_PROVIDER=deepseek
// 且 CREWBOT_DEEPSEEK_KEY 存在时，经 chat/completions 声明 deepseek_web_search 由服务端代跑搜索，
// 从非流式响应的 message.server_tool_calls[].calls[].sources 提取结果
// （见 api-docs.deepseek.com/guides/web_tools/）。密钥只进请求头，不落日志。
export async function webSearch({ call, env = process.env, fetchImpl = fetch, deepseekEndpoint = DEEPSEEK_ENDPOINT } = {}) {
  const base = env.CREWBOT_SEARCH_URL;
  if (typeof base !== 'string' || !base.trim()) {
    if (env.CREWBOT_SEARCH_PROVIDER === 'deepseek')
      return deepseekSearch({ call, env, fetchImpl, endpoint: deepseekEndpoint });
    throw Error('未配置任何搜索后端：缺 CREWBOT_SEARCH_URL，或需 CREWBOT_SEARCH_PROVIDER=deepseek 加 CREWBOT_DEEPSEEK_KEY。无法检索。');
  }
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

// DeepSeek 后端：非流式 chat/completions，user 内容为「搜索并返回结果：{query}」。
async function deepseekSearch({ call, env, fetchImpl, endpoint }) {
  const key = env.CREWBOT_DEEPSEEK_KEY;
  if (typeof key !== 'string' || !key)
    throw Error('CREWBOT_SEARCH_PROVIDER=deepseek 但未配置 CREWBOT_DEEPSEEK_KEY，无法检索。');
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({
        model: 'deepseek-flash',
        tools: [{ type: 'deepseek_web_search' }],
        messages: [{ role: 'user', content: '搜索并返回结果：' + call.args.query }],
        stream: false,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (e) { throw Error('DeepSeek 搜索端点不可达：' + String(e?.cause?.message ?? e?.message ?? e).slice(0, 200)); }
  if (res.status >= 300 && res.status < 400) throw Error('DeepSeek 搜索端点返回重定向，已拒绝。');
  if (!res.ok) throw Error('DeepSeek 搜索端点返回 HTTP ' + res.status + '。');
  const raw = await res.text();
  if (raw.length > LIMIT) throw Error('DeepSeek 搜索响应超过 64 KiB 上限。');
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw Error('DeepSeek 搜索端点未返回 JSON。'); }
  const message = parsed.choices?.[0]?.message;
  const steps = Array.isArray(message?.server_tool_calls) ? message.server_tool_calls : [];
  const sources = [];
  let completed = 0;
  for (const step of steps) {
    for (const c of Array.isArray(step?.calls) ? step.calls : []) {
      if (c?.status !== 'completed' || (c?.kind !== 'search' && c?.type !== 'deepseek_web_search')) continue;
      completed++;
      for (const s of Array.isArray(c?.sources) ? c.sources : []) sources.push(s);
    }
  }
  if (!completed) throw Error('DeepSeek 响应中没有已完成的搜索调用，无法提取结果。');
  const results = sources.slice(0, 10).map(s => ({
    title: String(s?.title ?? '').slice(0, 300), url: String(s?.url ?? '').slice(0, 2048), snippet: String(s?.snippet ?? '').slice(0, 600),
  }));
  return { query: call.args.query, results };
}
