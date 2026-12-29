import { open } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve, sep } from 'node:path';
import { mkdirSync, writeFileSync, renameSync, unlinkSync, readFileSync, lstatSync, realpathSync, constants as F } from 'node:fs';

// Grok §1.2③42：附件先暂存后提交（stageAttachmentFile → commitStagedAttachments）。
// 布局：<dataDir>/attachments/.staging/<stagedId>（正文 + .json 记档）→ 提交后
// <dataDir>/attachments/<ticketId>/<stagedId>-<净化文件名>。
// 全部同步 fs：core.submit 在同步账本事务里 commit，文件落位与消息落账同事务成败。
// 契约：stage/commit 抛带 status 的 Error（与 server.mjs err() 同形），调用方原样上抛。

export const ATTACHMENT_MAX = 20 * 1024 * 1024;
const NAME_MAX = 120;
const EXT_MAX = 20;
const ID_OK = /^[A-Za-z0-9_-]{1,64}$/;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// 文件名净化：去路径分隔与控制字符、去首尾空白点（Windows 口径）、≤120 字符且保留扩展名。
export function sanitizeName(raw) {
  if (typeof raw !== 'string' || !raw.trim()) fail(400, '附件名不能为空');
  let base = raw.toWellFormed().replace(/[\\/<>:"|?*]+/g, '_').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  base = base.replace(/^[\s.]+/, '').replace(/[\s.]+$/, '');
  if (!base) fail(400, '附件名不能为空');
  let ext = '';
  const dot = base.lastIndexOf('.');
  if (dot > 0 && base.length - dot <= EXT_MAX) ext = base.slice(dot);
  // 预留 UUID 前缀，中文长文件名也不能超出文件系统单段的字节限制。
  let body = '';
  for (const symbol of ext ? base.slice(0, dot) : base) {
    if ((body + symbol + ext).length > NAME_MAX || Buffer.byteLength(body + symbol + ext) > 218) break;
    body += symbol;
  }
  return ((body || 'attachment') + ext).trimEnd().replace(/[. ]+$/g, '');
}

// 暂存：正文按 stagedId 落 attachments/.staging/，文件名只进记档不上盘（盘上无用户可控名）。
export function stage(dataDir, botId, name, bytes) {
  if (typeof dataDir !== 'string' || !dataDir) fail(500, '需要数据目录');
  if (typeof botId !== 'string' || !ID_OK.test(botId)) fail(400, '岗位编号无效');
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) fail(400, '附件内容为空');
  if (bytes.byteLength > ATTACHMENT_MAX) fail(413, '附件超过 20MiB 上限，未暂存');
  const safe = sanitizeName(name);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const stagedId = randomUUID();
  const dir = join(dataDir, 'attachments', '.staging');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, stagedId), bytes, { flag: 'wx', mode: 0o600 });
  writeFileSync(join(dir, stagedId + '.json'), JSON.stringify({ name: safe, sha256, bytes: bytes.byteLength, botId, stagedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
  return { stagedId, bytes: bytes.byteLength, sha256, name: safe };
}

// 提交：暂存正文移入 attachments/<ticketId>/，返回挂到消息上的元信息（path 相对 attachments/）。
export function commit(dataDir, stagedId, ticketId) {
  if (typeof stagedId !== 'string' || !ID_OK.test(stagedId)) fail(400, '暂存编号无效');
  if (typeof ticketId !== 'string' || !ID_OK.test(ticketId)) fail(400, '工单编号无效');
  const root = join(dataDir, 'attachments');
  const from = join(root, '.staging', stagedId);
  let meta;
  try { meta = JSON.parse(readFileSync(from + '.json', 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') fail(404, '暂存件不存在或已提交'); throw e; }
  const st = lstatSync(from);
  if (!st.isFile() || st.isSymbolicLink()) fail(400, '暂存件不是普通文件');
  const dir = join(root, ticketId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const finalName = stagedId + '-' + sanitizeName(meta.name);
  renameSync(from, join(dir, finalName));
  unlinkSync(from + '.json');
  return { path: ticketId + '/' + finalName, sha256: meta.sha256, name: meta.name, bytes: meta.bytes };
}

// 下载端点的路径解析：与 server.mjs 产物下载同一套安全口径——单段相对路径规则 →
// 附件目录本身非链接且不重定向 → 最终普通文件且非链接、nlink=1。找不到 404，越界 400。
export function resolveAttachmentPath(dataDir, ticketId, name) {
  if (typeof ticketId !== 'string' || !ID_OK.test(ticketId)) fail(400, '工单编号无效');
  if (typeof name !== 'string' || name.includes('/') || name.includes('\\') || name.length > 160 ||
      !/^[-\p{L}\p{N}_]/u.test(name) || /[<>:"|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name) || /[ .]$/.test(name) ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) fail(400, '附件名包含不允许的字符');
  const root = join(dataDir, 'attachments', ticketId);
  let rootSt;
  try { rootSt = lstatSync(root); } catch (e) {
    if (e.code === 'ENOENT') fail(404, '附件不存在');
    throw e;
  }
  if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) fail(400, '附件目录无效');
  const base = realpathSync(root);
  if (resolve(base) !== resolve(root)) fail(400, '附件目录不可重定向');
  const full = join(base, name);
  if (!full.startsWith(base + sep)) fail(400, '范围外路径');
  let st;
  try { st = lstatSync(full); } catch (e) {
    if (e.code === 'ENOENT') fail(404, '附件不存在');
    throw e;
  }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) fail(400, '只允许下载非链接的普通附件');
  return { absolute: full, size: st.size, dev: st.dev, ino: st.ino, name };
}

// O_NOFOLLOW 打开并回比 dev/ino/nlink（防解析与打开之间被换），分块回写；错误如实上抛，不吞。
export async function streamAttachment(res, file, disposition, maxBytes = 64 * 1024 * 1024) {
  const handle = await open(file.absolute, F.O_RDONLY | (F.O_NOFOLLOW ?? 0) | (F.O_NONBLOCK ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== file.dev || opened.ino !== file.ino)
      fail(400, '文件已变化，未下载');
    if (opened.size > maxBytes) fail(400, '文件超过 64MiB 上限，未提供下载');
    res.writeHead(200, { 'content-type':'application/octet-stream', 'content-disposition':disposition,
      'content-length': opened.size });
    if (!opened.size) return res.end();
    await pipeline(handle.createReadStream({end:opened.size-1,autoClose:false}),res);
  } finally { await handle.close(); }
}
