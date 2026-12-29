import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, link, mkdir, mkdtemp, open, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

// A2 单一库：全部账本表都在 pangdun.sqlite；旧库已改名为 *.imported 保留可查。
const DATABASES = ['pangdun.sqlite'];
const IMPORTED = '.imported';
const SUBTREES = ['crewbot-artifacts', 'crewbot-workspaces'];
const OPTIONAL = ['crewbot-bots.json'];
const MANIFEST = 'CREWBOT-SNAPSHOT.json';
const RECEIPT = '.crewbot-restore-complete.json';
const FORMAT = 'crewbot-instance-v1';
const MAX_ENTRIES = 100_000;
const MAX_MANIFEST = 32 * 1024 * 1024;
const order = (a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const safeComponent = s => !!s && s !== '.' && s !== '..'
  && !/[<>:"/\\|?*\p{Cc}]/u.test(s) && !/[. ]$/.test(s)
  && !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(s);

async function hashFile(path) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) { hash.update(chunk); bytes += chunk.length; }
  return { bytes, sha256: hash.digest('hex') };
}

async function entries(root, expectedMarker) {
  if (!(await lstat(root)).isDirectory()) throw new Error('Expected a real directory: ' + root);
  const out = [];
  const names = new Set();
  const visited = new Set(await readdir(root));
  for (const name of DATABASES) {
    if (!visited.has(name)) throw new Error('Required instance database is absent: ' + name);
  }
  for (const name of SUBTREES) {
    if (!visited.has(name)) throw new Error('Required instance directory is absent: ' + name);
  }
  const walk = async (components) => {
    const path = join(root, ...components);
    const rel = components.join('/');
    const key = rel.normalize('NFC').toLowerCase();
    if (names.has(key) || names.size >= MAX_ENTRIES) throw new Error('Path collision or too many snapshot entries: ' + rel);
    names.add(key);
    const info = await lstat(path);
    if (info.isSymbolicLink()) throw new Error('Symlinks and Windows junctions cannot be backed up: ' + rel);
    if (info.isDirectory()) {
      if (DATABASES.includes(rel) || OPTIONAL.includes(rel)) throw new Error('Expected plain instance file: ' + rel);
      out.push({ path: rel, type: 'dir' });
      for (const name of await readdir(path)) {
        if (!safeComponent(name)) throw new Error('Invalid or nonportable name: ' + name);
        await walk([...components, name]);
      }
    } else if (info.isFile()) {
      if (SUBTREES.includes(rel) || rel === 'attachments') throw new Error('Expected instance subtree: ' + rel);
      out.push({ path: rel, type: 'file', ...(await hashFile(path)) });
    } else {
      throw new Error('Special files cannot be backed up: ' + rel);
    }
  };
  for (const name of visited) {
    if (name === expectedMarker || name === RECEIPT && expectedMarker !== MANIFEST) {
      const st = await lstat(join(root, name));
      if (!st.isFile()) throw new Error('Instance marker is not a plain file: ' + name);
      continue;
    }
    const imported = name.endsWith(IMPORTED) || name.endsWith(IMPORTED + '-wal') || name.endsWith(IMPORTED + '-shm');
    if (!DATABASES.includes(name) && !SUBTREES.includes(name) && name !== 'attachments' && !OPTIONAL.includes(name) && !imported) {
      throw new Error('Unexpected top-level data or SQLite sidecar; stop CrewBot cleanly: ' + name);
    }
    await walk([name]);
  }
  return out.sort(order);
}

async function ensureOutputOutside(source, dest) {
  const [realSource, realParent] = await Promise.all([realpath(source), realpath(dirname(dest))]);
  const rel = relative(realSource, realParent);
  if (!rel || !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
    throw new Error('Output must be outside the source directory');
  }
}

function same(a,b) { return JSON.stringify(a) === JSON.stringify(b); }

async function transfer(input, output, list, publish = false) {
  for (const item of list.filter(e => e.type === 'dir')) {
    await mkdir(join(output, ...item.path.split('/')), { mode: 0o700 });
  }
  for (const item of list.filter(e => e.type === 'file')) {
    const name = item.path.split('/');
    const src = join(input, ...name), dst = join(output, ...name);
    if (publish) {
      await link(src, dst);  // atomic no-clobber publish; same filesystem
    } else {
      await copyFile(src, dst, constants.COPYFILE_EXCL);
      const file = await open(dst, 'r+');
      try {
        if (process.platform !== 'win32') await file.chmod(0o600);
        await file.sync();
      } finally { await file.close(); }
    }
  }
}

function checkDatabases(root) {
  for (const name of DATABASES) {
    // Check an isolated staged copy only: the SQLite reader itself may
    // create transient WAL/SHM sidecars for a database in WAL mode.
    const db = new DatabaseSync(join(root, name));
    try {
      db.exec('PRAGMA query_only=ON');
      const checked = db.prepare('PRAGMA integrity_check').all();
      if (checked.length !== 1 || checked[0].integrity_check !== 'ok') throw new Error('SQLite integrity failure: ' + name);
      if (name === 'pangdun.sqlite') {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_owner'").get()) {
          throw new Error('Expected CrewBot runtime_owner table is missing');
        }
        if (db.prepare('SELECT 1 FROM runtime_owner LIMIT 1').get()) {
          throw new Error('Runtime owner is still recorded; perform a clean shutdown before backing up or restoring');
        }
      }
    } finally { db.close(); }
  }
}

function pauseUnfinished(root) {
  const changes={};
  const db=new DatabaseSync(join(root,'pangdun.sqlite'));
  try{
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='paired_devices'").get())
      db.exec('UPDATE paired_devices SET revoked_at=CURRENT_TIMESTAMP WHERE revoked_at IS NULL');
    const specs=[
      // 已开始的任务不自动重跑：在途项转为 blocked，由「核实后续办」的
      // 人工路径接手；写入结果不明的标 mutation_uncertain；尚未开始的
      // 排队项保持排队。chat 的 awaiting_approval 同样先暂停。
      ['tickets','chat_tickets',"UPDATE tickets SET state='blocked',block_reason='restored_snapshot',error='恢复自快照，须核实原执行后手动续办' WHERE kind='chat' AND state IN ('queued','running','awaiting_approval')"],
      ['tickets','crew_tickets',"UPDATE tickets SET state='blocked',block_reason='restored_snapshot',error='恢复自快照，须核实原执行后手动续办' WHERE kind IN ('work','routine','team') AND state IN ('queued','running','stopping','awaiting_approval') AND (pending IS NULL OR json_extract(pending,'$.attemptedAt') IS NULL)"],
      ['tickets','crew_uncertain',"UPDATE tickets SET state='blocked',block_reason='mutation_uncertain',error='写入是否发生无法确认；请先人工检查目标文件' WHERE kind IN ('work','routine','team') AND state IN ('queued','running','stopping','awaiting_approval') AND json_extract(pending,'$.attemptedAt') IS NOT NULL"],
      ['tickets','analysis_tickets',"UPDATE tickets SET state='blocked',block_reason='restored_snapshot',error='恢复自快照，旧任务未自动重发' WHERE kind='analysis' AND state IN ('running','queued')"],
      ['crew_routines','crew_routines',"UPDATE crew_routines SET enabled=0,receipt='恢复自快照，例程未自动启用' WHERE enabled=1"],
      ['crew_team','crew_team',"UPDATE crew_team SET state='blocked' WHERE state IN ('queued','working')"],
    ];
    for(const [tableName,key,sql] of specs){
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName)){
        changes[key]=db.prepare(sql).run().changes;
      }
    }
  }finally{db.close();}
  return changes;
}

async function marker(root, kind, data) {
  const payload = JSON.stringify(data, null, 2) + '\n';
  if (Buffer.byteLength(payload) > MAX_MANIFEST) throw new Error('Snapshot manifest exceeds supported size');
  const out = await open(join(root, kind), 'wx', 0o600);
  try { await out.writeFile(payload, 'utf8'); await out.sync(); }
  finally { await out.close(); }
}

function consent(options) {
  if (options?.confirmServerStopped !== true) throw new Error('Require explicit confirmation that all CrewBot processes and writers are stopped');
}

export async function backupInstance(source, destination, options = {}) {
  consent(options);
  source = resolve(source); destination = resolve(destination);
  await ensureOutputOutside(source, destination);
  const original = await entries(source);
  const staged = await mkdtemp(join(dirname(destination), '.crewbot-instance-'));
  try {
    await transfer(source, staged, original);
    checkDatabases(staged);
    if (!same(await entries(staged), original) || !same(await entries(source), original)) {
      throw new Error('Data or SQLite sidecars changed; backup aborted. Do not run with concurrent writers.');
    }
    const manifest = { format: FORMAT, createdAt: new Date().toISOString(), files: original };
    // Reserve the final root only after validation. Write its completion
    // marker last; a directory without the marker is not a usable backup.
    await marker(staged, MANIFEST, manifest);
    await mkdir(destination, { mode: 0o700 });
    await transfer(staged, destination, original, true);
    if (!same(await entries(destination), original)) throw new Error('Published data does not match the validated staging copy');
    await link(join(staged, MANIFEST), join(destination, MANIFEST));
    return manifest;
  } finally {
    await rm(staged, { recursive: true, force: true });  // Only our fresh random staging directory.
  }
}

export async function restoreInstance(snapshot, destination, options = {}) {
  consent(options);
  snapshot = resolve(snapshot); destination = resolve(destination);
  await ensureOutputOutside(snapshot, destination);
  const path = join(snapshot, MANIFEST);
  const manifestFile = await lstat(path);
  if (!manifestFile.isFile() || manifestFile.size > MAX_MANIFEST) throw new Error('Invalid or missing CrewBot snapshot manifest');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  if (manifest.format !== FORMAT || !Array.isArray(manifest.files)) throw new Error('Unknown or invalid CrewBot snapshot format');
  const original = await entries(snapshot, MANIFEST);
  // Enumerate actual trusted relative paths; never interpret manifest entries as paths.
  if (!same(original, manifest.files)) throw new Error('Snapshot files, sizes or SHA-256 do not match the manifest');
  const staged = await mkdtemp(join(dirname(destination), '.crewbot-instance-'));
  try {
    await transfer(snapshot, staged, original);
    checkDatabases(staged);
    if (!same(await entries(staged), original)) throw new Error('Staged restore does not match verified snapshot');
    const paused= pauseUnfinished(staged);
    checkDatabases(staged);
    const restored=await entries(staged);
    await marker(staged, RECEIPT, { format: FORMAT, restoredAt: new Date().toISOString(), verifiedEntries: original.length, paused });
    await mkdir(destination, { mode: 0o700 });
    await transfer(staged, destination, restored, true);
    if (!same(await entries(destination), restored)) throw new Error('Published restore does not match the verified and paused restore copy');
    await link(join(staged, RECEIPT), join(destination, RECEIPT));
    return { verifiedEntries: original.length, paused };
  } finally {
    await rm(staged, { recursive: true, force: true });  // Only our fresh random staging directory.
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [action, from, to, confirmed, ...extra] = process.argv.slice(2);
  if (!['backup','restore'].includes(action) || !from || !to || confirmed !== '--confirm-server-stopped' || extra.length) {
    console.error('Usage: node scripts/crewbot-snapshot.mjs backup|restore <source-dir> <new-target-dir> --confirm-server-stopped');
    process.exitCode = 2;
  } else {
    try {
      const result = await (action === 'backup' ? backupInstance(from, to, {confirmServerStopped:true})
        : restoreInstance(from, to, {confirmServerStopped:true}));
      console.log(JSON.stringify({ verifiedEntries: result.verifiedEntries ?? result.files.length }));
    } catch (e) {
      console.error('CrewBot instance snapshot failed: ' + e.message);
      process.exitCode = 1;
    }
  }
}
