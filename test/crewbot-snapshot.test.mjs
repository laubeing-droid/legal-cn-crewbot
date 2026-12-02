import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { backupInstance, restoreInstance } from '../scripts/crewbot-snapshot.mjs';

const confirmed = {confirmServerStopped:true};
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'crewbot-full-snapshot-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const live = join(root,'live'), snap = join(root,'snapshot'), recovered = join(root,'restored');
  // A2 单一库：pangdun.sqlite 承载全部账本表；旧库已改名 *.imported 保留可查。
  const names = ['pangdun.sqlite'];
  await mkdir(live);
  for (const name of names) {
    const db = new DatabaseSync(join(live,name));
    try {
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE sample (s TEXT)");
      db.prepare('INSERT INTO sample VALUES (?)').run(name);
      if(name === names[0]) db.exec('CREATE TABLE runtime_owner (singleton INTEGER, pid INTEGER, nonce TEXT)');
    } finally { db.close(); }
  }
  await mkdir(join(live,'crewbot-workspaces','chief','空'), { recursive:true });
  await mkdir(join(live,'crewbot-artifacts','T1'), { recursive:true });
  await writeFile(join(live,'crewbot-workspaces','chief','结果.md'),'这是假资料。');
  await writeFile(join(live,'crewbot-artifacts','T1','receipt.json'),'{"complete":true}');
  await writeFile(join(live,'crewbot-bots.json'),'{"roster":[{"id":"chief","keyEnv":"TEST_KEY"}]}');
  return {root,live,snap,recovered,names};
}

test('backup and restore all databases, outputs, empty directories and managed bot roster as one offline snapshot', async t => {
  const f = await fixture(t);
  const receipt = await backupInstance(f.live, f.snap, confirmed);
  assert.equal(receipt.files.filter(x=>x.type==='file').length,4);
  assert.equal((await restoreInstance(f.snap, f.recovered, confirmed)).verifiedEntries,receipt.files.length);
  await readFile(join(f.recovered,'.crewbot-restore-complete.json'));
  for (const name of f.names) {
    const db = new DatabaseSync(join(f.recovered,name));
    try { assert.equal(db.prepare('SELECT s FROM sample').get().s,name); } finally { db.close(); }
  }
  assert.equal(await readFile(join(f.recovered,'crewbot-workspaces','chief','结果.md'),'utf8'),'这是假资料。');
  assert.deepEqual(await readdir(join(f.recovered,'crewbot-workspaces','chief','空')),[]);
  assert.equal(await readFile(join(f.recovered,'crewbot-artifacts','T1','receipt.json'),'utf8'),'{"complete":true}');
  assert.equal(JSON.parse(await readFile(join(f.recovered,'crewbot-bots.json'),'utf8')).roster[0].keyEnv,'TEST_KEY');
  const repeat = await backupInstance(f.recovered, join(f.root,'second'), confirmed);
  assert.deepEqual(repeat.files,receipt.files);
});

test('require closed-server attestation and reject stale/active owner or sidecar', async t => {
  const f = await fixture(t);
  await assert.rejects(backupInstance(f.live,f.snap), /explicit confirmation/);
  const db = new DatabaseSync(join(f.live,'pangdun.sqlite'));
  db.prepare('INSERT INTO runtime_owner VALUES (1,?,?)').run(process.pid,'test');
  db.close();
  await assert.rejects(backupInstance(f.live,f.snap,confirmed), /Runtime owner/);
  const artificial = join(f.live,'pangdun.sqlite-wal');
  await writeFile(artificial,'not SQLite');
  await assert.rejects(backupInstance(f.live,f.snap,confirmed), /sidecar/);
});

test('tampering or incomplete markers never produce a restoration', async t => {
  const f = await fixture(t);
  await backupInstance(f.live,f.snap,confirmed);
  await writeFile(join(f.snap,'crewbot-workspaces','chief','结果.md'),'這是假資料。');
  await assert.rejects(restoreInstance(f.snap,f.recovered,confirmed), /SHA-256/);
  await assert.rejects(readdir(f.recovered), {code:'ENOENT'});
  const incomplete=join(f.root,'partial');
  await mkdir(incomplete);
  await assert.rejects(restoreInstance(incomplete,f.recovered,confirmed), {code:'ENOENT'});
});

test('files/projects with unexpected roots or symlinks are not captured and no targets are overwritten', async t => {
  const f = await fixture(t);
  await mkdir(f.recovered);
  await writeFile(join(f.recovered,'owner.txt'),'untouched');
  await backupInstance(f.live,f.snap,confirmed);
  await assert.rejects(backupInstance(f.live,f.snap,confirmed), {code:'EEXIST'});
  await assert.rejects(restoreInstance(f.snap,f.recovered,confirmed), {code:'EEXIST'});
  assert.equal(await readFile(join(f.recovered,'owner.txt'),'utf8'),'untouched');
  await assert.rejects(backupInstance(f.live,join(f.live,'inside'),confirmed), /outside/);
  if(process.platform!=='win32'){
    await symlink(join(f.recovered,'owner.txt'),join(f.live,'crewbot-artifacts','link'));
    await assert.rejects(backupInstance(f.live,join(f.root,'notCopied'),confirmed), /Symlinks/);
  }
  await writeFile(join(f.live,'.api-key'),'not-to-be-copied');
  await assert.rejects(backupInstance(f.live,join(f.root,'notCopied'),confirmed), /Unexpected top-level/);
});

test('real app start, clean stop, snapshot, restore and restart recover authenticated group state offline', async t => {
  const { startServer } = await import('../src/server.mjs');
  const root = await mkdtemp(join(tmpdir(),'crewbot-snapshot-app-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const live=join(root,'live'), snap=join(root,'snapshot'), recovered=join(root,'restored');
  const token='synthetic-owner-token-only-for-this-test';
  const memoryKey=randomBytes(32).toString('base64url');
  const bots=[{id:'chief',name:'胖蹲',role:'合成',primary:true,backend:'synthetic'},{id:'review',name:'复核',role:'合成复核',backend:'synthetic'}];
  const headers={authorization:'Bearer '+token,'content-type':'application/json'};
  const first=await startServer({dataDir:live,token,bots,memoryKey,synthetic:true});
  try {
    const made=await fetch(first.url+'/api/groups',{method:'POST',headers,body:JSON.stringify({name:'合成恢复验收',members:['chief','review']})});
    assert.ok(made.ok, await made.text());
    const memory=await fetch(first.url+'/api/memory/chief',{method:'POST',headers,body:JSON.stringify({kind:'preference',text:'合成记忆，恢复后应可读。',source:'合成验收'})});
    assert.equal(memory.status,201);
  } finally { await first.close(); }
  await backupInstance(live,snap,confirmed);
  await restoreInstance(snap,recovered,confirmed);
  const second=await startServer({dataDir:recovered,token,bots,memoryKey,synthetic:true});
  try {
    const state=await fetch(second.url+'/api/state',{headers});
    assert.equal(state.status,200);
    assert.ok((await state.json()).rooms.some(r=>r.name==='合成恢复验收'));
    const {entries}=await (await fetch(second.url+'/api/memory/chief',{headers})).json();
    assert.equal(entries[0].text,'合成记忆，恢复后应可读。');
    assert.equal(entries[0].sendToModel,false);
  } finally { await second.close(); }
});

test('concurrent whole-instance restores publish exactly one no-clobber destination', async t => {
  const f = await fixture(t);
  await backupInstance(f.live,f.snap,confirmed);
  const attempts=await Promise.allSettled([
    restoreInstance(f.snap,f.recovered,confirmed),restoreInstance(f.snap,f.recovered,confirmed),
  ]);
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(attempts.find(x=>x.status==='rejected').reason.code,'EEXIST');
  assert.ok((await readFile(join(f.recovered,'.crewbot-restore-complete.json'),'utf8')).includes('verifiedEntries'));
});
