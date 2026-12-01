import { createServer } from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createCore } from './core.mjs';
import { runApi } from './provider.mjs';
import { resolveLeadingMentions } from './routing.mjs';
import { openCrew } from './crew/runtime.mjs';
import { openRouter } from './crew/router.mjs';

const assets = new Map([['/',['index.html','text/html; charset=utf-8']], ['/app.js',['app.js','text/javascript; charset=utf-8']], ['/style.css',['style.css','text/css; charset=utf-8']], ['/work',['work.html','text/html; charset=utf-8']], ['/work.js',['work.js','text/javascript; charset=utf-8']]]);
const privateKeys = ['baseUrl','keyEnv','protocol','store','stream'];
const originsFor = () => (process.env.PANGDUN_ALLOWED_ORIGINS || '').split(',').map(s=>s.trim()).filter(Boolean);

export function validateBots(bots, synthetic = false) {
  if (!Array.isArray(bots) || !bots.length || bots.length > 64) throw new Error('机器人配置须含 1–64 个岗位');
  const seen = new Set();
  if(bots.filter(b=>b?.primary===true).length>1)throw Error('只能指定一位默认接话人');
  return bots.map(b => {
    if (!b || typeof b !== 'object' || !/^[a-z][a-z0-9_-]{0,39}$/.test(b.id ?? '') || seen.has(b.id)) throw new Error('机器人 ID 无效或重复');
    seen.add(b.id);
    const backend = b.backend || 'api';
    if (!['api','dsh','synthetic'].includes(backend) || backend === 'synthetic' && !synthetic) throw new Error('机器人后端无效或未开启合成模式');
    for (const [field, max, required] of [['name',64,true],['role',2400,false],['model',120,false],['baseUrl',800,false],['keyEnv',100,false]]) {
      if ((b[field] !== undefined || required) && (typeof b[field] !== 'string' || b[field].length > max || required && !b[field].trim())) throw new Error('机器人配置字段无效：' + field);
    }
    if(b.primary!==undefined&&typeof b.primary!=='boolean')throw Error('primary 只能是布尔值');
    if(b.tools!==undefined&&(!Array.isArray(b.tools)||b.tools.length>2||b.tools.some(t=>!['read_file','create_file'].includes(t))||new Set(b.tools).size!==b.tools.length))throw Error('工具权限配置无效');
    if(b.protocol!==undefined&&!['responses','chat'].includes(b.protocol))throw new Error('工作流的 API 协议配置无效');
    if([b.store,b.stream].some(v=>v!==undefined&&typeof v!=='boolean'))throw new Error('store 和 stream 只能是布尔值');
    if (b.keyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.keyEnv)) throw new Error('密钥引用无效');
    return {id:b.id,name:b.name.trim(),role:b.role || '',backend,model:b.model || '',primary:b.primary===true,tools:b.tools??[],...Object.fromEntries(privateKeys.filter(k=>b[k]!==undefined).map(k=>[k,b[k]]))};
  });
}
function hash(value) { return createHash('sha256').update(value).digest(); }
function safeEqual(a,b) { return typeof a === 'string' && a.length < 400 && timingSafeEqual(hash(a),b); }
const viewRoom = r => ({...r,kind:r.kind === 'direct' ? 'dm' : r.kind,...(r.messages?{messages:r.messages.map(m=>({...m,author:m.role==='user'?'user':m.botId}))}:{}),...(r.tasks?{tasks:r.tasks.map(viewTask)}:{})});
const viewTask = t => ({...t,state:t.status});
function err(status,message) { return Object.assign(new Error(message),{status}); }
async function body(req) {
  if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type']||'')) throw err(415,'请求须用 JSON');
  let total=0, buf=[];
  for await(const chunk of req){total+=chunk.length; if(total>65536) throw err(413,'请求太大'); buf.push(chunk);}
  try { const v=JSON.parse(Buffer.concat(buf)); if(v===null || typeof v!=='object' || Array.isArray(v)) throw Error(); return v; }
  catch { throw err(400,'JSON 无效'); }
}
const wait = (ms,signal)=>new Promise((resolve,reject)=>{
  const done=()=>{signal?.removeEventListener('abort',stop);resolve();};
  const stop=()=>{clearTimeout(timer);reject(new Error('stopped'));};
  const timer=setTimeout(done,ms);
  if(signal?.aborted)stop(); else signal?.addEventListener('abort',stop,{once:true});
});
async function dispatch(input) {
  if (input.bot.backend==='api') return runApi(input);
  if (input.bot.backend==='dsh') {
    const {runDsh}=await import('./dsh.mjs');
    return runDsh(input);
  }
  const first = input.checkpoint?.stage === 1;
  if(!first){ await wait(600,input.signal); input.saveCheckpoint?.({stage:1}); }
  await wait(1600,input.signal);
  return '【合成验收，未调用真实模型】'+input.bot.name+'收到：'+input.text;
}
const isLoopbackHost = host => /^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(host);
function requestHost(req, allowed) {
  const host=req.headers.host;
  if (!host) return false;
  return isLoopbackHost(host) || allowed.some(u=>new URL(u).host===host);
}

export async function startServer({dataDir,token,bots,host='127.0.0.1',port=0,run,crewModel,analysisSources={},synthetic=false,allowedOrigins=originsFor()}) {
  if (!['127.0.0.1','::1'].includes(host)) throw new Error('只监听环回；远程请用私网中的 HTTPS 反向代理');
  if (typeof dataDir!=='string' || !dataDir) throw new Error('需要数据目录');
  if (typeof token!=='string' || token.length<16 || token.length>=300 || /\s/.test(token)) throw new Error('控制口令须为至少 16 位的非空白字符串');
  const clean=validateBots(bots,synthetic || !!run);
  const visible=clean.map(({id,name,role,backend,model,primary,tools})=>({id,name,role,backend,model,primary,tools}));
  for(const origin of allowedOrigins){
    const u=new URL(origin);
    if (u.protocol!=='https:' || u.origin!==origin) throw new Error('私网来源必须是准确的 HTTPS origin');
  }
  await mkdir(dataDir,{recursive:true,mode:0o700});
  let core, server, crew, router;
  let closed=false;
  const close=async()=>{
    if(closed)return; closed=true;
    if(server?.listening){const done=new Promise(resolve=>server.close(resolve)); server.closeAllConnections();await done;}
    try{router?.close();await crew?.close();}finally{await core?.close();}
  };
  try {
    core=createCore({dbPath:join(dataDir,'pangdun.sqlite'),bots:clean,run:run||dispatch});
    const workspaces=join(dataDir,'crewbot-workspaces');
    await mkdir(workspaces,{recursive:true,mode:0o700});
    const testModel=async ({items})=> {
      if(items.at(-1)?.kind==='result')return {text:items.at(-1).output.created?'合成任务：已写入文件并取得工具回执。':'合成任务：工具没有写入成功，请核对回执。'};
      return {call:{id:'synthetic-create',name:'create_file',args:{path:'sample-result.txt',content:'这是一份合成验收交付。\n'}}};
    };
    crew=openCrew({dbPath:join(dataDir,'crewbot-work.sqlite'),root:workspaces,bots:clean,
      model:crewModel||(synthetic?testModel:undefined)});
    router=openRouter({dbPath:join(dataDir,'crewbot-tickets.sqlite'),artifactRoot:join(dataDir,'crewbot-artifacts'),sources:analysisSources});
    const proof=hash('Bearer '+token);
    server=createServer({requestTimeout:15000,headersTimeout:10000,maxHeaderSize:8192},async(req,res)=>{
      res.setHeader('Cache-Control','no-store');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
      const json=(n,v)=>{ if(!res.destroyed){res.writeHead(n,{'content-type':'application/json; charset=utf-8'});res.end(JSON.stringify(v));} };
      try {
        if (!requestHost(req,allowedOrigins)) throw err(403,'此访问地址未获配置');
        const origin=req.headers.origin;
        if (origin && !((isLoopbackHost(req.headers.host) && origin==='http://'+req.headers.host) || (allowedOrigins.includes(origin) && new URL(origin).host===req.headers.host))) throw err(403,'此来源未获配置');
        const p=new URL(req.url,'http://localhost').pathname;
        if(req.method==='GET'&&assets.has(p)){
          const [name,type]=assets.get(p);
          const bytes=await readFile(new URL('../public/'+name,import.meta.url));
          res.writeHead(200,{'content-type':type});return res.end(bytes);
        }
        if (!p.startsWith('/api/')) throw err(404,'未找到');
        if (!safeEqual(req.headers.authorization,proof)) throw err(401,'先输入控制口令');
        if(req.method==='GET'&&p==='/api/tickets')return json(200,{sources:router.sources(),tickets:router.recent()});
        if(req.method==='POST'&&p==='/api/tickets')return json(202,router.initial(await body(req)));
        const ticket=/^\/api\/tickets\/([^/]+)(?:\/(final|artifacts)(?:\/([^/]+))?)?$/.exec(p);
        if(ticket){
          const id=decodeURIComponent(ticket[1]);
          if(req.method==='GET'&&!ticket[2]){const item=router.get(id);return item?json(200,item):json(404,{error:'Ticket 不存在'});}
          if(req.method==='POST'&&ticket[2]==='final'&&!ticket[3])return json(200,router.finalize(id));
          if(req.method==='GET'&&ticket[2]==='artifacts'&&ticket[3])return json(200,await router.artifact(id,decodeURIComponent(ticket[3])));
        }
        const inbox=/^\/api\/threads\/([^/]+)\/events$/.exec(p);
        if(req.method==='POST'&&inbox)return json(202,router.onThread(decodeURIComponent(inbox[1]),await body(req)));
        if(req.method==='GET'&&p==='/api/work')return json(200,{tasks:crew.recent()});
        if(req.method==='POST'&&p==='/api/work')return json(202,crew.submit(await body(req)));
        const work=/^\/api\/work\/([^/]+)(?:\/(approval|events))?$/.exec(p);
        if(work){
          const id=decodeURIComponent(work[1]);
          if(req.method==='POST'&&work[2]==='approval')return json(200,crew.approve(id,await body(req)));
          if(req.method==='GET'&&work[2]==='events'){
            const rows=crew.events(id);
            res.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8'});
            return res.end(rows.map(v=>JSON.stringify(v)).join('\n')+'\n');
          }
          if(req.method==='GET'&&!work[2]){const item=crew.get(id);return item?json(200,item):json(404,{error:'找不到任务'});}
        }
        if(req.method==='GET'&&p==='/api/state')return json(200,{bots:visible,rooms:core.listRooms().map(viewRoom)});
        if(req.method==='POST'&&p==='/api/groups')return json(201,viewRoom(core.createGroup(await body(req))));
        let m=/^\/api\/rooms\/([^/]+)(\/messages)?$/.exec(p);
        if(m){
          const id=decodeURIComponent(m[1]);
          if(req.method==='GET'&&!m[2]){const room=core.getRoom(id);return room?json(200,viewRoom(room)):json(404,{error:'未找到会话'});}
          if(req.method==='POST'&&m[2]){
            let {text,botId,botIds,requestId,sourceTaskId}=await body(req);
            if(!botId && botIds===undefined && typeof text==='string' && text.startsWith('@')){
              const room=core.getRoom(id);
              if(room?.kind==='group'){
                const mentions=resolveLeadingMentions(text,room.members,visible);
                if(mentions.length===0)throw err(400,'找不到明确的群成员；请从接话人列表选');
                if(mentions.length===1)botId=mentions[0]; else botIds=mentions;
              }
            }
            if(botIds!==undefined){
              if(botId||sourceTaskId)throw err(400,'只能指定一种接话方式；转交须单独选一个人');
              return json(202,{tasks:core.submitMany({roomId:id,text,botIds,requestId}).map(viewTask)});
            }
            return json(202,viewTask(core.submit({roomId:id,text,botId,requestId,sourceTaskId})));
          }
        }
        m=/^\/api\/tasks\/([^/]+)(?:\/(stop|resume))?$/.exec(p);
        if(m){
          const id=decodeURIComponent(m[1]);
          if(req.method==='GET'&&!m[2]){const t=core.getTask(id);return t?json(200,viewTask(t)):json(404,{error:'未找到任务'});}
          if(req.method==='POST'&&m[2])return json(200,viewTask(core[m[2]](id)));
        }
        throw err(404,'未找到');
      }catch(e){const code=e instanceof URIError?400:Number(e.status);json(code>=400&&code<500?code:500,{error:code>=400&&code<500?e.message:'本地服务出错；请核对版本和状态'});}
    });
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen({host,port},()=>{server.off('error',fail);ok();});});
    const address=server.address();
    return {url:'http://'+(host==='::1'?'[::1]':host)+':'+address.port,close};
  }catch(e){await close();throw e;}
}
