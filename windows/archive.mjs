// Reuse the stopped-instance snapshot. The envelope protects only the memory
// key and binds it to this exact manifest. The data directory is not encrypted.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { backupInstance, restoreInstance } from '../scripts/crewbot-snapshot.mjs';

async function limited(path,maximum){
  const info=await lstat(path);
  if(!info.isFile()||info.size>maximum)throw Error('备份文件不完整或超出大小限制。');
  return readFile(path);
}
const readManifest=root=>limited(join(root,'snapshot','CREWBOT-SNAPSHOT.json'),32*1024*1024);
const derive=(password,salt)=>scryptSync(password,salt,32,{N:65536,r:8,p:2,maxmem:96*1024*1024});
const envelope='memory-key-v1.bin';
const stopped={confirmServerStopped:true};

export async function backupTeam(home,folder,memoryKey,password) {
  if(!/^[!-~]{14,256}$/.test(password))throw Error('备份密码请用 14 至 256 位英文、数字或符号，不含空格。');
  await mkdir(folder,{mode:0o700});
  await backupInstance(join(home,'data'),join(folder,'snapshot'),stopped);
  const salt=randomBytes(16),iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',derive(password,salt),iv);
  cipher.setAAD(await readManifest(folder));
  const body=Buffer.concat([salt,iv,cipher.update(memoryKey,'ascii'),cipher.final(),cipher.getAuthTag()]);
  await writeFile(join(folder,envelope),body,{mode:0o600,flag:'wx',flush:true});
}

export async function recoverTeam(folder,home,password) {
  const key=await limited(join(folder,envelope),87);
  const manifest=await readManifest(folder);
  if(key.length!==87)throw Error('备份不完整。');
  const decipher=createDecipheriv('aes-256-gcm',derive(password,key.subarray(0,16)),key.subarray(16,28));
  decipher.setAAD(manifest);
  decipher.setAuthTag(key.subarray(71));
  let memoryKey;
  try{memoryKey=decipher.update(key.subarray(28,71),'binary','ascii')+decipher.final('ascii');}
  catch{throw Error('备份密码错误或文件已更改，未恢复。');}
  // Never merge with another team, even an empty or previously stopped one.
  await mkdir(home,{mode:0o700});
  await restoreInstance(join(folder,'snapshot'),join(home,'data'),stopped);
  return memoryKey;
}
