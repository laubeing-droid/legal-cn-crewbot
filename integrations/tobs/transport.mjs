// Only the Tobs peer protocol is mounted here. CrewBot's owner HTTP API stays on loopback.
import { createServer } from 'node:http';
import { isIPv4 } from 'node:net';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { z } from 'zod';
import {
  createLanBotBridge, createLanBotDiscovery, createLanBotMembership, createTailnetBotBridge,
  createConnectBotNetwork, createConnectBotBridge, createBotNetworkRoutes, BOT_CONNECT_PATH,
  noisePublicKey, noiseFingerprint, isLanAddress, messagingPlatformIds
} from './upstream.mjs';

const attachmentCapability='crewbot-attachment';
const localAddress = v => isIPv4(v) && (isLanAddress(v) || v === '127.0.0.1');
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const slug = z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const keyHex = z.string().regex(/^[a-f0-9]{64}$/);
const peerSchema = z.object({
  hostId: id, publicKey: keyHex, name: z.string().min(1).max(128),
  origin: z.string().refine(s => {
    try {
      const u = new URL(s);
      return u.protocol === 'http:' && u.origin === s && localAddress(u.hostname) && !!u.port;
    } catch { return false; }
  })
}).strict();

export const settings = z.object({
  name: z.string().min(1).max(128).default('CrewBot'),
  address: z.string().refine(localAddress).default('127.0.0.1'),
  port: z.int().min(0).max(65535).default(8767),
  discovery: z.boolean().default(false),
  publish: z.array(slug).max(64).default([]),
  tailscale: z.boolean().default(false),
  connect: z.object({
    relay: z.string().url().refine(s => s.startsWith('https://') && new URL(s).origin === s),
    localId: z.string().regex(/^h[a-z2-7]{12}$/), accountId: id
  }).strict().optional(),
  im: z.array(z.object({
    platform: z.enum(messagingPlatformIds), botId: id, accountRef: z.string().min(1),
    fingerprint: keyHex, senders: z.array(z.string().min(1)).min(1),
    conversations: z.array(z.string().min(1)).min(1)
  }).strict()).max(64).default([])
}).strict();

export const invalid = (message, status=400) => Object.assign(new Error(message),{status});

export async function openTransport({db, cfg, bots, receive, readAttachment, tailnet, ports}) {
  db.exec('CREATE TABLE IF NOT EXISTS local_host(secret BLOB NOT NULL);'+
    'CREATE TABLE IF NOT EXISTS peers(host_id TEXT PRIMARY KEY, config TEXT NOT NULL);'+
    'CREATE TABLE IF NOT EXISTS bot_lan_admissions(host_id TEXT PRIMARY KEY, public_key TEXT NOT NULL,'+
    ' admission_id TEXT NOT NULL, name TEXT NOT NULL, admitted_at TEXT NOT NULL, revoked_at TEXT);');
  const secret = db.prepare('SELECT secret FROM local_host').get()?.secret ?? randomBytes(32);
  if (!db.prepare('SELECT 1 FROM local_host').get()) db.prepare('INSERT INTO local_host VALUES(?)').run(secret);
  const publicKey=Buffer.from(noisePublicKey(secret)).toString('hex');
  const identity={hostId:'cb-'+publicKey.slice(0,32),publicKey,name:cfg.name};
  const fingerprint=key=>noiseFingerprint(Buffer.from(key,'hex'));
  const directory=()=>bots().filter(b=>cfg.publish.includes(b.id)&&['synthetic','api'].includes(b.backend))
    .map(b=>({hostId:identity.hostId,botSlug:b.id,displayName:b.name,device:{model:null,platform:process.platform},capabilities:readAttachment?[attachmentCapability]:[]}));
  const peers=()=>db.prepare('SELECT config FROM peers').all().map(p=>peerSchema.parse(JSON.parse(p.config)));
  const knownKey=host=>admission.get(host)?.publicKey;
  const admission=createLanBotMembership({
    database:{read:fn=>fn(db),transaction:fn=>db.isTransaction ? fn(db) : transaction(fn)},
    candidate:host=>peers().find(p=>p.hostId===host),knownKey
  });
  function transaction(fn){
    db.exec('BEGIN IMMEDIATE');
    try{ const value=fn(db); db.exec('COMMIT'); return value; }
    catch(error){ db.exec('ROLLBACK'); throw error; }
  }
  function authorize(host,key){
    const current=key&&admission.current(host,key);
    if(!current)throw invalid('请核对对方公钥并先批准这台主机。',403);
    return current;
  }
  const options={
    hostId:identity.hostId,key:async()=>Uint8Array.from(secret),directory,knownKey,
    async receive(sender,message){
      const local=authorize(sender.hostId,sender.hostKey);
      if(sender.botSlug!==message.senderBotSlug || !directory().some(b=>b.botSlug===message.recipientBotSlug))
        throw invalid('岗位不可用',403);
      receive({source:'bot', host:sender.hostId, peer:sender.botSlug, bot:message.recipientBotSlug,
        body:message.body, attachment:message.attachment, remoteId:message.id, route:message.causation,
        admission:{local:local.id,remote:sender.membership?.remoteAdmissionId}});
    }
  };
  const discovery=createLanBotDiscovery({identity:async()=>identity});
  const lan=createLanBotBridge({...options,peers,admission,readAttachment});
  async function fileContact({host,peer,bot,admission:scope}){
    if(!directory().some(c=>c.botSlug===bot))throw invalid('本机未开放这个岗位',403);
    authorize(host,knownKey(host));
    await lan.refresh();
    const contact=lan.contacts().find(c=>c.hostId===host&&c.botSlug===peer);
    assertContact(contact,scope);
    if(!contact.capabilities.includes(attachmentCapability)||!contact.membership?.remoteAdmissionId)
      throw invalid('对方未启用附件，请确认双方使用新版 CrewBot 并能通过私网直连。',409);
    return {local:contact.membership.localAdmissionId,remote:contact.membership.remoteAdmissionId};
  }
  const routes=createBotNetworkRoutes();
  const tail=cfg.tailscale ? createTailnetBotBridge({...options,tailnet,ports,trustKey:authorize}) : null;
  // The upstream route selector refreshes before dispatch. Recheck the actual
  // selected contact there, so a fresh admission cannot authorize an old reply.
  const checks=new WeakMap();
  function assertContact(contact,scope){
    if(!contact)throw invalid('对方岗位未开放或暂时离线，请稍后刷新。',409);
    const current=authorize(contact.hostId,contact.hostKey);
    if(scope && (scope.local!==current.id || (scope.remote && scope.remote!==contact.membership?.remoteAdmissionId)))
      throw invalid('双方许可已变化，请重新交办。',409);
  }
  function attach(provider){
    routes.attach({...provider,
      // Tailnet directory() checks knownKey against the page, then omits hostKey
      // from its contact projection. Its send() rechecks the pin and Noise proof.
      contacts:()=>provider.contacts().map(c=>provider===tail?{...c,hostKey:knownKey(c.hostId)}:c),
      send(host,message){
        const contact=this.contacts().find(c=>c.hostId===host&&c.botSlug===message.recipientBotSlug);
        assertContact(contact,checks.get(message));
        return provider.send(host,message);
      }
    });
  }
  attach(lan);
  let tailStatus=tail?'starting':'off', closed=false;
  let connect=null;
  const server=createServer((req,res)=>{
    if(!localAddress(req.socket.remoteAddress)){res.writeHead(403).end();return;}
    const bridge=req.url?.startsWith(BOT_CONNECT_PATH+'/') ? connect : lan;
    if(!bridge){res.writeHead(404).end();return;}
    void bridge.handle(req,res).catch(()=>res.destroy());
  });
  const close=async()=>{
    closed=true; discovery.close(); lan.close(); connect?.close();
    if(server.listening){
      const done=once(server,'close'); server.close(); server.closeAllConnections(); await done;
    }
    await tail?.close();
    secret.fill(0);
  };
  try {
    if(cfg.connect){
      const accessToken=process.env.CREWBOT_CONNECT_ACCESS_TOKEN, relayKey=process.env.CREWBOT_CONNECT_RELAY_KEY;
      if(!accessToken||!relayKey)throw invalid('Connect 需要本机已授权的会话和中继凭据');
      const account=createConnectBotNetwork({session:async()=>({...cfg.connect,accessToken,relayKey,current:()=>!closed})});
      connect=createConnectBotBridge({...options,account});
      attach(connect);
    }
    server.listen(cfg.port,cfg.address);
    await once(server,'listening');
    if(cfg.discovery && cfg.address!=='127.0.0.1')await discovery.start(server.address().port);
    if(tail){
      attach(tail);
      try{await tail.start(); tailStatus='on';}catch{tailStatus='unavailable';}
    }
  } catch(error){await close(); throw error;}
  const self={...identity,origin:'http://'+cfg.address+':'+server.address().port};
  const contacts=()=>routes.contacts().filter(c=>c.hostKey&&admission.current(c.hostId,c.hostKey));
  return {
    state:()=>({
      self,fingerprint:fingerprint(publicKey),directory:directory(),contacts:contacts(),
      discovery:discovery.status(),tailscale:tailStatus,connect:!!connect,
      paired:peers().filter(p=>admission.current(p.hostId,p.publicKey)),
      candidates:discovery.candidates().filter(p=>!admission.current(p.hostId,p.publicKey))
    }),
    async act({action,peer,host}){
      if(action==='admit'){
        const parsed=peerSchema.safeParse(peer);
        if(!parsed.success||parsed.data.hostId===identity.hostId)throw invalid('请使用另一台主机的完整私网配对信息');
        const p=parsed.data;
        if(knownKey(p.hostId)&&knownKey(p.hostId)!==p.publicKey)throw invalid('该主机的公钥已变化，为保护历史联系已拒绝配对。',409);
        transaction(()=>{
          db.prepare('INSERT OR REPLACE INTO peers VALUES(?,?)').run(p.hostId,JSON.stringify(p));
          admission.admit(p);
        });
      }else if(action==='revoke'){
        if(!id.safeParse(host).success||!admission.revoke(host))throw invalid('这台主机不在许可名单中');
        db.prepare('DELETE FROM peers WHERE host_id=?').run(host);
        return;
      }else if(action!=='refresh')throw invalid('未知操作');
      await routes.refresh();
    },
    async confirm({host,peer,bot,admission:scope}){
      if(!directory().some(c=>c.botSlug===bot))throw invalid('本机未开放这个岗位',403);
      authorize(host,knownKey(host));
      await routes.refresh();
      assertContact(contacts().find(c=>c.hostId===host&&c.botSlug===peer),scope);
    },
    fileContact,
    async readFile(m,range){
      const part=await lan.readAttachment(m.host,m.admission,{messageId:m.remoteId,hash:m.attachment.hash,range});
      const local=authorize(m.host,knownKey(m.host));
      if(local.id!==m.admission.local||!directory().some(c=>c.botSlug===m.bot))
        throw invalid('许可或岗位已变化，接收已停止。',403);
      return part;
    },
    async send({host,peer,bot,body,remoteId,route,admission:scope,attachment}){
      if(!directory().some(c=>c.botSlug===bot))throw invalid('本机未开放这个岗位');
      const message={id:remoteId,at:new Date().toISOString(),senderBotSlug:bot,recipientBotSlug:peer,body,causation:route};
      if(attachment){
        const contact=lan.contacts().find(c=>c.hostId===host&&c.botSlug===peer);
        assertContact(contact,scope);
        return lan.send(host,{...message,attachment});
      }
      checks.set(message,scope??{local:authorize(host,knownKey(host)).id});
      await routes.send(host,message);
    },
    close
  };
}
