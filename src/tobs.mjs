// Optional bridge: only explicit owner actions cross the boundaries between a peer,
// the local work ledger and an external recipient. No incoming DM is a tool grant.
import {DatabaseSync} from 'node:sqlite';
import {mkdir,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {isAbsolute,join} from 'node:path';
import {openTransport,settings,invalid} from '../integrations/tobs/transport.mjs';
import {channels} from '../integrations/tobs/channels.mjs';

const key=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const text=(s,n)=>typeof s==='string'&&s.trim().length>0&&s.length<=n&&s.isWellFormed()&&!s.includes('\0');
const files=item=>item?.state==='completed' ? [...new Map(
  (item.verification?.verifiedArtifacts??[]).map(f=>[f.path,f])).values()] : [];
const schema=
  'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;'+
  'CREATE TABLE IF NOT EXISTS mail(id TEXT PRIMARY KEY, direction TEXT, source TEXT, host TEXT,'+
  ' peer TEXT, bot TEXT, body TEXT, remoteId TEXT, route TEXT, state TEXT, at TEXT, task TEXT, parent TEXT, admission TEXT);'+
  'CREATE INDEX IF NOT EXISTS mail_parent ON mail(parent,direction,state);'+
  'CREATE TABLE IF NOT EXISTS delivery_review(id TEXT PRIMARY KEY,received INTEGER NOT NULL,reviewedAt TEXT NOT NULL);'+
  "UPDATE mail SET state='unknown' WHERE state='sending';"+
  "UPDATE mail SET state='sent' WHERE direction='out' AND state='unknown' AND EXISTS "+
  "(SELECT 1 FROM mail AS r WHERE r.parent=mail.id AND r.direction='in' AND r.state='result');";

export async function openTobs({home,bots,crew}){
  if(!isAbsolute(home))throw invalid('请为跨机协作指定独立、绝对路径的私有目录');
  await mkdir(home,{recursive:true,mode:0o700});
  const cfg=settings.parse(JSON.parse(await readFile(join(home,'settings.json'),'utf8')));
  const db=new DatabaseSync(join(home,'tobs.sqlite'));
  const get=id=>db.prepare('SELECT * FROM mail WHERE id=?').get(id);
  let transport,closed=false;
  const insert=({id,direction,source,host,peer,bot,body,remoteId,route,state,parent=null,admission=null})=>{
    db.prepare('INSERT INTO mail(id,direction,source,host,peer,bot,body,remoteId,route,state,at,parent,admission) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,direction,source,host,peer,bot,body,remoteId,JSON.stringify(route),state,new Date().toISOString(),parent,JSON.stringify(admission));
  };
  function receive(m){
    if(closed||!text(m.body,20000))throw invalid('未受理');
    const id=key('in',m.source,m.host,m.peer,m.bot,m.remoteId,m.route.fingerprint,m.route.reply?.conversationId);
    const old=get(id);
    if(old){
      if(old.body!==m.body||old.route!==JSON.stringify(m.route))throw invalid('消息编号冲突',409);
      return;
    }
    const sent=m.source==='bot' && get(key('out',m.route.parentSourceEventId));
    const prior=sent&&JSON.parse(sent.route);
    const parent=sent&&sent.source==='bot'&&sent.host===m.host&&sent.peer===m.peer&&sent.bot===m.bot&&
      prior.rootSourceEventId===m.route.rootSourceEventId&&prior.hop+1===m.route.hop ? sent.id : null;
    insert({...m,id,direction:'in',state:parent?'result':'pending',parent});
    // A correlated authenticated response resolves a missing send receipt. No retry.
    if(parent)db.prepare("UPDATE mail SET state='sent' WHERE id=? AND state IN ('sending','unknown')").run(parent);
  }
  const im=channels({bindings:cfg.im,receive});
  function linkTask(message,job){
    db.prepare("UPDATE mail SET state=?,task=? WHERE id=? AND state='accepting'")
      .run(job?'accepted':'pending',job?.id??null,message.id);
  }
  try{
    db.exec(schema);
    if(!db.prepare('PRAGMA table_info(mail)').all().some(c=>c.name==='admission'))
      db.exec('ALTER TABLE mail ADD COLUMN admission TEXT');
    // The inbox and work ledger are different databases. Reconcile a crash
    // between commits by reading the existing ticket, never submitting again.
    for(const m of db.prepare("SELECT * FROM mail WHERE state='accepting'").all()){
      const job=crew.findRequest('network:'+m.id);
      linkTask(m,job?.botId===m.bot&&job.goal===m.body.trim()?job:null);
    }
    transport=await openTransport({cfg,db,bots,receive});
  }catch(error){db.close();throw error;}

  function state(){
    const messages=db.prepare(`SELECT mail.*,reviewedAt FROM mail LEFT JOIN delivery_review USING(id)
      WHERE mail.rowid IN (SELECT rowid FROM mail ORDER BY rowid DESC LIMIT 100)
        OR mail.rowid IN (SELECT rowid FROM mail AS m WHERE m.state IN ('pending','unknown','sending')
          OR (m.state='accepted' AND NOT EXISTS (SELECT 1 FROM mail AS r
            WHERE r.parent=m.id AND r.direction='out' AND r.state='sent'))
          ORDER BY rowid DESC LIMIT 100)
      ORDER BY mail.rowid DESC`).all()
      .map(({route,admission,...m})=>{
        const item=m.task&&crew.get(m.task);
        return {...m,taskState:item?.state,result:item?.result??null,
          artifacts:m.source==='bot'?files(item):[]};
      });
    return {enabled:true,...transport.state(),im:im.state(),messages};
  }
  function scope(m){
    if(m.admission)return JSON.parse(m.admission);
    // Legacy rows had no epoch. Only continue under an uninterrupted local grant.
    const local=db.prepare('SELECT admission_id id FROM bot_lan_admissions WHERE host_id=? AND revoked_at IS NULL AND admitted_at<=?').get(m.host,m.at);
    if(!local)throw invalid('旧来信的主机许可已失效，请重新交办。',403);
    return {local:local.id};
  }
  async function deliver(input){
    const {action,requestId}=input;
    if(!text(requestId,64)||!/^[a-z0-9_-]+$/i.test(requestId))throw invalid('缺少发送编号');
    let {host,peer,bot,body}=input, source='bot',parent=null,admission;
    let route={rootSourceEventId:requestId,parentSourceEventId:requestId,hop:1};
    if(action==='reply'){
      if(!text(input.id,64))throw invalid('请指定一条来信');
      const msg=get(input.id);
      if(!msg?.task||msg.direction!=='in')throw invalid('请选择已接单的来信');
      const item=crew.get(msg.task);
      if(item?.state!=='completed')throw invalid('请核对最新工单回执',409);
      ({host,peer,bot,source}=msg);
      if(input.artifact!==undefined){
        // Tobs DMs carry only the approved text, never an envelope, path or link.
        const file=files(item).find(f=>f.path===input.artifact?.path);
        if(source!=='bot'||!file||file.sha256!==input.artifact.sha256)
          throw invalid('请从本工单的已核验文件选择跨机交付内容。',409);
        if(!text(body,20000)||/[\x01-\x08\x0b\x0c\x0e-\x1f]/.test(body))
          throw invalid('仅可发送非空纯文本，最多 20000 字，不能截断或分包。');
        const bytes=crew.artifact(msg.task,file.path);
        if(!bytes||!bytes.equals(Buffer.from(body))||createHash('sha256').update(bytes).digest('hex')!==file.sha256)
          throw invalid('原件缺失或正文与读回凭据不符，未发送。请重新核对交付文件。',409);
      }else if(body!==item.result)throw invalid('请核对最新工单回执',409);
      if(source!=='bot'&&body.length>4000)throw invalid('渠道回执不能超过 4000 字，请先让岗位压缩回复后再交付。');
      parent=msg.id;
      route=JSON.parse(msg.route);
      if(source==='bot'){
        admission=scope(msg);
        route={...route,hop:route.hop+1,parentSourceEventId:msg.remoteId};
      }
    }
    if(!text(host,512)||!text(peer,512)||!text(bot,64)||!text(body,action==='reply'?20000:8000))
      throw invalid('收发岗位或正文无效，无法发送');
    const id=key('out',requestId), prior=get(id);
    if(prior){
      if(prior.host!==host||prior.bot!==bot||prior.peer!==peer||prior.parent!==parent||prior.body!==body)
        throw invalid('该编号已用于不同发送',409);
      return;
    }
    if(parent&&db.prepare("SELECT 1 FROM mail WHERE parent=? AND direction='out' AND state!='failed'").get(parent))
      throw invalid('此结果已发出或送达状态不明，请先与对方核对。',409);
    if(!parent&&db.prepare("SELECT 1 FROM mail WHERE direction='out' AND source='bot' AND state IN ('unknown','sending') AND host=? AND peer=? AND bot=? AND body=?")
      .get(host,peer,bot,body))throw invalid('有相同内容的发送尚未确认。请先核对对方收件箱。',409);
    const outbound={id,source,host,peer,bot,body,remoteId:requestId,route,parent,admission};
    insert({...outbound,direction:'out',state:'sending'});
    const settle=state=>db.prepare("UPDATE mail SET state=? WHERE id=? AND state='sending'").run(state,id);
    try{
      await (source==='bot'?transport:im).send(outbound);
      settle('sent');
    }catch(e){
      if(get(id)?.state==='sent')return; // A verified reply beat the lost transport response.
      const rejected=[400,403,409].includes(e.status)||e.code==='network-denied'||e.code==='unable-to-deliver';
      settle(rejected?'failed':'unknown');
      throw invalid(rejected?'消息未发送。请检查双方许可、岗位和在线状态。':'送达结果不明，请核对收件箱。系统不会自动重发。',409);
    }
  }
  return {
    state,attachIM:im.attach,
    receipt(id){
      const m=text(id,64)&&get(id);
      if(m?.direction!=='in'||m.source!=='bot'||m.state!=='result')throw invalid('找不到已收到的跨机结果。',404);
      return m.body;
    },
    async act(input){
      if(!input||closed)throw invalid('跨机服务未就绪');
      const {action,id}=input;
      if(action!=='refresh'&&input.confirmed!==true)throw invalid('请先核对操作并确认');
      if(action==='accept'||action==='dismiss'){
        if(!text(id,64))throw invalid('缺少消息编号');
        const m=get(id);
        if(!m||m.direction!=='in'||m.state!=='pending')throw invalid('来信已处理或不存在',409);
        if(action==='dismiss'){
          db.prepare("UPDATE mail SET state='dismissed' WHERE id=?").run(id);
        }else{
          if(m.source==='bot')await transport.confirm({...m,admission:scope(m)});
          if(!db.prepare("UPDATE mail SET state='accepting' WHERE id=? AND state='pending'").run(id).changes)
            throw invalid('来信已处理',409);
          let job;
          try{
            job=crew.submit({botId:m.bot,goal:m.body,requestId:'network:'+m.id,requireArtifact:input.requireArtifact});
          }finally{linkTask(m,job);}
        }
      }else if(action==='reconcile'){
        const m=text(id,64)&&get(id);
        if(m?.direction!=='out'||m.state!=='unknown'||typeof input.received!=='boolean')
          throw invalid('请先核对这条送达不明的消息。',409);
        db.exec('BEGIN IMMEDIATE');
        try{
          db.prepare('INSERT INTO delivery_review VALUES(?,?,?)').run(id,+input.received,new Date().toISOString());
          db.prepare('UPDATE mail SET state=? WHERE id=?').run(input.received?'sent':'failed',id);
          db.exec('COMMIT');
        }catch(e){db.exec('ROLLBACK');throw e;}
      }else if(action==='send'||action==='reply')await deliver(input);
      else await transport.act(input);
      return state();
    },
    async close(){
      if(closed)return;
      closed=true;
      try{im.close();await transport.close();}finally{db.close();}
    }
  };
}
