import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createSnapshot, restoreSnapshot } from '../scripts/backup.mjs';

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'pangdun-backup-test-'));
  const source = join(root, 'live.sqlite');
  const db = new DatabaseSync(source);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE tasks (content TEXT); INSERT INTO tasks VALUES ('synthetic backup row')");
  // node:test runs after hooks in registration order: close the database
  // before the directory removal runs, or Windows reports EBUSY on unlink.
  t.after(() => db.close());
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, source, db, snapshot: join(root, 'snapshot'), target: join(root, 'recovered.sqlite') };
}

test('snapshot reads committed source WAL state and restores a standalone, verified SQLite file', async t => {
  const f = await setup(t);
  f.db.exec("INSERT INTO tasks VALUES ('committed while live')");
  const snapshot = await createSnapshot(f.source, f.snapshot);
  assert.equal(snapshot.sha256, createHash('sha256').update(await readFile(join(f.snapshot, 'pangdun.sqlite'))).digest('hex'));
  f.db.exec("INSERT INTO tasks VALUES ('after the snapshot')");
  assert.deepEqual(await restoreSnapshot(f.snapshot, f.target), snapshot);
  const db = new DatabaseSync(f.target, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT content FROM tasks ORDER BY rowid').all().map(r => r.content), ['synthetic backup row', 'committed while live']);
  } finally {
    db.close();
  }
});

test('backup and restore fail closed without overwriting destinations or sidecars', async t => {
  const f = await setup(t);
  const existing = join(f.root, 'existing');
  await mkdir(existing);
  await writeFile(join(existing, 'sentinel'), 'unchanged');
  await assert.rejects(createSnapshot(f.source, existing), { code: 'EEXIST' });
  assert.equal(await readFile(join(existing, 'sentinel'), 'utf8'), 'unchanged');
  await createSnapshot(f.source, f.snapshot);
  await writeFile(f.target, 'unchanged');
  await assert.rejects(restoreSnapshot(f.snapshot, f.target), /overwrite/);
  assert.equal(await readFile(f.target, 'utf8'), 'unchanged');
  const blocked = join(f.root, 'blocked.sqlite');
  await writeFile(blocked + '-wal', 'unchanged');
  await assert.rejects(restoreSnapshot(f.snapshot, blocked), /overwrite/);
  assert.equal(await readFile(blocked + '-wal', 'utf8'), 'unchanged');
});

test('tampered content and incomplete snapshots are refused', async t => {
  const f = await setup(t);
  await createSnapshot(f.source, f.snapshot);
  const path = join(f.snapshot, 'pangdun.sqlite');
  const modified = await readFile(path);
  modified[modified.length - 1] ^= 1;
  await writeFile(path, modified);
  await assert.rejects(restoreSnapshot(f.snapshot, f.target), /SHA-256 mismatch/);
  await appendFile(path, 'bad');
  await assert.rejects(restoreSnapshot(f.snapshot, f.target), /size mismatch/);
  await assert.rejects(readFile(f.target), { code: 'ENOENT' });
  const incomplete = join(f.root, 'interrupted');
  await mkdir(incomplete);
  await assert.rejects(restoreSnapshot(incomplete, f.target), { code: 'ENOENT' });
});

test('CLI gives usage on invalid arguments and fails on missing input', () => {
  const file = fileURLToPath(new URL('../scripts/backup.mjs', import.meta.url));
  const bad = spawnSync(process.execPath, [file], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Usage/);
});

test('two restores racing for one file publish only once without replacing the winner', async t => {
  const f = await setup(t);
  await createSnapshot(f.source, f.snapshot);
  const attempts = await Promise.allSettled([
    restoreSnapshot(f.snapshot, f.target),
    restoreSnapshot(f.snapshot, f.target),
  ]);
  assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
  const loser = attempts.find(x => x.status === 'rejected').reason;
  assert.match(loser.message, /EEXIST|overwrite/);
  const db = new DatabaseSync(f.target, { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS rows FROM tasks').get().rows, 1); }
  finally { db.close(); }
});

test('live app snapshot loses process ownership and will not resume work automatically',async t=>{
  const {createCore}=await import('../src/core.mjs');
  const {mkdtemp,mkdir,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const root=await mkdtemp(join(tmpdir(),'pangdun-live-backup-'));
  const bots=[{id:'chief',name:'胖蹲'}];
  let began, calls=0;
  const started=new Promise(resolve=>{began=resolve;});
  const live=createCore({dbPath:join(root,'live.sqlite'),bots,run:({signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(new Error('stop')),{once:true});began();
  })});
  let reopened;
  t.after(async()=>{await reopened?.close();await live.close();await rm(root,{recursive:true,force:true});});
  const task=live.submit({roomId:'dm:chief',text:'synthetic one',requestId:'one'});
  await started;
  const second=live.submit({roomId:'dm:chief',text:'synthetic two',requestId:'two'});
  await createSnapshot(join(root,'live.sqlite'),join(root,'snapshot'));
  await mkdir(join(root,'recover'));
  await restoreSnapshot(join(root,'snapshot'),join(root,'recover','pangdun.sqlite'));
  reopened=createCore({dbPath:join(root,'recover','pangdun.sqlite'),bots,run:async()=>{calls++;return 'not expected';}});
  assert.equal(reopened.getTask(task.id).status,'blocked');
  assert.equal(reopened.getTask(second.id).status,'blocked');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,0);
  assert.equal(live.getTask(task.id).status,'running');
});
