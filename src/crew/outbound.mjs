// A5 外发：webhook POST。URL 按 Bot 白名单，逐次审批、无任何常设授权。
const LIMIT = 64 * 1024;
const TIMEOUT = 15_000;

export function webhookWhitelist(bot) {
  const list = bot?.webhooks;
  if (!Array.isArray(list) || list.length > 8) throw Error('此 Bot 未配置有效的 webhook 白名单，外发未执行。');
  return list;
}

export async function webhookPost({ bot, call, timeoutMs = TIMEOUT } = {}) {
  const allowed = webhookWhitelist(bot);
  const url = new URL(call.args.url);
  if (!allowed.includes(url.href)) throw Error('外发地址不在本 Bot 的 webhook 白名单内，未发送。');
  let body;
  try { body = JSON.parse(call.args.body); } catch { throw Error('外发内容必须是 JSON 文本。'); }
  const res = await fetch(url, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  if (raw.length > LIMIT) throw Error('外发回执超过 64 KiB 上限。');
  return { url: url.href, status: res.status, delivered: res.ok, response: raw.slice(0, LIMIT) };
}
