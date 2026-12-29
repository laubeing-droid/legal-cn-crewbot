import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { lstat, rename } from 'node:fs/promises';

// The one true database: every subsystem table lives in pangdun.sqlite.
export const LEDGER_FILE = 'pangdun.sqlite';
export const TICKET_STATES = Object.freeze(['queued', 'running', 'awaiting_approval', 'blocked', 'completed', 'failed']);
export const TICKET_KINDS = Object.freeze(['chat', 'work', 'analysis', 'routine', 'team']);
export const LINK_RELATIONS = Object.freeze(['followup', 'handoff', 'batch', 'previous', 'bot_followup']);
const artifactFlag = 'INTEGER NOT NULL DEFAULT 0 CHECK(require_artifact IN (0,1))';

// openCrew also supports opening the work ledger directly without openLedger.
export function ensureArtifactFlag(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('tickets') WHERE name='require_artifact'").get())
    db.exec('ALTER TABLE tickets ADD COLUMN require_artifact ' + artifactFlag);
}

export const TICKETS_DDL = `
CREATE TABLE IF NOT EXISTS tickets(
 id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
 kind TEXT NOT NULL CHECK(kind IN ('chat','work','analysis','routine','team')),
 bot_id TEXT NOT NULL, room_id TEXT, goal TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('queued','running','awaiting_approval','blocked','completed','failed')),
 block_reason TEXT, config_hash TEXT, plan TEXT, step INTEGER NOT NULL DEFAULT 0,
 items TEXT, pending TEXT, final TEXT, checkpoint TEXT, error TEXT,
 attempt INTEGER NOT NULL DEFAULT 0, recall TEXT, previous_response_id TEXT,
 worker TEXT, source TEXT, scope_hash TEXT, title TEXT, thread TEXT, artifact TEXT,
 pinned INTEGER, tags TEXT, archived INTEGER,
 require_artifact ${artifactFlag},
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ticket_room ON tickets(room_id);
CREATE INDEX IF NOT EXISTS ticket_state ON tickets(state);
CREATE INDEX IF NOT EXISTS ticket_thread ON tickets(thread);
CREATE UNIQUE INDEX IF NOT EXISTS ticket_receipt
 ON tickets(CASE WHEN json_valid(final) THEN json_extract(final,'$.messageId') ELSE NULL END) WHERE final IS NOT NULL;
CREATE TABLE IF NOT EXISTS ticket_links(
 from_id TEXT NOT NULL REFERENCES tickets(id), to_id TEXT NOT NULL REFERENCES tickets(id),
 relation TEXT NOT NULL CHECK(relation IN ('followup','handoff','batch','previous','bot_followup')),
 created_at TEXT NOT NULL, PRIMARY KEY(from_id,to_id,relation)
);
CREATE INDEX IF NOT EXISTS ticket_links_to ON ticket_links(to_id,relation);
`;

// Table ownership (W1 A2 定案): pangdun.sqlite is the only database.
// chat tasks   -> tickets(kind='chat');  messages stay, task_id -> tickets.
// crew jobs    -> tickets(kind='work'|'routine'|'team' by request_id prefix); crew_events chain rows move verbatim.
// analysis     -> tickets(kind='analysis'); one row per input step, chain links relation='followup'/'bot_followup'.
// approvals/standing_grants/message_outbox/app_events/chat_summaries are new ledger tables (A4/W2).
// crew_memory / crew_routines / crew_routine_runs / crew_team keep their names, same file.
export const LEDGER_DDL = TICKETS_DDL + `
CREATE TABLE IF NOT EXISTS work_deliveries(
 ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE, path TEXT NOT NULL,
 content TEXT NOT NULL, PRIMARY KEY(ticket_id,path)
);
CREATE TABLE IF NOT EXISTS runtime_owner(
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), pid INTEGER NOT NULL, nonce TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rooms(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('direct','group')),
 members TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS messages(
 id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), bot_id TEXT,
 role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL,
 created_at TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tickets(id),
 reply_to_id TEXT, is_fork INTEGER, attachments TEXT,
 UNIQUE(task_id, role)
);
CREATE INDEX IF NOT EXISTS message_room ON messages(room_id);
CREATE TABLE IF NOT EXISTS message_outbox(
 id TEXT PRIMARY KEY, room_id TEXT NOT NULL, from_bot TEXT NOT NULL,
 body_hash TEXT NOT NULL, nonce TEXT NOT NULL, task_id TEXT REFERENCES tickets(id),
 state TEXT NOT NULL CHECK(state IN ('queued','sent','acked','read')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS approvals(
 approval_id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id),
 arg_hash TEXT NOT NULL, action TEXT NOT NULL, effect TEXT NOT NULL,
 decision TEXT NOT NULL CHECK(decision IN ('pending','granted','denied')),
 reason TEXT, expires_at TEXT NOT NULL, revoked_at TEXT, used_at TEXT,
 created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS approval_ticket ON approvals(ticket_id);
CREATE TABLE IF NOT EXISTS standing_grants(
 id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, action TEXT NOT NULL,
 scope_hash TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS app_events(
 seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_summaries(
 id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL REFERENCES tickets(id), summary TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS crew_events(
 seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tickets(id), bot_id TEXT NOT NULL, time TEXT NOT NULL,
 event TEXT NOT NULL, payload TEXT NOT NULL, prev TEXT NOT NULL, hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS crew_events_task ON crew_events(task_id,seq);
CREATE TABLE IF NOT EXISTS crew_memory(
 id TEXT PRIMARY KEY, bot TEXT NOT NULL, kind TEXT NOT NULL, ts TEXT NOT NULL, model INTEGER NOT NULL,
 source TEXT NOT NULL, nonce TEXT NOT NULL, tag TEXT NOT NULL, cipher TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS crew_routines(
 id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, bot TEXT NOT NULL, profile TEXT NOT NULL,
 title TEXT NOT NULL, goal TEXT NOT NULL, period INTEGER NOT NULL, due INTEGER NOT NULL, enabled INTEGER NOT NULL,
 last_task TEXT, receipt TEXT
);
CREATE TABLE IF NOT EXISTS crew_routine_runs(
 id TEXT PRIMARY KEY, routine_id TEXT NOT NULL REFERENCES crew_routines(id),
 ticket_id TEXT REFERENCES tickets(id), due INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS crew_team(
 id TEXT PRIMARY KEY, request TEXT UNIQUE NOT NULL, room TEXT NOT NULL, membership TEXT NOT NULL,
 plan TEXT NOT NULL, state TEXT NOT NULL, step INTEGER NOT NULL, jobs TEXT NOT NULL, final TEXT, created TEXT NOT NULL
);
`;

const CHAT_STATE = { queued: 'queued', running: 'queued', stopping: 'queued', stopped: 'failed', failed: 'failed', interrupted: 'queued', complete: 'completed' };
const CHAT_NOTES = {
  stopped: '已停手：任务未执行或结果未知，人工核对后再续办。',
  interrupted: '服务曾中断；任务已自动重新排队续跑。',
};
const CREW_STATE = {
  queued: 'queued', running: 'running', stopping: 'running', awaiting_approval: 'awaiting_approval',
  completed: 'completed', blocked: 'blocked', interrupted: 'failed', stopped: 'failed', denied: 'failed',
};
const STEP_STATE = { queued: 'queued', running: 'running', completed: 'completed', interrupted: 'failed', blocked: 'blocked' };

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

const tx = (db, fn) => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

// Legacy analysis rows (one head ticket + queued inputs) become one analysis
// ticket row per input step, chained by followup/bot_followup links.
function importAnalysisSteps(db, heads, stepsOf, finalOf, now) {
  const insertStep = db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,goal,state,block_reason,error,items,checkpoint,artifact,worker,source,scope_hash,title,thread,created_at,updated_at)
    VALUES(?,?,'analysis',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const link = db.prepare('INSERT OR IGNORE INTO ticket_links(from_id,to_id,relation,created_at) VALUES(?,?,?,?)');
  for (const head of heads) {
    const steps = stepsOf(head);
    steps.forEach((step, index) => {
      const state = STEP_STATE[step.state] ?? 'failed';
      const input = JSON.parse(step.input);
      const goal = index === 0 ? head.title : head.title + '（' + (input.action ?? 'follow_up') + '）';
      insertStep.run(step.id, step.request, head.worker, goal, state, state === 'blocked' ? 'source_changed' : null,
        step.error, step.input, step.checkpoint, step.artifact ? head.id + '/' + step.artifact : null,
        head.worker, head.source, head.scope_hash, head.title, head.thread, step.created_at, step.created_at);
      if (index > 0) link.run(step.id, steps[index - 1].id, step.kind === 'file_changed' ? 'bot_followup' : 'followup', now);
    });
    const finalRow = finalOf(head);
    if (finalRow && steps[0]) db.prepare('UPDATE tickets SET final=? WHERE id=?').run(finalRow.payload, steps[0].id);
  }
}

// Idempotent legacy import. Old chat tables lived inside pangdun.sqlite; the
// crew and analysis subsystems lived in separate files that end up renamed
// *.imported (kept queryable). Row ids are preserved so messages, artifacts,
// crew_events hash chains and crew_memory AAD bindings stay valid.
function migrateLegacy(db, dataDir, now) {
  // The old analysis schema owned the table name `tickets`; move it aside and
  // materialize the unified tickets table before anything else.
  const legacyTicketsShape = hasTable(db, 'tickets') && !db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get('tickets', 'request_id');
  if (legacyTicketsShape) {
    tx(db, () => {
      db.exec('ALTER TABLE tickets RENAME TO tickets_legacy_v1');
      db.exec(TICKETS_DDL);
    });
  }
  db.exec(LEDGER_DDL);

  if (hasTable(db, 'tasks')) {
    tx(db, () => {
      const insert = db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,room_id,goal,state,error,attempt,items,checkpoint,final,created_at,updated_at)
        VALUES(?,?,'chat',?,?,?,?,?,?,?,?,?,?,?)`);
      for (const r of db.prepare('SELECT * FROM tasks ORDER BY rowid').all()) {
        const state = CHAT_STATE[r.status] ?? 'failed';
        // Unfinished chat work re-enters the queue (A1: chat reruns by default);
        // only a terminal state keeps its human-readable error.
        const error = state === 'queued' ? null : r.error ?? CHAT_NOTES[r.status] ?? null;
        insert.run(r.id, r.request_id, r.bot_id, r.room_id, r.text, state, error, r.attempt ?? 0,
          r.history, r.checkpoint, r.result, r.created_at, r.updated_at);
      }
      const link = db.prepare('INSERT OR IGNORE INTO ticket_links(from_id,to_id,relation,created_at) VALUES(?,?,?,?)');
      for (const h of db.prepare('SELECT * FROM handoffs').all()) link.run(h.target_id, h.source_id, 'handoff', now);
      for (const b of db.prepare('SELECT * FROM dispatch_batches').all()) {
        const members = JSON.parse(b.task_ids);
        members.forEach((taskId, index) => {
          if (index === 0) {
            // The first member carries the caller-visible request id from here on.
            db.prepare('UPDATE tickets SET request_id=? WHERE id=?').run(b.request_id, taskId);
          } else {
            const member = db.prepare('SELECT bot_id FROM tickets WHERE id=?').get(taskId);
            db.prepare('UPDATE tickets SET request_id=? WHERE id=?').run('batch:' + b.request_id + ':' + member.bot_id, taskId);
            link.run(taskId, members[0], 'batch', now);
          }
        });
      }
      // messages must repoint their foreign key at the unified tickets table
      // before the old tasks parent table can be dropped.
      db.exec(`CREATE TABLE messages_migrated(
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES rooms(id), bot_id TEXT,
        role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL,
        created_at TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tickets(id),
        UNIQUE(task_id, role)
      )`);
      db.exec('INSERT INTO messages_migrated SELECT id,room_id,bot_id,role,text,created_at,task_id FROM messages');
      db.exec('DROP TABLE messages; DROP TABLE dispatch_batches; DROP TABLE handoffs; DROP TABLE tasks;');
      db.exec('ALTER TABLE messages_migrated RENAME TO messages');
      db.exec('CREATE INDEX message_room ON messages(room_id)');
    });
  }

  if (hasTable(db, 'ticket_inputs')) {
    tx(db, () => {
      importAnalysisSteps(db,
        db.prepare('SELECT * FROM tickets_legacy_v1 ORDER BY rowid').all(),
        head => db.prepare('SELECT * FROM ticket_inputs WHERE ticket=? ORDER BY rowid').all(head.id),
        head => db.prepare('SELECT payload FROM ticket_finals WHERE ticket=?').get(head.id),
        now);
      db.exec('DROP TABLE ticket_finals; DROP TABLE ticket_inputs; DROP TABLE tickets_legacy_v1;');
    });
  }

  const importFile = async (legacyName, importer) => {
    const legacyPath = join(dataDir, legacyName);
    const importedPath = legacyPath + '.imported';
    let legacy;
    try {
      await lstat(legacyPath);
      legacy = new DatabaseSync(legacyPath, { readOnly: true });
    } catch (e) {
      if (e.code === 'ENOENT') return;
      throw e;
    }
    try { importer(legacy); } finally { legacy.close(); }
    for (const suffix of ['', '-wal', '-shm']) {
      await rename(legacyPath + suffix, importedPath + suffix).catch(e => {
        if (e.code !== 'ENOENT') throw e;
      });
    }
  };

  // Sequential on purpose: both importers write the same ledger file.
  return (async () => {
    await importFile('crewbot-work.sqlite', legacy => {
      tx(db, () => {
        const roomOf = id => legacy.prepare('SELECT room FROM crew_room_links WHERE task_id=?').get(id)?.room ?? null;
        const recallOf = id => legacy.prepare('SELECT note_ids FROM crew_recall_links WHERE task_id=?').get(id)?.note_ids ?? null;
        const insert = db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,room_id,goal,state,block_reason,config_hash,plan,step,items,pending,final,error,recall,previous_response_id,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        for (const r of legacy.prepare('SELECT * FROM crew_jobs ORDER BY rowid').all()) {
          const kind = r.request_id.startsWith('team:') ? 'team' : r.request_id.startsWith('routine:') ? 'routine' : 'work';
          insert.run(r.id, r.request_id, kind, r.bot_id, roomOf(r.id), r.goal, CREW_STATE[r.state] ?? 'failed',
            r.state === 'blocked' ? 'mutation_uncertain' : null, r.config_hash, r.plan, r.step, r.items, r.pending,
            r.final, r.error, recallOf(r.id), r.previous_response_id, r.created_at, r.updated_at);
        }
        const events = legacy.prepare('SELECT * FROM crew_events ORDER BY seq').all();
        const putEvent = db.prepare('INSERT INTO crew_events(seq,task_id,bot_id,time,event,payload,prev,hash) VALUES(?,?,?,?,?,?,?,?)');
        for (const e of events) putEvent.run(e.seq, e.task_id, e.bot_id, e.time, e.event, e.payload, e.prev, e.hash);
        const putMemory = db.prepare('INSERT INTO crew_memory(id,bot,kind,ts,model,source,nonce,tag,cipher) VALUES(?,?,?,?,?,?,?,?,?)');
        for (const m of legacy.prepare('SELECT * FROM crew_memory ORDER BY rowid').all()) putMemory.run(m.id, m.bot, m.kind, m.ts, m.model, m.source, m.nonce, m.tag, m.cipher);
        const putRoutine = db.prepare('INSERT INTO crew_routines(id,request,bot,profile,title,goal,period,due,enabled,last_task,receipt) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
        for (const r of legacy.prepare('SELECT * FROM crew_routines ORDER BY rowid').all()) putRoutine.run(r.id, r.request, r.bot, r.profile, r.title, r.goal, r.period, r.due, r.enabled, r.last_task, r.receipt);
        const putTeam = db.prepare('INSERT INTO crew_team(id,request,room,membership,plan,state,step,jobs,final,created) VALUES(?,?,?,?,?,?,?,?,?,?)');
        for (const t of legacy.prepare('SELECT * FROM crew_team ORDER BY rowid').all()) putTeam.run(t.id, t.request, t.room, t.membership, t.plan, t.state, t.step, t.jobs, t.final, t.created);
      });
    });
    await importFile('crewbot-tickets.sqlite', legacy => {
      tx(db, () => {
        importAnalysisSteps(db,
          legacy.prepare('SELECT * FROM tickets ORDER BY rowid').all(),
          head => legacy.prepare('SELECT * FROM ticket_inputs WHERE ticket=? ORDER BY rowid').all(head.id),
          head => legacy.prepare('SELECT payload FROM ticket_finals WHERE ticket=?').get(head.id),
          now);
      });
    });
  })();
}

/**
 * Creates or upgrades pangdun.sqlite as the single ledger and returns its path.
 * Subsystems each open this file with their own connection.
 */
export async function openLedger({ dataDir }) {
  const dbPath = join(dataDir, LEDGER_FILE);
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const now = new Date().toISOString();
  try {
    await migrateLegacy(db, dataDir, now);
    ensureArtifactFlag(db);
    // 工单管理面（W4）守卫式补列：ALTER 前查 pragma_table_info（W3 chat_summaries 先例）。
    // 新库由上方 DDL 直接建齐；这里只为老库补：tickets 置顶/标签/归档，messages 回复引用/分叉/附件。
    const ensureColumns = (table, columns) => {
      for (const [name, decl] of columns) {
        if (!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table, name)) {
          db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + decl);
        }
      }
    };
    ensureColumns('tickets', [['pinned', 'INTEGER'], ['tags', 'TEXT'], ['archived', 'INTEGER']]);
    ensureColumns('messages', [['reply_to_id', 'TEXT'], ['is_fork', 'INTEGER'], ['attachments', 'TEXT']]);
  } finally {
    db.close();
  }
  return dbPath;
}
