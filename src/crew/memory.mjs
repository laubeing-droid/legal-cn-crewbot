import {DatabaseSync} from 'node:sqlite';
import {createCipheriv,createDecipheriv,randomBytes,randomUUID} from 'node:crypto';
import {brotliCompressSync,brotliDecompressSync} from 'node:zlib';

const KIND=new Set(['preference','project_fact','routine']);
const ID=/^[a-z][a-z0-9_-]{0,39}$/;
const MAX_TEXT=12000;
const fail=(status,message)=>{throw Object.assign(Error(message),{status});};
function openKey(keyText){
 if(!keyText)return null;
 if(typeof keyText!=='string'||!/^[\w-]{43}$/.test(keyText)) throw Error('CREWBOT_MEMORY_KEY 需要 32 字节 base64url 随机值');
 const k=Buffer.from(keyText,'base64url');
 if(k.length!==32||k.toString('base64url')!==keyText)throw Error('CREWBOT_MEMORY_KEY 格式无效');
 return k;
}
function validateBot(botId){if(typeof botId!=='string'||!ID.test(botId))fail(400,'岗位编号无效');}
function trim(v,limit,label){
 if(typeof v!=='string'||!v.trim()||v.length>limit)fail(400,label);
 return v.trim();
}
// scope 为空 = Bot 私有（沿用旧 AAD 绑定，既有密文照常可解）；群条目把 scope 一并绑入防窜改。
const aad=r=>Buffer.from(JSON.stringify(r.scope
 ?[r.id,r.bot,r.kind,r.ts,r.model,r.source,r.scope]
 :[r.id,r.bot,r.kind,r.ts,r.model,r.source]),'utf8');
export function openMemory({dbPath,keyText}){
 const key=openKey(keyText);
 const db=new DatabaseSync(dbPath,{timeout:5000});
 db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
 db.exec(`CREATE TABLE IF NOT EXISTS crew_memory(
 id TEXT PRIMARY KEY, bot TEXT NOT NULL, kind TEXT NOT NULL, ts TEXT NOT NULL, model INTEGER NOT NULL,
 source TEXT NOT NULL, nonce TEXT NOT NULL, tag TEXT NOT NULL, cipher TEXT NOT NULL
 );`);
 // W3 群共享记忆：scope 维度（NULL=Bot 私有；'group:<roomId>'=群共享）。列按需补齐。
 if(!db.prepare("SELECT 1 FROM pragma_table_info('crew_memory') WHERE name='scope'").get()){
  db.exec('ALTER TABLE crew_memory ADD COLUMN scope TEXT');
 }
 if(!db.prepare("SELECT 1 FROM pragma_table_info('crew_memory') WHERE name='version'").get()){
  db.exec('ALTER TABLE crew_memory ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
 }
 db.exec('CREATE TABLE IF NOT EXISTS crew_memory_history(id TEXT,version INTEGER,record TEXT NOT NULL,PRIMARY KEY(id,version))');
 function assertKey(){if(!key)fail(503,'未配置记忆加密密钥；没有存储、读取或发送明文记忆。');}
 // 写入须为群成员：房间必须存在且是群，且 botId 在成员名单里；非成员读写一律挡下。
 function groupMember(roomId,botId){
  if(typeof roomId!=='string'||!roomId||roomId.length>100)fail(400,'群编号无效');
  const room=db.prepare('SELECT * FROM rooms WHERE id=?').get(roomId);
  if(!room||room.kind!=='group')fail(404,'找不到群');
  validateBot(botId);
  if(!JSON.parse(room.members).includes(botId))fail(403,'只有群成员可以读写群共享记忆');
 }
 function seal(r,{text,source}){
  const nonce=randomBytes(12),iv=createCipheriv('aes-256-gcm',key,nonce);
  iv.setAAD(aad(r));
  const packed=brotliCompressSync(Buffer.from(JSON.stringify({text,source}),'utf8'));
  const cipher=Buffer.concat([iv.update(packed),iv.final()]).toString('base64url');
  return {nonce:nonce.toString('base64url'),tag:iv.getAuthTag().toString('base64url'),cipher};
 }
 function unseal(r){
  const iv=createDecipheriv('aes-256-gcm',key,Buffer.from(r.nonce,'base64url'));
  iv.setAAD(aad(r));iv.setAuthTag(Buffer.from(r.tag,'base64url'));
  const plain=brotliDecompressSync(Buffer.concat([iv.update(Buffer.from(r.cipher,'base64url')),iv.final()]),{maxOutputLength:MAX_TEXT*4+8000});
  const {text,source}=JSON.parse(plain);
  const updatedAt=r.version===1?r.ts:r.source.slice(('owner:'+r.version+':').length);
  if(r.version>1&&!r.source.startsWith('owner:'+r.version+':'))throw Error('版本不符');
  return {id:r.id,botId:r.bot,kind:r.kind,text,source,sendToModel:r.model===1,createdAt:r.ts,scope:r.scope??null,
    version:r.version,author:'owner',updatedAt};
 }
 function add(botId,{kind,text,source,sendToModel=false}){
  validateBot(botId);assertKey();
  if(!KIND.has(kind)||typeof sendToModel!=='boolean')fail(400,'记忆类型或使用授权无效');
  text=trim(text,MAX_TEXT,'记忆内容无效');
  // Evidence is sealed too; plaintext column is only an opaque binding marker and is not an origin description.
  source=trim(source,600,'需要注明来源或本人决定');
  const r={id:randomUUID(),bot:botId,kind,ts:new Date().toISOString(),model:+sendToModel,source:'sealed-owner-record'};
  if(db.prepare('SELECT count(*) n FROM crew_memory WHERE bot=? AND scope IS NULL').get(botId).n>=1000)fail(409,'此岗位的记忆容量已满');
  const sealed=seal(r,{text,source});
  db.prepare('INSERT INTO crew_memory(id,bot,kind,ts,model,source,nonce,tag,cipher,scope) VALUES(?,?,?,?,?,?,?,?,?,NULL)')
   .run(r.id,r.bot,r.kind,r.ts,r.model,r.source,sealed.nonce,sealed.tag,sealed.cipher);
  return {id:r.id,botId,kind,text,source,sendToModel,createdAt:r.ts,updatedAt:r.ts,version:1,author:'owner'};
 }
 // 旧密文原样归档。版本与修改时刻一并纳入原有 AAD 验证，数据库不存明文。
 function current(botId,id){
  validateBot(botId);assertKey();
  const r=db.prepare('SELECT * FROM crew_memory WHERE id=? AND bot=? AND scope IS NULL').get(id,botId);
  if(!r)fail(404,'没有找到此岗位的记忆');
  return r;
 }
 function history(botId,id){
  const latest=current(botId,id);
  const archived=db.prepare('SELECT record FROM crew_memory_history WHERE id=? ORDER BY version DESC').all(id);
  try{
   return [latest,...archived.map(x=>JSON.parse(x.record))].map((r,i)=>{
    if(r.bot!==botId||r.id!==id||r.scope||r.version!==latest.version-i)throw Error();
    return unseal(r);
   });
  }catch{fail(409,'版本校验失败，请检查原记忆密钥及数据完整性');}
 }
 function correct(botId,id,{version,text,source,sendToModel=false}){
  if(!Number.isSafeInteger(version)||typeof sendToModel!=='boolean')fail(400,'请指定当前版本与使用授权');
  text=trim(text,MAX_TEXT,'记忆内容无效');
  source=trim(source,600,'请注明纠正依据');
  db.exec('BEGIN IMMEDIATE');
  try{
   const old=current(botId,id);
   if(old.version!==version)fail(409,'记忆已被修改，请重新读取');
   try{unseal(old);}catch{fail(409,'原记忆无法验证，未做修改');}
   const updatedAt=new Date().toISOString();
   const r={...old,version:version+1,model:+sendToModel,source:'owner:'+ (version+1) + ':' + updatedAt};
   Object.assign(r,seal(r,{text,source}));
   db.prepare('INSERT INTO crew_memory_history(id,version,record) VALUES(?,?,?)').run(id,version,JSON.stringify(old));
   db.prepare('UPDATE crew_memory SET version=?,model=?,source=?,nonce=?,tag=?,cipher=? WHERE id=?')
    .run(r.version,r.model,r.source,r.nonce,r.tag,r.cipher,id);
   const result=unseal(r);
   db.exec('COMMIT');
   return result;
  }catch(e){db.exec('ROLLBACK');throw e;}
 }
 function list(botId,{onlyApproved=false}={}){
  validateBot(botId);assertKey();
  // 只读私档：群共享条目走 groupList，绝不混入私档召回。
  const sql='SELECT * FROM crew_memory WHERE bot=? AND scope IS NULL'+(onlyApproved?' AND model=1':'')+' ORDER BY rowid DESC LIMIT ?';
  try{return db.prepare(sql).all(botId,onlyApproved?10:50).map(unseal);}
  catch{fail(409,'记忆校验失败，可能不是原加密密钥；未发送或改写数据。');}
 }
 function byIds(botId,ids,roomId=null){
  validateBot(botId);assertKey();
  if(!Array.isArray(ids)||ids.length>10)fail(400,'记忆绑定数量无效');
  // 工单只在受理时绑定的范围内回查。群内禁止读取私人笔记。
  if(roomId)groupMember(roomId,botId);
  const get=db.prepare(roomId
   ? 'SELECT * FROM crew_memory WHERE id=? AND scope=? AND model=1'
   : 'SELECT * FROM crew_memory WHERE id=? AND bot=? AND model=1 AND scope IS NULL');
  try{
   return ids.map(id=>{
    const record=get.get(id,roomId||botId);
    if(!record)throw Error('missing binding');
    return unseal(record);
   });
  }catch{fail(409,'已封存的记忆绑定无法校验，未发送到模型。');}
 }
 // 群共享记忆：同 AES-256-GCM 封装、同显式 sendToModel 授权闸；加的人即批准人，
 // 注入仍只认「成员自己批准（sendToModel=true）」的条目；拉群不自动共享私档。
 function groupAdd(roomId,botId,{kind,text,source,sendToModel=false}={}){
  groupMember(roomId,botId);assertKey();
  if(!KIND.has(kind)||typeof sendToModel!=='boolean')fail(400,'记忆类型或使用授权无效');
  text=trim(text,MAX_TEXT,'记忆内容无效');
  source=trim(source,600,'需要注明来源或本人决定');
  const r={id:randomUUID(),bot:botId,kind,ts:new Date().toISOString(),model:+sendToModel,source:'sealed-owner-record',scope:roomId};
  if(db.prepare('SELECT count(*) n FROM crew_memory WHERE scope=?').get(roomId).n>=1000)fail(409,'此群的共享记忆容量已满');
  const sealed=seal(r,{text,source});
  db.prepare('INSERT INTO crew_memory(id,bot,kind,ts,model,source,nonce,tag,cipher,scope) VALUES(?,?,?,?,?,?,?,?,?,?)')
   .run(r.id,r.bot,r.kind,r.ts,r.model,r.source,sealed.nonce,sealed.tag,sealed.cipher,roomId);
  return {id:r.id,roomId,botId,kind,text,source,sendToModel,createdAt:r.ts};
 }
 function groupList(roomId,botId,{onlyApproved=false}={}){
  groupMember(roomId,botId);assertKey();
  const sql='SELECT * FROM crew_memory WHERE scope=?'+(onlyApproved?' AND model=1':'')+' ORDER BY rowid DESC LIMIT ?';
  try{return db.prepare(sql).all(roomId,onlyApproved?10:50).map(unseal);}
  catch{fail(409,'记忆校验失败，可能不是原加密密钥；未发送或改写数据。');}
 }
 return {enabled:!!key,add,list,history,correct,byIds,groupAdd,groupList,close(){db.close();key?.fill(0);}};
}
