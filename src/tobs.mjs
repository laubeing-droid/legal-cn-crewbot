// Optional bridge: only explicit owner actions cross the boundaries between a peer,
// the local work ledger and an external recipient. No incoming DM is a tool grant.
import {DatabaseSync} from 'node:sqlite';
import {mkdir,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {isAbsolute,join} from 'node:path';
import {openTransport,settings,invalid} from '../integrations/tobs/transport.mjs';
import {channels} from '../integrations/tobs/channels.mjs';

const key=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const text=(s,n)=>typeof s==='string'&&s.trim().length>0&&s.length<=n;
const schema=
  'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;'+
  'CREATE TABLE IF NOT EXISTS mail(id TEXT PRIMARY KEY, direction TEXT, source TEXT, host TEXT,'+
  ' peer TEXT, bot TEXT, body TEXT, remoteId TEXT, route TEXT, state TEXT, at TEXT, task TEXT, parent TEXT);'+
  "UPDATE mail SET state='unknown' WHERE state='sending';";

export async function openTobs({home,bots,crew}){
  if(!isAbsolute(home))throw invalid('请为跨机协作指定独立、绝对路径的私有目录');
  await mkdir(home,{recursive:true,mode:0o700});
  const cfg=settings.parse(JSON.parse(await readFile(join(home,'settings.json'),'utf8')));
  const db=new DatabaseSync(join(home,'tobs.sqlite'));
  const get=id=>db.prepare('SELECT * FROM mail WHERE id=?').get(id);
  let transport,closed=false;
  const insert=({id,direction,source,host,peer,bot,body,remoteId,route,state,parent=null})=>{
    db.prepare('INSERT INTO mail(id,direction,source,host,peer,bot,body,remoteId,route,state,at,parent) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,direction,source,host,peer,bot,body,remoteId,JSON.stringify(route),state,new Date().toISOString(),parent);
  };
  function receive(m){
    if(closed||!text(m.body,20000))throw invalid('未受理');
    const id=key('in',m.source,m.host,m.peer,m.bot,m.remoteId,m.route.fingerprint,m.route.reply?.conversationId);
    const old=get(id);
    if(old){
      if(old.body!==m.body||old.route!==JSON.stringify(m.route))throw invalid('消息编号冲突',409);
      return;
    }
    const parent=m.source==='bot' ? db.prepare("SELECT id FROM mail WHERE direction='out' AND source='bot' AND host=? AND peer=? AND bot=? AND remoteId=?")
      .get(m.host,m.peer,m.bot,m.route.parentSourceEventId)?.id : undefined;
    insert({...m,id,direction:'in',state:parent?'result':'pending',parent});
  }
  const im=channels({bindings:cfg.im,receive});
  try{
    db.exec(schema);
    transport=await openTransport({cfg,db,bots,receive});
  }catch(error){db.close();throw error;}

  function state(){
    const messages=db.prepare('SELECT * FROM mail ORDER BY rowid DESC LIMIT 100').all()
      .map(({route,...m})=>{
        const item=m.task&&crew.get(m.task);
        return {...m,taskState:item?.state,result:item?.result??null};
      });
    return {enabled:true,...transport.state(),im:im.state(),messages};
  }
  async function deliver(input){
    const {action,requestId}=input;
    if(!text(requestId,64)||!/^[a-z0-9_-]+$/i.test(requestId))throw invalid('缺少发送编号');
    let {host,peer,bot,body}=input, source='bot',parent=null;
    let route={rootSourceEventId:requestId,parentSourceEventId:requestId,hop:1};
    if(action==='reply'){
      if(!text(input.id,64))throw invalid('请指定一条来信');
      const msg=get(input.id);
      if(!msg?.task||msg.direction!=='in')throw invalid('请选择已接单的来信');
      const item=crew.get(msg.task);
      if(!item||item.state!=='completed'||body!==item.result)throw invalid('请核对最新工单回执',409);
      ({host,peer,bot,source}=msg);
      if(source!=='bot'&&body.length>4000)throw invalid('渠道回执不能超过 4000 字，请先让岗位压缩回复后再交付。');
      parent=msg.id;
      route=JSON.parse(msg.route);
      if(source==='bot')route={...route,hop:route.hop+1,parentSourceEventId:msg.remoteId};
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
    const outbound={id,source,host,peer,bot,body,remoteId:requestId,route,parent};
    insert({...outbound,direction:'out',state:'sending'});
    const settle=state=>db.prepare('UPDATE mail SET state=? WHERE id=?').run(state,id);
    try{
      await (source==='bot'?transport:im).send(outbound);
      settle('sent');
    }catch(e){
      const rejected=e.status===400||e.status===409||e.code==='network-denied'||e.code==='unable-to-deliver';
      settle(rejected?'failed':'unknown');
      throw invalid(rejected?'消息未发送。请检查双方许可、岗位和在线状态。':'送达结果不明，请核对收件箱。系统不会自动重发。',409);
    }
  }
  return {
    state,attachIM:im.attach,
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
          if(m.source==='bot'&&!transport.state().paired.some(p=>p.hostId===m.host))throw invalid('主机许可已撤回',403);
          const job=crew.submit({botId:m.bot,goal:m.body,requestId:'network:'+m.id});
          db.prepare("UPDATE mail SET state='accepted',task=? WHERE id=?").run(job.id,id);
        }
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
