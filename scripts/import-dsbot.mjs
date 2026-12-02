// DS Bot → 胖蹲搬家工具（A14）。源位置矩阵与源文件格式按已核矩阵实现；本文件全部自写。
//
// 用法：
//   node scripts/import-dsbot.mjs [--source <DS-Bot 数据目录>] [--data <胖撂数据目录>] [--report <报告.json>]
//       默认 dry-run：只读解析两侧，产出冲突报告 JSON，不写目标任何数据。
//   node scripts/import-dsbot.mjs --resolve <报告.json> [--data <胖撂数据目录>]
//       二跑执行：只写入无冲突项；任何冲突一律不覆盖现有数据，留人工处理。
//
// 源位置探测矩阵（依次找第一个含 bot/state.json 且至少一位 Bot 的目录）：
//   1. 环境变量 DS_BOT_HOME
//   2. ~/.ds-bot
//   3. Electron 用户目录 %APPDATA%/DS Bot/locations.json 里的 dataDir
//   4. DSH 家目录 ~/.dsh（bot/ 与 sessions/ 直接在 ~/.dsh 下）
//
// 映射：bots→合并进 crewbot-bots.json（id 冲突留人）；rooms/messages→pangdun.sqlite
// （群→rooms，每条群发言→一张 source='dsbot' 的已完成 chat 工单+一条消息）；
// 记忆→crew_memory（bot 侧→preference、team 侧→project_fact；需 CREWBOT_MEMORY_KEY，
// 无 key 只记未导入清单、不落明文）；定时任务按 state.json 可识别字段（schedules[]）
// 导入为停用的 crew_routines，识别不到的列入「未找到」。sessions/ 与 journal.jsonl
// 只读清点不映射。
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { brotliCompressSync } from 'node:zlib';
import { lstat, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openLedger } from '../src/ledger.mjs';

const REPORT_FORMAT = 'dsbot-import-report-v1';
const BOT_ID = /^[a-z][a-z0-9_-]{0,39}$/;
const MESSAGE_LIMIT = 16_000;   // 与 src/core.mjs LIMITS.text 对齐
const MEMORY_TEXT_LIMIT = 12_000; // 与 src/crew/memory.mjs MAX_TEXT 对齐
const META = /\s*\[([A-Za-z][\w-]*:[^\];]*(?:;\s*[A-Za-z][\w-]*:[^\];]*)*)\]\s*$/u;
const RRULE_MINUTES = { HOURLY: 60, DAILY: 1440, WEEKLY: 10080 };
const hex = s => createHash('sha256').update(s).digest('hex');
const nowIso = () => new Date().toISOString();
const fail = message => { throw new Error(message); };

// ---------- 源侧只读解析 ----------

async function readTeam(dir) {
  let raw;
  try { raw = await readFile(join(dir, 'bot', 'state.json'), 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  let state;
  try { state = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { return null; }
  if (!state || typeof state !== 'object' || !state.bots || typeof state.bots !== 'object' ||
      !Object.keys(state.bots).length) return null;
  return { root: resolve(dir), state };
}

export async function detectSource({ env = process.env, home } = {}) {
  home ??= osHomedir();
  const candidates = [];
  if (typeof env.DS_BOT_HOME === 'string' && env.DS_BOT_HOME.trim()) candidates.push(['DS_BOT_HOME', env.DS_BOT_HOME.trim()]);
  candidates.push(['~/.ds-bot', join(home, '.ds-bot')]);
  if (typeof env.APPDATA === 'string' && env.APPDATA.trim()) candidates.push(['locations.json', join(env.APPDATA, 'DS Bot', 'locations.json')]);
  candidates.push(['~/.dsh', join(home, '.dsh')]);
  for (const [via, at] of candidates) {
    let dir = at;
    if (via === 'locations.json') {
      try { dir = JSON.parse(await readFile(at, 'utf8'))?.dataDir; } catch { continue; }
      if (typeof dir !== 'string' || !dir.trim()) continue;
      dir = dir.trim();
    }
    const team = await readTeam(dir);
    if (team) return { root: team.root, state: team.state, via };
  }
  return null;
}

async function readLedger(root) {
  // bot/ledger/group-<roomId>.jsonl：每群一个只追加文件，一行一条记录，最旧在前。
  const dir = join(root, 'bot', 'ledger');
  let names;
  try { names = await readdir(dir); }
  catch (e) { if (e.code === 'ENOENT') return new Map(); throw e; }
  const books = new Map();
  for (const name of names) {
    if (!name.startsWith('group-') || !name.endsWith('.jsonl')) continue;
    const roomId = name.slice('group-'.length, -'.jsonl'.length);
    const raw = await readFile(join(dir, name), 'utf8');
    const records = []; let torn = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); if (r && typeof r === 'object') records.push(r); } catch { torn++; }
    }
    books.set(roomId, { file: 'bot/ledger/' + name, records, torn });
  }
  return books;
}

async function readSessions(root) {
  // sessions/<group>/<sessionId>/*.jsonl：DS Bot 的会话日志。只清点不映射：
  // Bot 私聊与任务历史没有直接落点，留在原会话目录。
  const dir = join(root, 'sessions');
  let groups;
  try { groups = await readdir(dir, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return { files: 0, lines: 0 }; throw e; }
  let files = 0, lines = 0;
  for (const g of groups) {
    if (!g.isDirectory()) continue;
    let ids;
    try { ids = await readdir(join(dir, g.name), { withFileTypes: true }); } catch { continue; }
    for (const s of ids) {
      if (!s.isDirectory()) continue;
      let logs;
      try { logs = await readdir(join(dir, g.name, s.name)); } catch { continue; }
      for (const log of logs) {
        if (!log.endsWith('.jsonl')) continue;
        files++;
        const raw = await readFile(join(dir, g.name, s.name, log), 'utf8');
        lines += raw.split('\n').filter(x => x.trim()).length;
      }
    }
  }
  return { files, lines };
}

function splitEntryLine(line) {
  // 记忆条目：一行一条「- 内容 [source: …; added: …]」；[[主题]] 索引行不是条目。
  const bullet = /^-\s+(.+)$/u.exec(line.trim());
  if (!bullet) return null;
  const metaMatch = META.exec(bullet[1]);
  const meta = {};
  if (metaMatch) {
    for (const pair of metaMatch[1].split(';')) {
      const i = pair.indexOf(':');
      if (i > 0) meta[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
    }
  }
  const text = (metaMatch ? bullet[1].slice(0, metaMatch.index) : bullet[1]).trim();
  if (!text || /^\[\[.*\]\]$/u.test(text)) return null;
  return { text, meta };
}

async function readMemoryTree(root) {
  const base = join(root, 'bot', 'memory');
  const scopes = [];
  let top;
  try { top = await readdir(base, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return { scopes, journalLines: 0 }; throw e; }
  for (const ent of top) {
    if (!ent.isDirectory() || ['snapshots', 'summaries', 'archive'].includes(ent.name)) continue;
    if (ent.name === 'bots' || ent.name === 'groups') {
      let subs;
      try { subs = await readdir(join(base, ent.name), { withFileTypes: true }); } catch { continue; }
      for (const s of subs) {
        if (s.isDirectory()) scopes.push({ kind: ent.name === 'bots' ? 'bot' : 'group', id: s.name, dir: join(base, ent.name, s.name) });
      }
    } else scopes.push({ kind: 'team', id: ent.name, dir: join(base, ent.name) });
  }
  const walkMd = async (dir, rel, each) => {
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, ent.name), relPath = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) await walkMd(path, relPath, each);
      else if (ent.name.endsWith('.md')) each(relPath, await readFile(path, 'utf8'));
    }
  };
  for (const scope of scopes) {
    scope.entries = [];
    await walkMd(scope.dir, '', (rel, raw) => {
      raw.split('\n').forEach((line, i) => {
        const entry = splitEntryLine(line);
        if (entry) scope.entries.push({ file: 'bot/memory/' + (scope.kind === 'bot' ? 'bots/' : scope.kind === 'group' ? 'groups/' : '') + scope.id + '/' + rel, line: i + 1, ...entry });
      });
    });
  }
  let journalLines = 0;
  try { journalLines = (await readFile(join(base, 'journal.jsonl'), 'utf8')).split('\n').filter(x => x.trim()).length; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  return { scopes, journalLines };
}

// state.json 里可识别的定时任务字段：schedules[]（团队级）或 bot.schedules[]（岗位级），
// 条目须有 title、prompt/goal、kind='rrule' 且 FREQ∈{HOURLY,DAILY,WEEKLY}（可带 INTERVAL=n）、
// bot/botId 指向某位 Bot。其余形态识别不到，列入「未找到」。
function recognizeSchedules(state, idMap) {
  const raw = [
    ...(Array.isArray(state.schedules) ? state.schedules : []),
    ...Object.values(state.bots ?? {}).flatMap(b => Array.isArray(b?.schedules) ? b.schedules : []),
  ];
  const found = [], notFound = [];
  if (!raw.length) {
    notFound.push({ type: 'schedule', ref: 'state.json', reason: '未找到可识别的定时任务字段（schedules[]/bot.schedules[] 均不存在）' });
    return { found, notFound };
  }
  raw.forEach((s, i) => {
    const ref = 'schedules#' + i;
    const title = typeof s?.title === 'string' ? s.title.trim() : '';
    const goal = [s?.prompt, s?.goal, s?.text].find(v => typeof v === 'string' && v.trim());
    const botRaw = s?.bot ?? s?.botId;
    const bot = botRaw != null ? (idMap.get(String(botRaw)) ?? (BOT_ID.test(String(botRaw)) ? String(botRaw) : null)) : null;
    let minutes = null, why = null;
    if (s?.kind === 'rrule' && typeof s?.rrule === 'string') {
      const freq = /FREQ=(HOURLY|DAILY|WEEKLY)/u.exec(s.rrule);
      const interval = /INTERVAL=(\d+)/u.exec(s.rrule);
      if (freq) minutes = RRULE_MINUTES[freq[1]] * (interval ? Math.max(1, Number(interval[1])) : 1);
    }
    if (!title) why = '缺 title';
    else if (!goal) why = '缺可识别的任务内容（prompt/goal）';
    else if (!minutes) why = '周期字段不可识别（只认 rrule 的 HOURLY/DAILY/WEEKLY[;INTERVAL=n]）';
    else if (minutes < 15 || minutes > 10080) why = '周期超出胖蹲例程允许的 15–10080 分钟';
    else if (!bot) why = '对应岗位编号无法落到目标岗位清单';
    if (why) notFound.push({ type: 'schedule', ref, reason: why });
    else found.push({ ref, origId: String(s.id ?? 'schedule-' + i), bot, title: title.slice(0, 120), goal: goal.trim().slice(0, 4000), intervalMinutes: minutes });
  });
  return { found, notFound };
}

// ---------- 目标侧 ----------

function sanitizeBotId(raw) {
  let s = String(raw ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/-+/gu, '-').replace(/^-+/u, '');
  if (s && !/^[a-z]/u.test(s)) s = 'b-' + s;
  s = s.slice(0, 40).replace(/-+$/u, '');
  return s || null;
}

async function readRoster(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.bots) &&
        Number.isInteger(parsed.revision) && parsed.revision >= 1) {
      return { revision: parsed.revision, bots: parsed.bots };
    }
    return { invalid: true };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (e instanceof SyntaxError) return { invalid: true };
    throw e;
  }
}

function memoryKeyBytes(keyText) {
  // 与 src/crew/memory.mjs openKey 同一口径。
  if (typeof keyText !== 'string' || !/^[\w-]{43}$/u.test(keyText)) fail('CREWBOT_MEMORY_KEY 需要 32 字节 base64url 随机值');
  const k = Buffer.from(keyText, 'base64url');
  if (k.length !== 32 || k.toString('base64url') !== keyText) fail('CREWBOT_MEMORY_KEY 格式无效');
  return k;
}

function sealMemory(keyText, row) {
  // 与 src/crew/memory.mjs openMemory.add 的封条格式一致（AAD=[id,bot,kind,ts,model,source]，
  // model=0 即不授权发给模型）。复制而非复用，是因为导入需要确定性 id 以便重跑可检出重复；
  // 该文件若改封条格式，这里必须同步。
  const nonce = randomBytes(12);
  const iv = createCipheriv('aes-256-gcm', memoryKeyBytes(keyText), nonce);
  iv.setAAD(Buffer.from(JSON.stringify([row.id, row.bot, row.kind, row.ts, row.model, row.source]), 'utf8'));
  const packed = brotliCompressSync(Buffer.from(JSON.stringify({ text: row.text, source: row.source }), 'utf8'));
  const cipher = Buffer.concat([iv.update(packed), iv.final()]).toString('base64url');
  return {
    nonce: nonce.toString('base64url'),
    tag: iv.getAuthTag().toString('base64url'),
    cipher,
  };
}

function ownerAlive(db) {
  let owner = null;
  try { owner = db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get(); }
  catch (e) { if (!/no such table/.test(e.message)) throw e; }
  if (!owner) return false;
  try { process.kill(owner.pid, 0); return true; }
  catch (e) { return e?.code !== 'ESRCH'; } // 权限错误不能证明不存在，保守按存活处理
}

async function buildPlan({ root, state, targetDir, memoryKey, db }) {
  const rosterPath = join(targetDir, 'crewbot-bots.json');
  const roster = await readRoster(rosterPath);
  const existingBots = roster && !roster.invalid ? roster.bots.filter(b => b && typeof b === 'object') : [];
  const tables = new Set(db ? db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name) : []);
  const has = t => tables.has(t);
  const exists = (sql, ...params) => !!db.prepare(sql).get(...params);

  const conflicts = [], notImported = [], notFound = [], notes = [];
  const idMap = new Map(), incomingBots = [];
  const rosterIds = new Set(existingBots.map(b => b.id));

  if (roster?.invalid) conflicts.push({
    type: 'roster', key: 'crewbot-bots.json',
    existing: '现有 crewbot-bots.json 不是可解析的 {revision,bots} 格式',
    incoming: null,
    suggestion: '先人工修复或移走现有 crewbot-bots.json，再重跑导入；本次不改这个文件。',
  });

  // 1) bots → crewbot-bots.json（合并；id 冲突留人）
  for (const [origId, bot] of Object.entries(state.bots ?? {})) {
    const id = sanitizeBotId(origId);
    if (!id || !BOT_ID.test(id)) {
      notImported.push({ type: 'bot', ref: origId, reason: '岗位编号无法映射为胖蹲岗位编号' });
      idMap.set(origId, null);
      continue;
    }
    idMap.set(origId, id);
    if (rosterIds.has(id)) continue; // 冲突统一在下面按 id 汇总，避免重复条目
    const name = (typeof bot?.name === 'string' && bot.name.trim() ? bot.name.trim() : id).slice(0, 64);
    const roleRaw = [bot?.role, bot?.instructions].find(v => typeof v === 'string' && v.trim()) ?? '';
    const model = typeof bot?.model === 'string' && bot.model.trim() && bot.model.length <= 120 ? bot.model.trim() : null;
    incomingBots.push({ id, name, role: roleRaw.slice(0, 2400), backend: 'api', ...(model ? { model } : {}) });
    rosterIds.add(id);
  }
  for (const [origId] of Object.entries(state.bots ?? {})) {
    const id = idMap.get(origId);
    if (id && existingBots.some(b => b.id === id)) conflicts.push({
      type: 'bot_id', key: id,
      existing: existingBots.find(b => b.id === id),
      incoming: { id, ...(state.bots[origId]?.name ? { name: String(state.bots[origId].name).slice(0, 64) } : {}) },
      suggestion: '两边同名岗位：确认保留现有配置即无需处理；要换成 DS Bot 版本请改名后导入。现有配置不会被覆盖。',
    });
  }
  if (incomingBots.some(b => !b.role)) notes.push('至少一位导入岗位没有简介（role）；DS Bot 的 API 密钥也不随迁，启动前请在岗位配置里补 baseUrl/keyEnv。');

  // 2) rooms/messages → pangdun.sqlite（rooms 无 source 列，用 group:dsbot- 前缀标记；
  //    每条群发言落一张 source='dsbot' 的已完成 chat 工单，消息挂其下。）
  const books = await readLedger(root);
  const roomsPlan = [], messagesPlan = [];
  let truncated = 0;
  const roomIds = new Set(Object.keys(state.rooms ?? {}));
  for (const [origId, room] of Object.entries(state.rooms ?? {})) {
    const roomId = 'group:dsbot-' + hex('room:' + origId).slice(0, 16);
    const members = [...new Set((Array.isArray(room?.members) ? room.members : [])
      .map(id => idMap.get(String(id))).filter(id => id && rosterIds.has(id)))];
    const name = (typeof room?.name === 'string' && room.name.trim() ? room.name.trim() : origId).slice(0, 100);
    if (has('rooms') && exists('SELECT 1 FROM rooms WHERE id=?', roomId)) {
      conflicts.push({
        type: 'room', key: roomId,
        existing: db.prepare('SELECT id,name,kind FROM rooms WHERE id=?').get(roomId),
        incoming: { id: roomId, name, members },
        suggestion: '同编号会话已存在（多为重复导入）；现有会话保留，本次跳过该群及其历史发言。',
      });
      continue;
    }
    roomsPlan.push({ id: roomId, name, members, origId });
    const book = books.get(origId);
    const records = book ? book.records : (Array.isArray(room?.lines) ? room.lines : []);
    if (book?.torn) notes.push(book.file + ' 有 ' + book.torn + ' 行残缺记录无法解析，已跳过。');
    if (!book && records.length) notes.push('群「' + origId + '」没有 ledger 文件，改用 state.json 里保留的最近发言。');
    for (const [idx, r] of records.entries()) {
      if (r?.event || typeof r?.text !== 'string' || !r.text.trim()) continue;
      const seq = Number.isInteger(r.seq) ? r.seq : idx;
      const key = origId + ':' + seq;
      const ticketId = 'dsbot-' + hex('ticket:' + key).slice(0, 24);
      const requestId = 'dsbot:' + hex('req:' + key).slice(0, 40);
      const messageId = 'dsbot-' + hex('msg:' + key).slice(0, 24);
      const role = r.botId != null ? 'assistant' : 'user';
      const botId = role === 'assistant'
        ? (idMap.get(String(r.botId)) ?? String(r.botId).slice(0, 40))
        : (members[0] ?? 'dsbot');
      const createdAt = Number.isFinite(r.time) ? new Date(r.time).toISOString() : nowIso();
      if (has('tickets') && (exists('SELECT 1 FROM tickets WHERE id=? OR request_id=?', ticketId, requestId) ||
          has('messages') && exists('SELECT 1 FROM messages WHERE id=?', messageId))) {
        conflicts.push({
          type: 'message', key,
          existing: db.prepare('SELECT id,goal,state FROM tickets WHERE id=?').get(ticketId) ?? null,
          incoming: { id: ticketId, roomId, botId, role, createdAt },
          suggestion: '同源发言已导入过（多为重复执行）；现有记录保留，本次跳过。',
        });
        continue;
      }
      const text = r.text.length > MESSAGE_LIMIT ? (truncated++, r.text.slice(0, MESSAGE_LIMIT)) : r.text;
      messagesPlan.push({ ticketId, requestId, messageId, roomId, botId, role, text, createdAt, ref: key });
    }
  }
  for (const [roomId, book] of books) {
    if (!roomIds.has(roomId)) notImported.push({ type: 'ledger', ref: book.file, reason: 'state.json 里没有对应的群，归属不明，不导入' });
  }
  if (truncated) notes.push(truncated + ' 条导入发言超过 16000 字，已截断（与胖蹲消息上限一致）。');
  if (messagesPlan.length) notes.push('导入历史的 user 行工单以群第一位成员为登记岗位，仅为满足工单账的岗位字段；这些工单一律已完成状态，不会被续跑。');

  // 3) 记忆 → crew_memory
  const memTree = await readMemoryTree(root);
  const memoryPlan = [];
  const kindOfScope = { bot: 'preference', team: 'project_fact' };
  notes.push('记忆 kind 映射：bot 侧条目→preference，team 侧条目→project_fact；DS Bot 数据没有 routine 类记忆来源，crew_memory 的 routine kind 保持给本机使用。群共享记忆暂无独立落点，不导入。');
  let keyError = null;
  if (memoryKey) { try { memoryKeyBytes(memoryKey); } catch (e) { keyError = e.message; } }
  if (!memoryKey || keyError) {
    const total = memTree.scopes.reduce((n, s) => n + s.entries.length, 0);
    if (total || memTree.scopes.length) {
      notImported.push({
        type: 'memory', ref: 'bot/memory（' + total + ' 条）',
        reason: keyError ? 'CREWBOT_MEMORY_KEY 无效（' + keyError + '）；记忆不入库，报告不落明文' :
          '未配置 CREWBOT_MEMORY_KEY；记忆不入库，报告不落明文',
      });
    }
  } else {
    const teamBot = existingBots[0]?.id ?? incomingBots[0]?.id ?? null;
    for (const scope of memTree.scopes) {
      if (scope.kind === 'group') {
        if (scope.entries.length) notImported.push({ type: 'memory', ref: scope.entries[0].file.split('/').slice(0, 3).join('/') + '/…', reason: '群共享记忆暂无独立落点，未导入' });
        continue;
      }
      const bot = scope.kind === 'bot' ? (idMap.get(scope.id) ?? (BOT_ID.test(scope.id) ? scope.id : null)) : teamBot;
      if (!bot) {
        notImported.push({ type: 'memory', ref: scope.entries[0]?.file ?? 'bot/memory/' + scope.id, reason: '找不到可归属的目标岗位' });
        continue;
      }
      scope.entries.forEach((e, i) => {
        const ref = e.file + ':' + e.line;
        if (e.text.length > MEMORY_TEXT_LIMIT) {
          notImported.push({ type: 'memory', ref, reason: '条目超过 12000 字上限' });
          return;
        }
        const id = 'dsmem-' + hex('mem:' + bot + '|' + e.text).slice(0, 32);
        if (has('crew_memory') && exists('SELECT 1 FROM crew_memory WHERE id=?', id)) {
          conflicts.push({
            type: 'memory', key: id,
            existing: db.prepare('SELECT bot,kind FROM crew_memory WHERE id=?').get(id),
            incoming: { bot, kind: kindOfScope[scope.kind], ref },
            suggestion: '同内容记忆已存在（多为重复导入）；保留现有，本次跳过。',
          });
          return;
        }
        const source = ('DS Bot 迁移：' + e.file + ':' + e.line + (e.meta.source ? '（原注：' + e.meta.source + '）' : '')).slice(0, 600);
        memoryPlan.push({ id, bot, kind: kindOfScope[scope.kind], text: e.text, source, ref });
      });
    }
  }
  if (memTree.journalLines) notes.push('memory/journal.jsonl 共 ' + memTree.journalLines + ' 行变更记录：只作清点，条目以当前 MEMORY.md/主题文件为准。');

  // 4) 定时任务 → crew_routines（一律停用导入）
  const { found: schedRaw, notFound: scheduleNotFound } = recognizeSchedules(state, idMap);
  notFound.push(...scheduleNotFound);
  const schedulesPlan = [];
  for (const s of schedRaw) {
    if (!rosterIds.has(s.bot)) {
      notFound.push({ type: 'schedule', ref: s.ref, reason: '对应岗位不在目标岗位清单内' });
      continue;
    }
    const request = 'dsbot-schedule:' + hex('sched:' + s.origId).slice(0, 32);
    if (has('crew_routines') && exists('SELECT 1 FROM crew_routines WHERE request=?', request)) {
      conflicts.push({
        type: 'schedule', key: request,
        existing: db.prepare('SELECT request,title,bot FROM crew_routines WHERE request=?').get(request),
        incoming: { request, title: s.title, bot: s.bot, intervalMinutes: s.intervalMinutes },
        suggestion: '同源例程已存在（多为重复导入）；保留现有，本次跳过。',
      });
      continue;
    }
    schedulesPlan.push({ ...s, request });
  }

  // 5) 其他源数据：只清点
  const sessions = await readSessions(root);
  if (sessions.files) notes.push('sessions/ 共 ' + sessions.files + ' 个会话日志（' + sessions.lines + ' 行）：Bot 私聊与任务历史留在 DS Bot 会话目录，不迁移。');
  const agentCount = Object.keys(state.agents ?? {}).length;
  const prefCount = Object.keys(state.prefs ?? {}).length;
  if (agentCount || prefCount) notes.push('state.json 的 agents（' + agentCount + '）/prefs（' + prefCount + '）只清点不映射。');
  try { await readFile(join(root, 'bot', 'state.lock')); notes.push('源目录有 bot/state.lock：DS Bot 可能仍在运行；建议先退出 DS Bot 再执行导入，避免读到写了一半的状态。'); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (db && ownerAlive(db)) fail('胖蹲服务仍在运行（runtime_owner 有存活进程）；先停服再导入。');

  return {
    rosterPath,
    roster, existingBots, incomingBots,
    roomsPlan, messagesPlan, truncated, memoryPlan, schedulesPlan,
    conflicts, notImported, notFound, notes, sessions, memTree,
  };
}

function summarize(p) {
  return {
    bots: p.incomingBots.length, rooms: p.roomsPlan.length, messages: p.messagesPlan.length,
    memory: p.memoryPlan.length, schedules: p.schedulesPlan.length,
    truncatedMessages: p.truncated, conflicts: p.conflicts.length,
    notImported: p.notImported.length, notFound: p.notFound.length,
  };
}

function reportOf({ phase, source, targetDir, plan, executed }) {
  return {
    format: REPORT_FORMAT, phase, createdAt: nowIso(),
    source: { root: source.root, via: source.via ?? null },
    target: { dataDir: resolve(targetDir), dbPath: join(targetDir, 'pangdun.sqlite'), rosterPath: plan.rosterPath },
    sourceReadonly: true,
    summary: { ...summarize(plan), ...(executed ?? {}) },
    plan: {
      bots: plan.incomingBots,
      rooms: plan.roomsPlan,
      messages: plan.messagesPlan.map(m => ({ ref: m.ref, id: m.ticketId, roomId: m.roomId, botId: m.botId, role: m.role, createdAt: m.createdAt })),
      memory: plan.memoryPlan.map(m => ({ id: m.id, bot: m.bot, kind: m.kind, ref: m.ref })),
      schedules: plan.schedulesPlan.map(s => ({ request: s.request, bot: s.bot, title: s.title, intervalMinutes: s.intervalMinutes })),
    },
    conflicts: plan.conflicts,
    notImported: plan.notImported,
    notFound: plan.notFound,
    notes: plan.notes,
  };
}

async function runDry({ source, targetDir, memoryKey, reportPath }) {
  const dbPath = join(targetDir, 'pangdun.sqlite');
  let db = null;
  try {
    await lstat(dbPath); // 只读打开：目标还不存在时按空目标规划，绝不建库
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  try {
    const plan = await buildPlan({ root: source.root, state: source.state, targetDir, memoryKey, db });
    const report = reportOf({ phase: 'dry-run', source, targetDir, plan });
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ phase: 'dry-run', report: resolve(reportPath), summary: report.summary }, null, 2));
  } finally { db?.close(); }
}

async function runResolve({ source, targetDir, memoryKey, reportPath }) {
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  const dbPath = await openLedger({ dataDir: targetDir });
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  try {
    if (ownerAlive(db)) fail('胖蹲服务仍在运行（runtime_owner 有存活进程）；先停服再导入。');
    const plan = await buildPlan({ root: source.root, state: source.state, targetDir, memoryKey, db });
    const executed = { bots: 0, rooms: 0, messages: 0, memory: 0, schedules: 0 };
    const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
    const stamp = nowIso();
    if (plan.roomsPlan.length || plan.messagesPlan.length) {
      tx(() => {
        const putRoom = db.prepare("INSERT INTO rooms(id,name,kind,members,updated_at) VALUES (?,?,'group',?,?)");
        const putTicket = db.prepare("INSERT INTO tickets(id,request_id,kind,bot_id,room_id,goal,state,source,created_at,updated_at) VALUES (?,?,'chat',?,?,?,?,?,?,?)");
        const putMessage = db.prepare('INSERT INTO messages(id,room_id,bot_id,role,text,created_at,task_id) VALUES (?,?,?,?,?,?,?)');
        for (const room of plan.roomsPlan) {
          putRoom.run(room.id, room.name, JSON.stringify(room.members), stamp);
          executed.rooms++;
        }
        for (const m of plan.messagesPlan) {
          putTicket.run(m.ticketId, m.requestId, m.botId, m.roomId, m.text, 'completed', 'dsbot', stamp, stamp);
          putMessage.run(m.messageId, m.roomId, m.role === 'assistant' ? m.botId : null, m.role, m.text, m.createdAt, m.ticketId);
          executed.messages++;
        }
      });
    }
    if (plan.memoryPlan.length) {
      const putMem = db.prepare('INSERT INTO crew_memory(id,bot,kind,ts,model,source,nonce,tag,cipher) VALUES (?,?,?,?,?,?,?,?,?)');
      for (const row of plan.memoryPlan) {
        try {
          const ts = nowIso();
          const sealed = sealMemory(memoryKey, { ...row, ts, model: 0 });
          putMem.run(row.id, row.bot, row.kind, ts, 0, row.source, sealed.nonce, sealed.tag, sealed.cipher);
          executed.memory++;
        } catch (e) {
          plan.notImported.push({ type: 'memory', ref: row.ref, reason: '写入失败：' + e.message });
        }
      }
    }
    if (plan.schedulesPlan.length) {
      tx(() => {
        const botById = new Map([...plan.existingBots, ...plan.incomingBots].map(b => [b.id, b]));
        const putRoutine = db.prepare("INSERT INTO crew_routines(id,request,bot,profile,title,goal,period,due,enabled,last_task,receipt) VALUES(?,?,?,?,?,?,?,?,0,NULL,'DS Bot 迁移，默认暂停')");
        for (const s of plan.schedulesPlan) {
          const bot = botById.get(s.bot);
          if (!bot) { plan.notFound.push({ type: 'schedule', ref: s.ref, reason: '对应岗位不在目标岗位清单内' }); continue; }
          putRoutine.run('dsbot-' + hex('routine:' + s.request).slice(0, 24), s.request, s.bot,
            hex(JSON.stringify(bot)), s.title, s.goal, s.intervalMinutes * 60000, Date.now() + s.intervalMinutes * 60000);
          executed.schedules++;
        }
      });
    }
    if (plan.incomingBots.length) {
      if (plan.roster?.invalid) {
        plan.conflicts.push({ type: 'roster', key: 'crewbot-bots.json', existing: '不可解析', incoming: plan.incomingBots.length + ' 个新岗位', suggestion: '先修复现有文件再重跑；本次未改。' });
      } else {
        const next = [...plan.existingBots, ...plan.incomingBots];
        const body = JSON.stringify({ revision: (plan.roster?.revision ?? 0) + 1, bots: next }, null, 2) + '\n';
        const tmp = plan.rosterPath + '.pending-dsbot-import';
        await writeFile(tmp, body, 'utf8');
        await rename(tmp, plan.rosterPath);
        executed.bots = plan.incomingBots.length;
      }
    }
    const report = reportOf({ phase: 'resolved', source, targetDir, plan, executed });
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify({ phase: 'resolved', report: resolve(reportPath), summary: report.summary }, null, 2));
  } finally { db.close(); }
}

// ---------- CLI ----------

const USAGE = '用法：node scripts/import-dsbot.mjs [--source <DS-Bot 数据目录>] [--data <胖撂数据目录>] [--report <报告.json>]\n' +
  '      node scripts/import-dsbot.mjs --resolve <报告.json> [--data <胖撂数据目录>]';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--resolve') out.resolve = argv[++i];
    else if (a === '--source') out.source = argv[++i];
    else if (a === '--data') out.data = argv[++i];
    else if (a === '--report') out.report = argv[++i];
    else fail('未知参数：' + a + '\n' + USAGE);
  }
  if (out.resolve && (out.dryRun || out.source !== undefined || out.report !== undefined)) {
    fail('--resolve 只接受报告路径与 --data\n' + USAGE);
  }
  return out;
}

if (process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.resolve) {
      const reportPath = resolve(args.resolve);
      const prior = JSON.parse(await readFile(reportPath, 'utf8'));
      if (prior?.format !== REPORT_FORMAT) fail('报告格式不明（' + reportPath + '）；请先用 dry-run 生成新的冲突报告');
      const dataDir = args.data ?? process.env.PANGDUN_DATA ?? prior.target?.dataDir;
      if (!dataDir) fail('缺少目标数据目录：用 --data 或环境变量 PANGDUN_DATA 指定\n' + USAGE);
      const team = await readTeam(args.source ?? prior.source?.root);
      if (!team) fail('DS Bot 数据目录不可用（缺 bot/state.json 或没有 Bot）：' + (args.source ?? prior.source?.root));
      await runResolve({ source: team, targetDir: dataDir, memoryKey: process.env.CREWBOT_MEMORY_KEY ?? null, reportPath });
    } else {
      const dataDir = args.data ?? process.env.PANGDUN_DATA;
      if (!dataDir) fail('缺少目标数据目录：用 --data 或环境变量 PANGDUN_DATA 指定\n' + USAGE);
      const source = args.source ? await readTeam(args.source) : await detectSource({ env: process.env });
      if (!source) fail(args.source
        ? '不是有效的 DS Bot 数据目录（缺 bot/state.json 或没有 Bot）：' + args.source
        : '未找到 DS Bot 数据目录。探测矩阵：DS_BOT_HOME → ~/.ds-bot → %APPDATA%/DS Bot/locations.json 的 dataDir → ~/.dsh；每处须有 bot/state.json 且至少一位 Bot。');
      const reportPath = resolve(args.report ?? 'dsbot-import-report.json');
      await runDry({ source, targetDir: dataDir, memoryKey: process.env.CREWBOT_MEMORY_KEY ?? null, reportPath });
    }
  } catch (e) {
    console.error('导入失败：' + (e?.message ?? e));
    process.exitCode = 1;
  }
}
