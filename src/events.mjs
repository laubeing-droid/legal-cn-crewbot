import { DatabaseSync } from 'node:sqlite';

// W2 推送面：app_events 是全应用事件流（GET /api/events 的供源）。
// 只增不改：各落账点在「本子系统事务提交之后」调用 emit（本模块用独立连接，
// 事务内调用会被写锁卡死）；seq 全局单调，SSE 客户端按 ?since= 补缺。
const RETAIN = 10_000;

export function openEvents({ dbPath }) {
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  // W1 曾预留 (seq,time,kind,payload) 形状；W2 契约定为 topic/payload/created_at。
  // 本表只服务事件推送，旧形状从未有读取方，形状不符时重建。
  const columns = db.prepare("SELECT name FROM pragma_table_info('app_events')").all().map(c => c.name);
  if (columns.length && !columns.includes('topic')) db.exec('DROP TABLE app_events');
  db.exec(`CREATE TABLE IF NOT EXISTS app_events(
    seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL
  )`);
  const insert = db.prepare('INSERT INTO app_events(topic,payload,created_at) VALUES(?,?,?)');
  const trim = db.prepare('DELETE FROM app_events WHERE seq<=(SELECT MAX(seq) FROM app_events)-?');
  const listeners = new Set();
  let closed = false;
  const emit = (topic, payload) => {
    if (closed) return null; // 停机竞态：账本已停，事件流随之停止推送。
    const created = new Date().toISOString();
    const seq = Number(insert.run(topic, JSON.stringify(payload ?? {}), created).lastInsertRowid);
    trim.run(RETAIN); // 保留最近 1 万条，超限删旧。
    const event = { seq, topic, payload: payload ?? {}, created_at: created };
    for (const listener of listeners) listener(event);
    return event;
  };
  const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
  const latest = () => db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM app_events').get().seq;
  const since = (after = 0, limit = 500) =>
    db.prepare('SELECT seq,topic,payload,created_at FROM app_events WHERE seq>? ORDER BY seq LIMIT ?')
      .all(after, limit).map(r => ({ seq: r.seq, topic: r.topic, payload: JSON.parse(r.payload), created_at: r.created_at }));
  // 协作终态由 team.mjs（他人改动面）异步落账，这里只读它的表补发 team.final；
  // 例程触发在 runtime.submit 落账点直接发，不经轮询。
  let lastTeam = db.prepare('SELECT COALESCE(MAX(rowid),0) AS r FROM crew_team').get().r;
  const poll = () => {
    if (closed) return;
    for (const row of db.prepare('SELECT rowid,id,room,final FROM crew_team WHERE final IS NOT NULL AND rowid>? ORDER BY rowid').all(lastTeam)) {
      lastTeam = row.rowid;
      const final = JSON.parse(row.final);
      emit('team.final', { teamId: row.id, roomId: row.room, state: final.status ?? null, reason: final.reason ?? null });
    }
  };
  const timer = setInterval(poll, 1000);
  timer.unref();
  const close = () => { if (closed) return; closed = true; clearInterval(timer); listeners.clear(); db.close(); };
  return { emit, subscribe, since, latest, close };
}
