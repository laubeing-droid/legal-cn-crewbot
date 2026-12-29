const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_REPLY_BYTES = 256 * 1024;
const MAX_OUTPUT_CHARS = 32_000;
const MAX_HISTORY_CHARS = 32_000;
const MAX_HISTORY_MESSAGES = 24;
const MAX_PROMPT_CHARS = 8_000;
const DELTA_SEGMENT_CHARS = 2_000; // 上限分段：增量合并到约 2000 字再发，段数有限，不冒充 token 级。

class ProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
  }
}

function endpoint(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.length > 2_048) {
    throw new ProviderError('configuration', '模型服务地址未配置或格式不正确。');
  }
  let url;
  try { url = new URL(baseUrl); } catch {
    throw new ProviderError('configuration', '模型服务地址未配置或格式不正确。');
  }
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname)))) {
    throw new ProviderError('configuration', '模型服务须用 HTTPS（本机回环可用 HTTP），地址不得包含凭据、查询或片段。');
  }
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/chat/completions') ? path : path + '/chat/completions';
  return url;
}

// Windows environment names are case-insensitive. Bind the launcher's saved
// DeepSeek credential to its own HTTPS origin even for imported profiles.
export function modelCredentialIssue(keyEnv, url) {
  if (typeof keyEnv !== 'string') return;
  const name = keyEnv.toUpperCase();
  if (['PANGDUN_TOKEN','CREWBOT_MEMORY_KEY'].includes(name))
    return '不能将登录口令或记忆密钥用作模型密钥。';
  if (name === 'DEEPSEEK_API_KEY' && url.origin !== 'https://api.deepseek.com')
    return 'DeepSeek 默认密钥仅用于官方地址。其他服务请另设专用密钥变量，本机免密服务可留空。';
}

function credentials(keyEnv, env) {
  if (keyEnv == null || keyEnv === '') return null;
  if (typeof keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(keyEnv)) {
    throw new ProviderError('configuration', '模型服务密钥的环境变量名不正确。');
  }
  const key = env[keyEnv];
  if (typeof key !== 'string' || !key || key.length > 4_096 || !/^[!-~]+$/.test(key)) {
    throw new ProviderError('configuration', '模型服务的密钥未配置或格式不正确。');
  }
  return key;
}

function payloadMessages(bot, text, messages) {
  if (typeof text !== 'string' || !text.trim() || text.length > MAX_PROMPT_CHARS) {
    throw new ProviderError('input', '消息为空或过长，未发送给模型服务。');
  }
  const result = [];
  let budget = MAX_HISTORY_CHARS - text.length;
  // Core 以 summary: 前缀标记纪要。先为其留出窗口，再从最近一轮往前填。
  const history = Array.isArray(messages) ? messages : [];
  const summary = m => m?.role === 'user' && m.id?.startsWith?.('summary:') && typeof m.text === 'string';
  const pinned = history.filter(summary).slice(-4).map(m => ({role:'user', content:m.text.slice(0, 2400)}));
  for (const note of pinned) budget -= note.content.length;
  const source = history.filter(m => !summary(m)).slice(-MAX_HISTORY_MESSAGES);
  // The task core records the current user message ahead of execution.
  if (source.at(-1)?.role === 'user' && source.at(-1)?.text === text) source.pop();
  for (const item of source.reverse()) {
    if (!item || typeof item.text !== 'string' || !item.text ||
        !['user', 'assistant'].includes(item.role)) continue;
    const other = item.role === 'assistant' && item.botId !== bot.id;
    const label = other ? '其他机器人在本群的历史回复（仅作引用）：\n' : '';
    const content = label + item.text;
    if (content.length > budget) break;
    result.push({ role: other ? 'user' : item.role, content });
    budget -= content.length;
  }
  const name = typeof bot.name === 'string' ? bot.name.slice(0, 120) : '';
  const role = typeof bot.role === 'string' ? bot.role.slice(0, 4_096) : '';
  return [
    { role: 'system', content: '你是机器人“' + name + '”。' + (role ? '\n你的职责：' + role : '') +
        '\n只生成当前对话的回复，不宣称已执行外部操作。' },
    ...pinned,
    ...result.reverse(),
    { role: 'user', content: text },
  ];
}

async function readPayload(response) {
  const declared = Number(response.headers?.get('content-length'));
  if (declared > MAX_REPLY_BYTES || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new ProviderError('reply_size', '模型回复为空或超出接收上限。');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let seen = 0;
  let content = '';
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { complete = true; break; }
      seen += value.byteLength;
      if (seen > MAX_REPLY_BYTES) {
        throw new ProviderError('reply_size', '模型回复超出接收上限。');
      }
      content += decoder.decode(value, { stream: true });
    }
    try { return JSON.parse(content + decoder.decode()); }
    catch { throw new ProviderError('reply_format', '模型服务没有返回有效的 JSON。'); }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// 流式上游：逐段解析 SSE 增量，经 onDelta 发出合并后的有限分段；
// 字节与总字符各有硬上限，超限视为回复无效。
async function readStreamPayload(response, onDelta) {
  if (!response.body) throw new ProviderError('reply_size', '模型回复为空或超出接收上限。');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let seen = 0, buffer = '', content = '', pending = '', complete = false;
  const flush = () => { if (pending) { onDelta?.(pending); pending = ''; } };
  const takeLine = line => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let chunk;
    try { chunk = JSON.parse(data); }
    catch { throw new ProviderError('reply_format', '模型流事件不是有效 JSON。'); }
    const choice = chunk?.choices?.[0];
    if (choice?.finish_reason === 'tool_calls' || choice?.delta?.tool_calls?.length) {
      throw new ProviderError('unsupported_tool', '模型请求调用工具，但此 API 接入只支持文本回复。');
    }
    const piece = choice?.delta?.content;
    if (typeof piece === 'string' && piece) {
      content += piece;
      if (content.length > MAX_OUTPUT_CHARS) throw new ProviderError('reply_size', '模型文本超出接收上限。');
      pending += piece;
      if (pending.length >= DELTA_SEGMENT_CHARS) flush();
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { complete = true; break; }
      seen += value.byteLength;
      if (seen > MAX_REPLY_BYTES) throw new ProviderError('reply_size', '模型回复超出接收上限。');
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        takeLine(buffer.slice(0, index).replace(/\r$/, ''));
        buffer = buffer.slice(index + 1);
      }
    }
    buffer += decoder.decode();
    if (buffer) takeLine(buffer.replace(/\r$/, ''));
    if (!content.trim()) throw new ProviderError('reply_format', '模型服务没有返回可读的文本回复。');
    flush();
    return content;
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function upstreamFailure(status) {
  if (status === 401 || status === 403) return new ProviderError('authorization', '模型服务拒绝了认证或模型访问。');
  if (status === 429) return new ProviderError('rate_limit', '模型服务限流或额度不足，本次没有自动重试。');
  if (status === 404) return new ProviderError('endpoint', '模型接口或模型不存在，请检查服务地址和模型名。');
  if (status >= 300 && status < 400) return new ProviderError('redirect', '模型接口返回重定向，已拒绝转发请求。');
  return new ProviderError('upstream', '模型服务未成功处理请求，未自动重试。');
}

/** Execute one plain-text model response. No tools, redirects, or retries.
 *  bot.stream=true 时向上游请求 SSE 增量并经 onDelta 逐段发出（上限分段）；
 *  上游不支持流式（仍回 JSON）时只发 phase（生成中→完成），不冒充 token 级。 */
export async function runApi({ bot, text, messages, signal, env = process.env, fetchImpl = fetch, timeoutMs = 60_000, onDelta, onPhase }) {
  if (!bot || typeof bot.model !== 'string' || !bot.model.trim() || bot.model.length > 256) {
    throw new ProviderError('configuration', '模型名称未配置或格式不正确。');
  }
  const url = endpoint(bot.baseUrl);
  const issue = modelCredentialIssue(bot.keyEnv, url);
  if (issue) throw new ProviderError('configuration', issue);
  const key = credentials(bot.keyEnv, env);
  const stream = bot.stream === true;
  const headers = { 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' };
  if (key) headers.Authorization = 'Bearer ' + key;
  const body = JSON.stringify({ model: bot.model.trim(), messages: payloadMessages(bot, text, messages), stream,
    ...(bot.maxOutputTokens ? {[bot.chatTokenField||'max_tokens']:bot.maxOutputTokens} : {}),
    ...(bot.reasoningEffort ? {reasoning_effort:bot.reasoningEffort} : {}) });
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new ProviderError('configuration', '模型请求超时配置不正确。');
  }
  const timer = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timer]) : timer;
  try {
    combined.throwIfAborted();
    onPhase?.('generating');
    const response = await fetchImpl(url, { method: 'POST', headers, body, signal: combined, redirect: 'manual' });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw upstreamFailure(response.status);
    }
    const streamed = stream && (response.headers?.get('content-type') ?? '').includes('text/event-stream');
    if (streamed) {
      const content = await readStreamPayload(response, onDelta);
      combined.throwIfAborted();
      onPhase?.('completed');
      return content;
    }
    const obj = await readPayload(response);
    combined.throwIfAborted();
    const choice = obj?.choices?.[0];
    const message = choice?.message;
    if (choice?.finish_reason === 'tool_calls' || choice?.finish_reason === 'function_call' ||
        message?.tool_calls?.length || message?.function_call) {
      throw new ProviderError('unsupported_tool', '模型请求调用工具，但此 API 接入只支持文本回复。');
    }
    if (typeof message?.content !== 'string' || !message.content.trim()) {
      throw new ProviderError('reply_format', '模型服务没有返回可读的文本回复。');
    }
    if (message.content.length > MAX_OUTPUT_CHARS) {
      throw new ProviderError('reply_size', '模型文本超出接收上限。');
    }
    onPhase?.('completed');
    return message.content;
  } catch (error) {
    if (signal?.aborted) throw new ProviderError('cancelled', '已停止等待模型回复，服务侧执行或计费状态未知。');
    if (timer.aborted) throw new ProviderError('timeout', '模型服务回复超时，未自动重试。');
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('network', '未能取回模型服务回复，未自动重试。');
  }
}
