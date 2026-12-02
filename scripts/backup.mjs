import { createReadStream } from 'node:fs';
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { backup, DatabaseSync } from 'node:sqlite';

const DATA = 'pangdun.sqlite';
const MANIFEST = 'manifest.json';
const FORMAT = 'pangdun-sqlite-snapshot-v1';

async function regular(path) {
  const st = await lstat(path);
  if (!st.isFile()) throw new Error('Expected a regular, non-symlink file: ' + path);
  return st;
}

// Windows can hold a just-closed SQLite handle (or an antivirus scan) briefly,
// so cleanup of our own scratch files retries a few times before failing.
async function removeScratch(path) {
  for (let attempt = 0; ; attempt++) {
    try { return await rm(path, { recursive: true, force: true }); }
    catch (error) {
      if ((error.code !== 'EBUSY' && error.code !== 'ENOTEMPTY') || attempt >= 4) throw error;
      await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
}

async function absent(path) {
  try { await lstat(path); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  throw new Error('Refusing to overwrite: ' + path);
}

async function sealFile(path) {
  if (process.platform !== 'win32') await chmod(path, 0o600);
  const file = await open(path, 'r+');
  try { await file.sync(); } finally { await file.close(); }
}

async function digest(path) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function checkIntegrity(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const result = db.prepare('PRAGMA integrity_check').all();
    if (result.length !== 1 || result[0].integrity_check !== 'ok') {
      throw new Error('SQLite integrity check failed');
    }
  } finally {
    db.close();
  }
}

async function quietSnapshot(path) {
  // Sidecars are not part of the portable format. Refuse evidence of an active writer.
  for (const suffix of ['-wal', '-shm', '-journal']) await absent(path + suffix);
}

async function inspectSnapshot(root) {
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory()) throw new Error('Expected a real snapshot directory');
  const manifestPath = join(root, MANIFEST);
  if ((await regular(manifestPath)).size > 16_384) throw new Error('Snapshot manifest is too large');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.format !== FORMAT || manifest.file !== DATA || !Number.isSafeInteger(manifest.bytes)
      || manifest.bytes < 1 || !/^[a-f0-9]{64}$/.test(manifest.sha256 ?? '')) {
    throw new Error('Unknown or invalid snapshot manifest');
  }
  const path = join(root, DATA);
  if ((await regular(path)).size !== manifest.bytes) throw new Error('Snapshot size mismatch');
  await quietSnapshot(path);
  if ((await digest(path)).sha256 !== manifest.sha256) throw new Error('Snapshot SHA-256 mismatch');
  return { manifest, path };
}

export async function createSnapshot(source, snapshotDirectory) {
  source = resolve(source);
  const dest = resolve(snapshotDirectory);
  await regular(source);
  // Non-recursive mkdir reserves the destination without ever changing an existing directory.
  await mkdir(dest, { mode: 0o700 });
  const stage = await mkdtemp(join(dest, '.pending-'));
  const path = join(stage, DATA);
  try {
    const db = new DatabaseSync(source, { readOnly: true });
    try { await backup(db, path); } finally { db.close(); }
    // Canonicalize to a standalone SQLite main file, even when the source uses WAL.
    const snapshot = new DatabaseSync(path);
    try {
      // Fold any WAL into the main file before detaching the journal so the
      // handle release leaves no sidecars behind.
      snapshot.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      const mode = snapshot.prepare('PRAGMA journal_mode=DELETE').get().journal_mode;
      if (mode !== 'delete') throw new Error('Could not finalize snapshot journal mode');
      // A portable copy must not impersonate the live process or rerun started
      // work after restore: in-flight tickets pause for human verification.
      if(snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_owner'").get()){
        snapshot.exec('BEGIN IMMEDIATE');
        try{
          snapshot.exec('DELETE FROM runtime_owner');
          if(snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tickets'").get()){
            const stamp = new Date().toISOString();
            snapshot.prepare("UPDATE tickets SET state='blocked',block_reason='restored_snapshot',error=?,updated_at=? WHERE state IN ('queued','running','stopping','awaiting_approval') AND (pending IS NULL OR json_extract(pending,'$.attemptedAt') IS NULL)")
              .run('从备份恢复：请先核对原任务，再决定是否续办。', stamp);
            snapshot.prepare("UPDATE tickets SET state='blocked',block_reason='mutation_uncertain',error=?,updated_at=? WHERE state IN ('queued','running','stopping','awaiting_approval') AND json_extract(pending,'$.attemptedAt') IS NOT NULL")
              .run('写入是否发生无法确认；请先人工检查目标文件。', stamp);
          }
          snapshot.exec('COMMIT');
        }catch(e){snapshot.exec('ROLLBACK');throw e;}
      }
    } finally { snapshot.close(); }
    await quietSnapshot(path);
    await sealFile(path);
    await checkIntegrity(path);
    const manifest = { format: FORMAT, file: DATA, createdAt: new Date().toISOString(), ...await digest(path) };
    const marker = join(stage, MANIFEST);
    const handle = await open(marker, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    // Publish the data first, then the complete commit marker. Both links are no-clobber.
    await link(path, join(dest, DATA));
    await link(marker, join(dest, MANIFEST));
    await inspectSnapshot(dest);
    return manifest;
  } finally {
    // Our private, random scratch subdirectory only; never delete the requested output.
    await removeScratch(stage);  // Our private, random scratch subdirectory only.
  }
}

export async function restoreSnapshot(snapshotDirectory, output) {
  const target = resolve(output);
  await absent(target);
  await quietSnapshot(target);
  const { path, manifest } = await inspectSnapshot(resolve(snapshotDirectory));
  const stage = await mkdtemp(join(dirname(target), '.pangdun-restore-'));
  const stagedPath = join(stage, DATA);
  try {
    await copyFile(path, stagedPath, constants.COPYFILE_EXCL);
    await sealFile(stagedPath);
    const restored = await digest(stagedPath);
    if (restored.sha256 !== manifest.sha256 || restored.bytes !== manifest.bytes) {
      throw new Error('Restored copy differs from the verified snapshot');
    }
    await checkIntegrity(stagedPath);
    await quietSnapshot(target);
    await link(stagedPath, target);  // atomic no-clobber publish on local NTFS/POSIX
    return manifest;
  } finally {
    await removeScratch(stage);  // Our private, random scratch subdirectory only.
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [operation, src, dest, ...extra] = process.argv.slice(2);
  if (!src || !dest || extra.length || !['backup', 'restore'].includes(operation)) {
    console.error('Usage: node scripts/backup.mjs backup <source.sqlite> <new-snapshot-dir>');
    console.error('       node scripts/backup.mjs restore <snapshot-dir> <new-target.sqlite>');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(await (operation === 'backup' ? createSnapshot(src, dest) : restoreSnapshot(src, dest)), null, 2));
    } catch (error) {
      console.error('Snapshot operation failed: ' + error.message);
      process.exitCode = 1;
    }
  }
}
