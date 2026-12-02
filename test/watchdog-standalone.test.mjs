import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { openLedger } from '../src/ledger.mjs';
import { startServer } from '../src/server.mjs';
import { startHeartbeat, superviseService } from '../src/crew/watchdog.mjs';

const ownerToken = 'watchdog-local-owner-token-0123456789abcdef';

// 合成主服务：模拟 cli.mjs 默认分支在取得 runtime_owner 锁后写心跳的行为。
// mode='stall' 时写入 stallAfterMs 毫秒后停止心跳但保持进程存活。
const FIXTURE = `// 仅测试用合成主服务
const { DatabaseSync } = require('node:sqlite');
const [dbPath, mode, stallAfterMs] = process.argv.slice(2);
const db = new DatabaseSync(dbPath, { timeout: 5000 });
db.exec('PRAGMA busy_timeout=5000;');
db.prepare('REPLACE INTO runtime_owner(singleton,pid,nonce) VALUES(1,?,?)').run(process.pid, 'fixture-' + process.pid);
db.exec('CREATE TABLE IF NOT EXISTS runtime_heartbeat(singleton INTEGER PRIMARY KEY CHECK(singleton=1), heartbeat_at TEXT NOT NULL)');
const beat = db.prepare('INSERT OR REPLACE INTO runtime_heartbeat(singleton,heartbeat_at) VALUES(1,?)');
const stamp = () => new Date().toISOString();
beat.run(stamp());
const timer = setInterval(() => beat.run(stamp()), 120);
timer.unref();
if (mode === 'stall' && stallAfterMs) setTimeout(() => clearInterval(timer), Number(stallAfterMs)).unref();
setInterval(() => {}, 1000); // 保持进程存活，等看门狗回收
`;

const waitUntil = async (fn, label, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(50);
  }
  assert.fail('未观察到：' + label);
};

// 测试台账基线：一条哨兵业务事件；任何被测组件都不得新增业务事件。
async function seedSentinel(db) {
  const stamp = new Date().toISOString();
  db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,goal,state,created_at,updated_at)
    VALUES('t-sentinel','req-sentinel','work','chief','哨兵任务','completed',?,?)`).run(stamp, stamp);
  const putEvent = db.prepare('INSERT INTO crew_events(seq,task_id,bot_id,time,event,payload,prev,hash) VALUES(?,?,?,?,?,?,?,?)');
  putEvent.run(1, 't-sentinel', 'chief', stamp, 'tool.call', '{}', '0'.repeat(64), 'hash-1');
  putEvent.run(2, 't-sentinel', 'chief', stamp, 'model.responded', JSON.stringify({ usage: { input: 5, output: 1 } }), 'hash-1', 'hash-2');
}

const counters = db => ({
  events: db.prepare('SELECT count(*) n FROM crew_events').get().n,
  toolCalls: db.prepare("SELECT count(*) n FROM crew_events WHERE event='tool.call'").get().n,
  appEvents: db.prepare('SELECT count(*) n FROM app_events').get().n,
});

async function rig(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-watchdog-'));
  const dbPath = await openLedger({ dataDir });
  const fixtureDir = join(dataDir, 'fixture');
  await mkdir(fixtureDir);
  const fixturePath = join(fixtureDir, 'fixture-service.cjs');
  await writeFile(fixturePath, FIXTURE);
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec('PRAGMA busy_timeout=5000;');
  let sup = null;
  const kids = [];
  const spawnFixture = (mode, stallAfterMs) => {
    const child = spawn(process.execPath, [fixturePath, dbPath, mode, stallAfterMs].filter(v => v !== undefined), { stdio: 'ignore' });
    kids.push(child);
    return child;
  };
  t.after(async () => {
    for (const child of kids) { try { child.kill('SIGKILL'); } catch {} }
    try { sup?.stop(); } catch {}
    try { db.close(); } catch {}
    for (let i = 0; i < 10; i++) {
      try { await rm(dataDir, { recursive: true, force: true }); return; } catch { await sleep(200); }
    }
  });
  return { dataDir, dbPath, db, spawnFixture, kids, setSup: s => { sup = s; } };
}

test('独立看门狗：心跳超时触发回收重启，接管以 runtime_owner 锁为准，自身不写业务事件', async t => {
  const rig1 = await rig(t);
  const { dbPath, db, spawnFixture, kids, setSup } = rig1;
  await seedSentinel(db);
  const before = counters(db);

  // 旧进程：持锁并写心跳，600ms 后停止心跳但保持存活。
  const old = spawnFixture('stall', '600');
  await waitUntil(() => db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get()?.pid === old.pid, '旧进程取得锁');

  setSup(superviseService({
    dbPath, pollMs: 150, heartbeatTimeoutMs: 900, killGraceMs: 2000,
    spawnService: () => spawnFixture('healthy'),
    log: () => {},
  }));

  // 心跳仍在新鲜窗口内：不得触发重启。
  await sleep(700);
  assert.equal(kids.length, 1, '心跳新鲜时不得重启（只有旧进程一个）');

  // 心跳超时 → SIGTERM 旧进程 → spawn 新主服务 → 以锁易主为接管成功。
  await waitUntil(() => kids.length > 1 && db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get()?.pid === kids[1].pid,
    '新进程取得 runtime_owner 锁');
  assert.notEqual(kids[1].pid, old.pid, '接管进程必须是新进程');
  await waitUntil(() => { try { process.kill(old.pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } }, '旧进程已退出');

  // 第四情形：等两个巡检周期后仍只有一个进程在干活，不连环重启。
  await sleep(400);
  assert.equal(kids.length, 2, '接管成功后不得再次重启');
  const owner = db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get();
  const beat = db.prepare('SELECT heartbeat_at FROM runtime_heartbeat WHERE singleton=1').get();
  assert.equal(owner.pid, kids[1].pid);
  assert.ok(beat?.heartbeat_at && Date.now() - Date.parse(beat.heartbeat_at) < 5000, '新进程心跳新鲜');

  // 看门狗全程零业务事件（crew_events 与 app_events 均无新增）。
  assert.deepEqual(counters(db), before, '看门狗自身不得写任何业务事件');
});

test('独立看门狗：runtime_owner 记录的 PID 已死即回收重启（心跳新鲜也拦不住）', async t => {
  const rig1 = await rig(t);
  const { dbPath, db, spawnFixture, kids, setSup } = rig1;
  await seedSentinel(db);
  const before = counters(db);

  // 写一个必不存在的 PID（Windows/Linux 均不会分配到 2147483647），心跳时间新鲜。
  db.prepare('REPLACE INTO runtime_owner(singleton,pid,nonce) VALUES(1,2147483647,?)').run('ghost');
  db.exec('CREATE TABLE IF NOT EXISTS runtime_heartbeat(singleton INTEGER PRIMARY KEY CHECK(singleton=1), heartbeat_at TEXT NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO runtime_heartbeat(singleton,heartbeat_at) VALUES(1,?)').run(new Date().toISOString());

  setSup(superviseService({
    dbPath, pollMs: 150, heartbeatTimeoutMs: 60000, killGraceMs: 2000,
    spawnService: () => spawnFixture('healthy'),
    log: () => {},
  }));

  await waitUntil(() => db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get()?.pid === kids[0]?.pid,
    'PID 死亡触发重启且新进程接管锁');
  assert.deepEqual(counters(db), before, '看门狗自身不得写任何业务事件');
});

test('旧进程持锁时新主服务拿不到锁即退出，不产生任何执行', async t => {
  const rig1 = await rig(t);
  const { dbPath, db, dataDir, spawnFixture } = rig1;
  await seedSentinel(db);
  const before = counters(db);

  const old = spawnFixture('healthy');
  await waitUntil(() => db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get()?.pid === old.pid, '旧进程取得锁');

  await assert.rejects(
    () => startServer({ dataDir, token: ownerToken, host: '127.0.0.1', port: 0,
      bots: [{ id: 'chief', name: '胖蹲', backend: 'api' }], run: async () => '合成回执' }),
    /此数据目录正在被另一个胖蹲服务使用/,
    '锁被旧进程持有：新主服务必须被 409 挡下',
  );
  assert.equal(db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get()?.pid, old.pid, '锁未易主');
  assert.deepEqual(counters(db), before, '锁竞失败的新进程不执行任何动作（无新增事件，无 tool.call）');
});

test('cli 心跳写入：只更新 runtime_heartbeat 伴生表，不碰锁行主体，不产生业务事件', async t => {
  const rig1 = await rig(t);
  const { dbPath, db } = rig1;
  await seedSentinel(db);
  const before = counters(db);
  db.prepare('REPLACE INTO runtime_owner(singleton,pid,nonce) VALUES(1,?,?)').run(process.pid, 'test-owner');

  const heartbeat = startHeartbeat({ dbPath, intervalMs: 60 });
  t.after(() => heartbeat.stop());
  await sleep(250);
  const owner = db.prepare('SELECT pid,nonce FROM runtime_owner WHERE singleton=1').get();
  assert.equal(owner.pid, process.pid, '锁行主体不被心跳改动');
  const beat = db.prepare('SELECT heartbeat_at FROM runtime_heartbeat WHERE singleton=1').get();
  assert.ok(beat?.heartbeat_at && Date.now() - Date.parse(beat.heartbeat_at) < 5000, '心跳已刷新');
  assert.deepEqual(counters(db), before, '心跳写入不产生任何业务事件');
});
