// A DM owns one immutable file. Only authenticated, admitted peers may read
// their own outbound message, never a path, an arbitrary hash or the work ledger.
import {createHash} from 'node:crypto';
import {extname} from 'node:path';
import {isChannelAttachmentRef,parseRange,clampRange} from './upstream.mjs';
import {invalid} from './transport.mjs';
import {sanitizeName,ATTACHMENT_MAX} from '../../src/crew/attachments.mjs';

const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const BLOCK=84*1024; // base64 in an official 128 KiB encrypted request/response
const mime={
  '.pdf':'application/pdf','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg',
  '.webp':'image/webp','.gif':'image/gif','.txt':'text/plain','.csv':'text/csv','.md':'text/markdown',
  '.doc':'application/msword','.xls':'application/vnd.ms-excel','.ppt':'application/vnd.ms-powerpoint',
  '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};
function checked(ref){
  if(!isChannelAttachmentRef(ref)||!ref.hash||ref.size<1||ref.size>ATTACHMENT_MAX||
     sanitizeName(ref.name)!==ref.name||ref.mime!==mime[extname(ref.name).toLowerCase()]||
     /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(ref.name))
    throw invalid('请选择有效的图片、PDF、Office 文档或文本，最大 20 MiB。');
  return {name:ref.name,size:ref.size,mime:ref.mime,hash:ref.hash};
}
export function prepareFile(name,data){
  const safe=sanitizeName(name);
  return {attachment:checked({name:safe,mime:mime[extname(safe).toLowerCase()],size:data.length,hash:digest(data)}),data};
}

export function openFiles(db,{outId,published}){
  db.exec(`CREATE TABLE IF NOT EXISTS mail_files(
    id TEXT PRIMARY KEY, ref TEXT NOT NULL, data BLOB, withdrawn INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS mail_parts(id TEXT, offset INTEGER, data BLOB NOT NULL, PRIMARY KEY(id,offset));`);
  const meta=db.prepare('SELECT ref,withdrawn,data IS NOT NULL AS ready FROM mail_files WHERE id=?');
  const partial=db.prepare('SELECT COALESCE(SUM(length(data)),0) AS bytes FROM mail_parts WHERE id=?');
  const clear=db.prepare('DELETE FROM mail_parts WHERE id=?');
  const pulling=new Map();
  function info(id){
    const row=meta.get(id);
    if(!row)return null;
    const ref=JSON.parse(row.ref);
    return {...ref,ready:!!row.ready,withdrawn:!!row.withdrawn,received:row.ready?ref.size:partial.get(id).bytes};
  }
  function store(id,ref,data){
    if(!ref)return;
    db.prepare('INSERT INTO mail_files(id,ref,data) VALUES(?,?,?)').run(id,JSON.stringify(checked(ref)),data??null);
  }
  function read(id){
    const file=info(id);
    if(!file?.ready)throw invalid('请先领取完整文件。',409);
    const data=Buffer.from(db.prepare('SELECT data FROM mail_files WHERE id=?').get(id).data);
    if(data.length!==file.size||digest(data)!==file.hash)throw invalid('文件核验不符，未提供下载。',409);
    return {name:file.name,data};
  }
  function serve(peer,{messageId,hash,range}){
    const id=outId(messageId);
    const msg=db.prepare("SELECT * FROM mail WHERE id=? AND direction='out' AND source='bot'").get(id);
    const scope=msg&&JSON.parse(msg.admission);
    const file=info(id);
    if(!scope?.remote||msg.host!==peer.hostId||msg.state==='failed'||!published(msg.bot)||
       scope.local!==peer.membership.localAdmissionId||scope.remote!==peer.membership.remoteAdmissionId||
       !file?.ready||file.withdrawn||file.hash!==hash)throw invalid('无权领取此文件',403);
    const parsed=parseRange(range),span=parsed&&parsed!=='invalid'&&clampRange(parsed,file.size);
    if(!span||span.end-span.start>=BLOCK)throw invalid('读取范围不合法',416);
    const bytes=db.prepare('SELECT substr(data,?,?) AS part FROM mail_files WHERE id=?')
      .get(span.start+1,span.end-span.start+1,id).part;
    return {status:206,contentRange:'bytes '+span.start+'-'+span.end+'/'+file.size,body:Buffer.from(bytes).toString('base64')};
  }
  async function receive(msg,transport,closed){
    const file=info(msg.id);
    if(msg.direction!=='in'||msg.source!=='bot'||!file||msg.state==='dismissed')throw invalid('请选择收到的文件。');
    if(file.ready)return;
    const m={...msg,attachment:file,admission:JSON.parse(msg.admission)};
    try{
      await transport.fileContact(m);
      let offset=file.received;
      while(offset<file.size){
        const end=Math.min(offset+BLOCK,file.size)-1;
        const result=await transport.readFile(m,'bytes='+offset+'-'+end);
        if(closed())throw invalid('已停止接收');
        const part=Buffer.from(result.body,'base64');
        if(result.status!==206||result.contentRange!=='bytes '+offset+'-'+end+'/'+file.size||part.length!==end+1-offset)
          throw invalid('分段响应不完整。请重新领取。',409);
        db.prepare('INSERT INTO mail_parts VALUES(?,?,?)').run(m.id,offset,part);
        offset+=part.length;
      }
      const data=Buffer.concat(db.prepare('SELECT data FROM mail_parts WHERE id=? ORDER BY offset').all(msg.id).map(r=>r.data));
      if(data.length!==file.size||digest(data)!==file.hash){
        clear.run(msg.id);
        throw invalid('文件散列不符，未交付。请核对发件方并重新领取。',409);
      }
      db.exec('BEGIN IMMEDIATE');
      try{
        db.prepare('UPDATE mail_files SET data=? WHERE id=?').run(data,msg.id);
        clear.run(msg.id);
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
    }catch(e){
      if(e.status)throw e;
      throw invalid('接收中断或分享已撤销。检查双方的连接与授权，重新领取将从断点继续。',409);
    }
  }
  return {info,store,read,serve,
    withdraw(msg){
      if(msg.direction!=='out'||!db.prepare('UPDATE mail_files SET withdrawn=1 WHERE id=?').run(msg.id).changes)
        throw invalid('找不到本机分享的文件。',404);
    },
    pull(msg,transport,closed){
      if(!pulling.has(msg.id)){
        if(pulling.size>=3)throw invalid('正在领取其他文件，请稍后重试。',429);
        pulling.set(msg.id,receive(msg,transport,closed).finally(()=>pulling.delete(msg.id)));
      }
      return pulling.get(msg.id);
    },
    async stop(){await Promise.allSettled([...pulling.values()]);}
  };
}
