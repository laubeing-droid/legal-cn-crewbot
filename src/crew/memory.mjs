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
function aad(r){return Buffer.from(JSON.stringify([r.id,r.bot,r.kind,r.ts,r.model,r.source]),'utf8');}
export function openMemory({dbPath,keyText}){
 const key=openKey(keyText);
 const db=new DatabaseSync(dbPath,{timeout:5000});
 db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
 db.exec(`CREATE TABLE IF NOT EXISTS crew_memory(
 id TEXT PRIMARY KEY, bot TEXT NOT NULL, kind TEXT NOT NULL, ts TEXT NOT NULL, model INTEGER NOT NULL,
 source TEXT NOT NULL, nonce TEXT NOT NULL, tag TEXT NOT NULL, cipher TEXT NOT NULL
 );`);
 function assertKey(){if(!key)fail(503,'未配置记忆加密密钥；没有存储、读取或发送明文记忆。');}
 function add(botId,{kind,text,source,sendToModel=false}){
  validateBot(botId);assertKey();
  if(!KIND.has(kind)||typeof sendToModel!=='boolean')fail(400,'记忆类型或使用授权无效');
  text=trim(text,MAX_TEXT,'记忆内容无效');
  // Evidence is sealed too; plaintext column is only an opaque binding marker and is not an origin description.
  source=trim(source,600,'需要注明来源或本人决定');
  const r={id:randomUUID(),bot:botId,kind,ts:new Date().toISOString(),model:+sendToModel,source:'sealed-owner-record'};
  if(db.prepare('SELECT count(*) n FROM crew_memory WHERE bot=?').get(botId).n>=1000)fail(409,'此岗位的记忆容量已满');
  const nonce=randomBytes(12),iv=createCipheriv('aes-256-gcm',key,nonce);
  iv.setAAD(aad(r));
  const packed=brotliCompressSync(Buffer.from(JSON.stringify({text,source}),'utf8'));
  const ct=Buffer.concat([iv.update(packed),iv.final()]);
  db.prepare('INSERT INTO crew_memory VALUES(?,?,?,?,?,?,?,?,?)').run(r.id,r.bot,r.kind,r.ts,r.model,r.source,nonce.toString('base64url'),iv.getAuthTag().toString('base64url'),ct.toString('base64url'));
  return {id:r.id,botId,kind,text,source,sendToModel,createdAt:r.ts};
 }
 function unseal(r){
  const iv=createDecipheriv('aes-256-gcm',key,Buffer.from(r.nonce,'base64url'));
  iv.setAAD(aad(r));iv.setAuthTag(Buffer.from(r.tag,'base64url'));
  const plain=brotliDecompressSync(Buffer.concat([iv.update(Buffer.from(r.cipher,'base64url')),iv.final()]),{maxOutputLength:MAX_TEXT*4+8000});
  const {text,source}=JSON.parse(plain);
  return {id:r.id,botId:r.bot,kind:r.kind,text,source,sendToModel:r.model===1,createdAt:r.ts};
 }
 function list(botId,{onlyApproved=false}={}){
  validateBot(botId);assertKey();
  const sql='SELECT * FROM crew_memory WHERE bot=?'+(onlyApproved?' AND model=1':'')+' ORDER BY rowid DESC LIMIT ?';
  try{return db.prepare(sql).all(botId,onlyApproved?10:50).map(unseal);}
  catch{fail(409,'记忆校验失败，可能不是原加密密钥；未发送或改写数据。');}
 }
 function byIds(botId,ids){
  validateBot(botId);assertKey();
  if(!Array.isArray(ids)||ids.length>10)fail(400,'记忆绑定数量无效');
  const get=db.prepare('SELECT * FROM crew_memory WHERE id=? AND bot=? AND model=1');
  try{
   return ids.map(id=>{
    const record=get.get(id,botId);
    if(!record)throw Error('missing binding');
    return unseal(record);
   });
  }catch{fail(409,'已封存的记忆绑定无法校验，未发送到模型。');}
 }
 return {enabled:!!key,add,list,byIds,close(){db.close();key?.fill(0);}};
}
