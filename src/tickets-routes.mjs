import { TICKET_STATES } from './ledger.mjs';
import { ATTACHMENT_MAX, stage, commit, resolveAttachmentPath, streamAttachment } from './crew/attachments.mjs';

// 工单管理路由（Grok §1.2③48/42/33）：置顶/标签/归档/排序查询 + 附件暂存与下载。
//
// 接线契约（协调者把本函数接进 src/server.mjs 的请求分发；本文件不改 server.mjs）：
//   registerTicketRoutes(deps) → [{ method, path: RegExp, handler }]
//   分发器按序对 method+pathname 匹配 path，命中即调用：
//     handler(req, helpers) → { status, value }（分发器以 json(status,value) 回写）
//                            | false（本路由不处理，分发器继续落回既有路由）
//                            | undefined（handler 已自行经 helpers.res 回写，如附件下载）
//   helpers = { url: URL, match: RegExpExecArray, res: http.ServerResponse,
//               json(status, value), readBody(maxBytes): Promise<Buffer> }
//   注意：handler 自行读请求体（附件 stage 需要 20MiB 级 JSON），分发器不得先行消费请求流。
//   GET /api/tickets 未带 sort/archived 参数时返回 false——本组路由须登记在
//   既有 GET /api/tickets（分析工单列表）之前。
//
// deps = {
//   db: DatabaseSync,        // pangdun.sqlite 读写句柄（server 已持有）
//   dataDir: string,         // 附件根目录 = <dataDir>/attachments/
//   router: object,          // openRouter 返回值（分析工单现势，与既有 /api/tickets 同源）
//   err: (status, message) => Error,   // 与 server.mjs 同款
//   emit: (topic, payload) => void,    // 事件总线，缺省空实现
//   authorize: (req) => void | null    // ownerToken 鉴权；缺省跳过（server 已拦 /api/*）
// }

const now = () => new Date().toISOString();
const ID_OK = /^[A-Za-z0-9_-]{1,64}$/;
const TAG_MAX = 24, TAGS_MAX = 8;
const SORTS = ['pinned', 'recent', 'state'];
const ARCHIVED_MODES = ['excluded', 'only'];
const STATE_ORDER = [...TICKET_STATES];

async function readRaw(req, maxBytes) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('请求太大'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function jsonBody(req, maxBytes = 65536) {
  if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] || '')) {
    throw Object.assign(new Error('请求须用 JSON'), { status: 415 });
  }
  const buf = await readRaw(req, maxBytes);
  try {
    const v = JSON.parse(buf);
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw Error();
    return v;
  } catch { throw Object.assign(new Error('JSON 无效'), { status: 400 }); }
}

const parseTags = raw => {
  if (typeof raw !== 'string') return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v.filter(t => typeof t === 'string') : []; }
  catch { return []; }
};

export function registerTicketRoutes(deps) {
  const { db, dataDir, router, err = (status, message) => Object.assign(new Error(message), { status }),
    emit = () => {}, authorize = null } = deps;
  if (!db || typeof dataDir !== 'string' || !dataDir) throw new Error('registerTicketRoutes 需要 db 与 dataDir');
  if (!router || typeof router.recent !== 'function') throw new Error('registerTicketRoutes 需要 router（openRouter 返回值）');
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  const ticketRow = id => db.prepare('SELECT id, kind, state, room_id AS roomId, goal, title, pinned, tags, archived FROM tickets WHERE id=?').get(id);
  const viewTags = row => ({ ...row, pinned: !!row.pinned, tags: parseTags(row.tags), archived: !!row.archived });

  return [
    // 置顶切换：任何工单可置顶/取消，返回现势。
    {
      method: 'POST', path: /^\/api\/tickets\/([^/]+)\/pin$/,
      handler(req, { match }) {
        if (authorize) authorize(req);
        const id = decodeURIComponent(match[1]);
        const row = tx(() => {
          const t = ticketRow(id);
          if (!t) throw err(404, '工单不存在');
          const pinned = t.pinned ? 0 : 1;
          db.prepare('UPDATE tickets SET pinned=?, updated_at=? WHERE id=?').run(pinned, now(), id);
          return { id, pinned: pinned === 1 };
        });
        emit('ticket.pinned', row);
        return { status: 200, value: row };
      },
    },
    // 标签设置：整组替换；≤8 个、每个非空 ≤24 字符。
    {
      method: 'POST', path: /^\/api\/tickets\/([^/]+)\/tags$/,
      async handler(req, { match, readBody }) {
        if (authorize) authorize(req);
        const id = decodeURIComponent(match[1]);
        const body = await jsonBody(req);
        const tags = body.tags;
        if (!Array.isArray(tags) || tags.length > TAGS_MAX ||
            tags.some(t => typeof t !== 'string' || !t.trim() || t.trim().length > TAG_MAX)) {
          throw err(400, '标签须为最多 ' + TAGS_MAX + ' 个、每个不超过 ' + TAG_MAX + ' 字的字符串');
        }
        const clean = [...new Set(tags.map(t => t.trim()))];
        const row = tx(() => {
          if (!ticketRow(id)) throw err(404, '工单不存在');
          db.prepare('UPDATE tickets SET tags=?, updated_at=? WHERE id=?').run(JSON.stringify(clean), now(), id);
          return { id, tags: clean };
        });
        emit('ticket.tags', row);
        return { status: 200, value: row };
      },
    },
    // 归档（两段式）：仅 completed 可归档；所在会话还有未读回执则拒。
    // 会话缺失（无房间）时只做 completed 校验并在响应注明未做已读校验。
    // body {archived:false} 取消归档（不设已读门槛）。
    {
      method: 'POST', path: /^\/api\/tickets\/([^/]+)\/archive$/,
      async handler(req, { match, readBody }) {
        if (authorize) authorize(req);
        const id = decodeURIComponent(match[1]);
        const body = await jsonBody(req).catch(() => ({}));
        const target = body.archived === false ? 0 : 1;
        const row = tx(() => {
          const t = ticketRow(id);
          if (!t) throw err(404, '工单不存在');
          let note;
          if (target === 1) {
            if (t.state !== 'completed') throw err(409, '只有已完成的工单可归档');
            if (t.roomId) {
              const unread = db.prepare("SELECT count(*) n FROM message_outbox WHERE room_id=? AND state<>'read'").get(t.roomId).n;
              if (unread) throw err(409, '所在会话还有 ' + unread + ' 条未读回执，先读再归档');
            } else {
              note = '该工单没有关联会话，未做已读校验';
            }
          }
          db.prepare('UPDATE tickets SET archived=?, updated_at=? WHERE id=?').run(target, now(), id);
          return { id, archived: target === 1, ...(note ? { note } : {}) };
        });
        emit('ticket.archived', row);
        return { status: 200, value: row };
      },
    },
    // 排序过滤查询：GET /api/tickets?sort=pinned|recent|state&archived=excluded|only。
    // 未带参数返回 false，放行既有分析工单列表路由。
    {
      method: 'GET', path: /^\/api\/tickets$/,
      handler(req, { url }) {
        const sort = url.searchParams.get('sort');
        const archived = url.searchParams.get('archived');
        if (sort === null && archived === null) return false;
        if (sort !== null && !SORTS.includes(sort)) throw err(400, 'sort 只支持 pinned|recent|state');
        if (archived !== null && !ARCHIVED_MODES.includes(archived)) throw err(400, 'archived 只支持 excluded|only');
        const list = router.recent();
        const overlay = new Map();
        for (const row of db.prepare("SELECT id, pinned, tags, archived FROM tickets WHERE kind='analysis'").all()) overlay.set(row.id, row);
        let tickets = list.map(t => {
          const o = overlay.get(t.id);
          return { ...t, pinned: !!(o?.pinned), tags: parseTags(o?.tags), archived: !!(o?.archived) };
        });
        tickets = tickets.filter(t => archived === 'only' ? t.archived : !t.archived);
        if (sort === 'pinned') tickets.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
        else if (sort === 'state') tickets.sort((a, b) => {
          const ax = STATE_ORDER.indexOf(a.state), bx = STATE_ORDER.indexOf(b.state);
          return (ax < 0 ? STATE_ORDER.length : ax) - (bx < 0 ? STATE_ORDER.length : bx);
        });
        return { status: 200, value: { sources: router.sources(), tickets } };
      },
    },
    // 附件暂存：body {name, dataBase64, botId?} → 201 {stagedId, bytes, sha256, name}。
    {
      method: 'POST', path: /^\/api\/attachments\/stage$/,
      async handler(req, { readBody }) {
        if (authorize) authorize(req);
        // base64 约膨胀 4/3；请求体上限按 20MiB 的 1.4 倍留头，实际字节数由 stage() 复核。
        const body = await jsonBody(req, Math.ceil(ATTACHMENT_MAX * 1.4));
        if (typeof body.dataBase64 !== 'string' || !body.dataBase64) throw err(400, '请提供附件正文 dataBase64');
        const bytes = Buffer.from(body.dataBase64, 'base64');
        const botId = typeof body.botId === 'string' && body.botId ? body.botId : 'owner';
        const meta = stage(dataDir, botId, body.name, bytes);
        emit('attachment.staged', { stagedId: meta.stagedId, name: meta.name, bytes: meta.bytes });
        return { status: 201, value: meta };
      },
    },
    // 附件下载：GET /api/attachments/:ticketId/:name——与产物下载同一套安全口径
    // （resolveAttachmentPath 校段 + O_NOFOLLOW + dev/ino 复核），自行经 res 回写。
    {
      method: 'GET', path: /^\/api\/attachments\/([^/]+)\/([^/]+)$/,
      async handler(req, { match, res }) {
        if (authorize) authorize(req);
        const ticketId = decodeURIComponent(match[1]);
        const name = decodeURIComponent(match[2]);
        const file = resolveAttachmentPath(dataDir, ticketId, name);
        const disposition = 'attachment; filename="' + file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') +
          "\"; filename*=UTF-8''" + encodeURIComponent(file.name);
        await streamAttachment(res, file, disposition);
      },
    },
  ];
}

// 供协调者/测试复用的小工具：把 registerTicketRoutes 的返回接成一次调用。
// 返回 {status, value} | false | undefined（undefined 表示已写流）。
export async function dispatchTicketRoute(routes, method, pathname, req, helpers) {
  for (const route of routes) {
    if (route.method !== method) continue;
    const match = route.path.exec(pathname);
    if (!match) continue;
    return route.handler(req, { ...helpers, match });
  }
  return false;
}
