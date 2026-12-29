import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { commit, streamAttachment, ATTACHMENT_MAX } from './crew/attachments.mjs';
import { readFile, mkdir, open, rename, unlink, lstat, realpath } from 'node:fs/promises';
import { join, sep, resolve } from 'node:path';
import { hostname } from 'node:os';
import { createCore } from './core.mjs';
import { runApi, modelCredentialIssue } from './provider.mjs';
import { resolveLeadingMentions } from './routing.mjs';
import { openEvents } from './events.mjs';
import { openCrew } from './crew/runtime.mjs';
import { openRouter } from './crew/router.mjs';
import { openMemory } from './crew/memory.mjs';
import { openTeam } from './crew/team.mjs';
import { nextModel } from './crew/model.mjs';
import { createConcurrencyGate } from './crew/limits.mjs';
import { useTool } from './crew/workspace.mjs';
import { runLocalTool } from './crew/local-exec.mjs';
import { openRoutines } from './crew/routines.mjs';
import { openLedger } from './ledger.mjs';
import { ACTIONS } from './crew/actions.mjs';
import { webFetch, webSearch } from './crew/webtools.mjs';
import { registerTicketRoutes } from './tickets-routes.mjs';
import { runCommand } from './crew/command.mjs';
import { webhookPost } from './crew/outbound.mjs';
import { mcpCall, closeMcpSessions } from './crew/mcp.mjs';
import { computerUse } from './crew/computer.mjs';
import { browserAction, closeBrowser } from './crew/browser.mjs';
import { accept as wsAccept } from './crew/ws.mjs';
import { openDevices } from './devices.mjs';
import { createVoiceHub } from './crew/voice.mjs';

const assets = new Map([['/',['index.html','text/html; charset=utf-8']], ['/app.js',['app.js','text/javascript; charset=utf-8']], ['/shared.js',['shared.js','text/javascript; charset=utf-8']], ['/style.css',['style.css','text/css; charset=utf-8']], ['/work',['work.html','text/html; charset=utf-8']], ['/work.js',['work.js','text/javascript; charset=utf-8']], ['/bots',['bots.html','text/html; charset=utf-8']], ['/bots.js',['bots.js','text/javascript; charset=utf-8']], ['/team',['team.html','text/html; charset=utf-8']], ['/team.js',['team.js','text/javascript; charset=utf-8']], ['/routines',['routines.html','text/html; charset=utf-8']], ['/routines.js',['routines.js','text/javascript; charset=utf-8']]]);
assets.set('/devices.js',['devices.js','text/javascript; charset=utf-8']);
assets.set('/vad.js',['vad.js','text/javascript; charset=utf-8']);
for(const page of ['overview','network']){
  assets.set('/'+page,[page+'.html','text/html; charset=utf-8']);
  assets.set('/'+page+'.js',[page+'.js','text/javascript; charset=utf-8']);
}
const privateKeys = ['reasoningEffort','baseUrl','keyEnv','protocol','store','stream','maxOutputTokens','chatTokenField'];
const originsFor = () => (process.env.PANGDUN_ALLOWED_ORIGINS || '').split(',').map(s=>s.trim()).filter(Boolean);
const TOOL_NAMES = Object.keys(ACTIONS);
const cleanWebhook = u => {
  try { const x = new URL(u); return (x.protocol === 'https:' || x.protocol === 'http:') && !x.username && !x.password && !x.hash && u.length <= 2048 && x.href === u; }
  catch { return false; }
};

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
    if(b.reasoningEffort!==undefined&&!['low','medium','high'].includes(b.reasoningEffort))throw Error('推理强度无效');
    if(b.maxOutputTokens!==undefined&&(!Number.isSafeInteger(b.maxOutputTokens)||b.maxOutputTokens<64||b.maxOutputTokens>8192))throw Error('maxOutputTokens 需介于 64 和 8192');
    if(b.chatTokenField!==undefined&&!['max_tokens','max_completion_tokens'].includes(b.chatTokenField))throw Error('chatTokenField 配置无效');
    if(b.primary!==undefined&&typeof b.primary!=='boolean')throw Error('primary 只能是布尔值');
    if(b.notify!==undefined&&typeof b.notify!=='boolean')throw Error('notify 只能是布尔值');
    if(b.auto_run!==undefined&&typeof b.auto_run!=='boolean')throw Error('auto_run 只能是布尔值');
    if(b.webSearch!==undefined&&typeof b.webSearch!=='boolean')throw Error('webSearch 只能是布尔值');
    if(b.title!==undefined&&(typeof b.title!=='string'||b.title.length>120))throw Error('机器人配置字段无效：title');
    if(b.avatar!==undefined&&(typeof b.avatar!=='string'||b.avatar.length>64))throw Error('机器人配置字段无效：avatar');
    if(b.visibility!==undefined&&!['visible','hidden'].includes(b.visibility))throw Error('可见性只能是 visible 或 hidden');
    // 工具白名单改注册表枚举；默认仍零工具。
    if(b.tools!==undefined&&(!Array.isArray(b.tools)||b.tools.length>TOOL_NAMES.length||b.tools.some(t=>!TOOL_NAMES.includes(t))||new Set(b.tools).size!==b.tools.length))throw Error('工具权限配置无效');
    if(b.protocol!==undefined&&!['responses','chat'].includes(b.protocol))throw new Error('工作流的 API 协议配置无效');
    if([b.store,b.stream].some(v=>v!==undefined&&typeof v!=='boolean'))throw new Error('store 和 stream 只能是布尔值');
    if (b.keyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.keyEnv)) throw new Error('密钥引用无效');
    if(b.commands!==undefined&&(!Array.isArray(b.commands)||b.commands.length>20||b.commands.some(c=>typeof c!=='string'||!c.trim()||c.length>200)))throw Error('命令模板白名单配置无效');
    if(b.webhooks!==undefined&&(!Array.isArray(b.webhooks)||b.webhooks.length>8||b.webhooks.some(u=>!cleanWebhook(u))))throw Error('webhook 白名单配置无效');
    if(b.mcp!==undefined&&(!Array.isArray(b.mcp)||b.mcp.length>4||b.mcp.some(s=>!s||typeof s.name!=='string'||!/^[a-z][a-z0-9_-]{0,39}$/.test(s.name)||typeof s.command!=='string'||!s.command.trim()||s.command.length>200||(s.args!==undefined&&(!Array.isArray(s.args)||s.args.length>12||s.args.some(a=>typeof a!=='string'||a.length>200))))))throw Error('MCP 服务器配置无效');
    if(b.browser!==undefined&&(!b.browser||typeof b.browser!=='object'||Array.isArray(b.browser)||typeof b.browser.executable!=='string'||!b.browser.executable.trim()||b.browser.executable.length>400))throw Error('浏览器配置无效');
    // 语音通道（岗位级）：provider 枚举 doubao-realtime；voiceId ≤40；keyEnv 规则同 keyEnv；
    // model 枚举取豆包端到端 API 文档（1.2.1.1=O2.0、2.2.0.0=SC2.0）。
    if(b.voice!==undefined){
      const v=b.voice;
      if(!v||typeof v!=='object'||Array.isArray(v)||v.provider!=='doubao-realtime')throw Error('语音通道配置无效');
      if(v.voiceId!==undefined&&(typeof v.voiceId!=='string'||!v.voiceId.trim()||v.voiceId.length>40))throw Error('音色配置无效');
      if(v.keyEnv!==undefined&&(typeof v.keyEnv!=='string'||!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(v.keyEnv)))throw Error('语音密钥引用无效');
      if(v.model!==undefined&&(typeof v.model!=='string'||!['1.2.1.1','2.2.0.0'].includes(v.model)))throw Error('语音模型版本无效（可选 1.2.1.1、2.2.0.0）');
    }
    return {id:b.id,name:b.name.trim(),role:b.role || '',backend,model:b.model || '',primary:b.primary===true,notify:b.notify===true,tools:b.tools??[],
      ...(b.auto_run!==undefined?{auto_run:b.auto_run===true}:{}),
      ...(b.webSearch!==undefined?{webSearch:b.webSearch===true}:{}),
      ...(b.title!==undefined?{title:b.title}:{}),
      ...(b.avatar!==undefined?{avatar:b.avatar}:{}),
      ...(b.visibility!==undefined?{visibility:b.visibility}:{}),
      ...(b.commands!==undefined?{commands:b.commands}:{}),...(b.webhooks!==undefined?{webhooks:b.webhooks}:{}),
      ...(b.mcp!==undefined?{mcp:b.mcp}:{}),...(b.browser!==undefined?{browser:b.browser}:{}),
      ...(b.voice!==undefined?{voice:{provider:'doubao-realtime',...(b.voice.voiceId!==undefined?{voiceId:b.voice.voiceId}:{}),...(b.voice.keyEnv!==undefined?{keyEnv:b.voice.keyEnv}:{}),...(b.voice.model!==undefined?{model:b.voice.model}:{})}}:{}),
      ...Object.fromEntries(privateKeys.filter(k=>b[k]!==undefined).map(k=>[k,b[k]]))};
  });
}
function hash(value) { return createHash('sha256').update(value).digest(); }
function safeEqual(a,b) { return typeof a === 'string' && a.length < 400 && timingSafeEqual(hash(a),b); }
const viewRoom = r => ({...r,kind:r.kind === 'direct' ? 'dm' : r.kind,...(r.messages?{messages:r.messages.map(m=>({...m,author:m.role==='user'?'user':m.botId}))}:{}),...(r.tasks?{tasks:r.tasks.map(viewTask)}:{})});
const viewTask = t => ({...t,state:t.status});
function err(status,message) { return Object.assign(new Error(message),{status}); }
// 附件暂存等路由需要原始字节体（20MiB 级），不走 body() 的 JSON 解析。
async function rawBody(req, maxBytes) {
  return await new Promise((ok, bad) => {
    const chunks = []; let total = 0;
    req.on('data', c => { total += c.length; if (total > maxBytes) { bad(Object.assign(new Error('请求太大'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', bad);
  });
}
// 产物流式下载上限：超 64KiB 或非文本的产物可直出，64MiB 以上仍拒绝。
const WORK_ARTIFACT_MAX = 64 * 1024 * 1024;
// 工作区产物流式下载：workspace.mjs 未导出 rooted/readBounded（本任务不改它），
// 此处按同口径镜像安全校验，防符号链接跳出不被削弱：相对路径段规则 → 工作区目录本身
// 非链接且未重定向 → 逐段普通目录（非符号链接、realpath 一致）→ 最终普通文件且 nlink=1
// → O_NOFOLLOW 打开并回比 dev/ino（防打开瞬间被换）。错误时销毁 fd/stream，不吞错误。
async function streamWorkArtifact(res, home, wanted, disposition) {
  if (typeof wanted !== 'string' || wanted.length > 240 || wanted.includes('\\')) throw err(400, '路径必须是工作区内的相对路径');
  const parts = wanted.split('/');
  if (parts.length > 6 || parts.some(s => !s || s.length > 64 || !/^[-\p{L}\p{N}_][-\p{L}\p{N}_. ]*$/u.test(s) || /[ .]$/.test(s) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s))) throw err(400, '路径包含不允许的段');
  let homeStat;
  try { homeStat = await lstat(home); } catch (e) {
    if (e?.code === 'ENOENT') throw err(404, '该岗位工作区内没有这个文件');
    throw err(400, '路径无效：' + (e?.message ?? e));
  }
  if (!homeStat.isDirectory() || homeStat.isSymbolicLink()) throw err(400, '工作区经过了非普通目录');
  let base;
  try { base = await realpath(home); } catch (e) { throw err(400, '路径无效：' + (e?.message ?? e)); }
  if (resolve(base) !== resolve(home)) throw err(400, '工作区不可重定向');
  let parent = base;
  for (const s of parts.slice(0, -1)) {
    parent = join(parent, s);
    let st;
    try { st = await lstat(parent); } catch (e) {
      if (e?.code === 'ENOENT') throw err(404, '该岗位工作区内没有这个文件');
      throw err(400, '路径无效：' + (e?.message ?? e));
    }
    if (!st.isDirectory() || st.isSymbolicLink() || resolve(await realpath(parent)) !== resolve(parent)) throw err(400, '路径不在普通工作区目录内');
  }
  const full = join(parent, parts.at(-1));
  if (!full.startsWith(base + sep)) throw err(400, '范围外路径');
  let st;
  try { st = await lstat(full); } catch (e) {
    if (e?.code === 'ENOENT') throw err(404, '该岗位工作区内没有这个文件');
    throw err(400, '路径无效：' + (e?.message ?? e));
  }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) throw err(400, '只允许下载工作区内非链接的普通文件');
  return streamAttachment(res,{absolute:full,dev:st.dev,ino:st.ino},disposition,WORK_ARTIFACT_MAX);
}
// B3 密封推送信封上限：超出即截断，信封只有 kind/title/body/deepLink 四个字段。
export const NOTIFY_CAPS = Object.freeze({ title: 60, body: 200, deepLink: 200 });
const ROUTINE_BLOCK_NOTES = {
  paused_blocked: '岗位变化或前次受阻，例程已暂停待查',
  skipped_stale: '停机错过多期，不补发旧任务',
  deliver_failed: '投递未取得回执，例程已暂停',
};
// B3 通知分类：紧急三类（待审批/例程失败/私聊新消息）出中继密封推，其余事件只进事件流。
// 例程 topic 契约（W3 例程工人）：routine.fired/routine.blocked，payload
// {routineId,runId,outcome,ticketId}；runtime 侧 fired 另有 {taskId,botId,roomId,routineId} 形。
// fired 不是失败，只记录不推；返回 null 表示不推。
export function classifyNotify(topic, payload = {}, ctx = {}) {
  const roomLink = id => '/#room=' + encodeURIComponent(id);
  if (topic === 'approval.required') {
    const who = ctx.botName?.(payload.botId) ?? '';
    const what = [payload.name, payload.path].filter(Boolean).join('：');
    return { kind: 'approval', title: '需要你审批',
      body: String(payload.reason || (who ? who + ' ' : '') + '请求 ' + (what || '一次操作')).slice(0, NOTIFY_CAPS.body),
      deepLink: payload.roomId ? roomLink(payload.roomId) : '/work', roomId: payload.roomId ?? null };
  }
  if (topic === 'routine.blocked') {
    const room = payload.ticketId ? ctx.ticketRoom?.(payload.ticketId) ?? null : null;
    // 契约 kind 枚举：'approval'|'question'|'message'；例程受阻是「要人来处理的问题」。
    return { kind: 'question', title: '例程受阻',
      body: String(ROUTINE_BLOCK_NOTES[payload.outcome] || '例程未能继续，需要人工处理').slice(0, NOTIFY_CAPS.body),
      deepLink: room ? roomLink(room) : '/routines', roomId: room };
  }
  // @me：私聊里发给我的新消息。群内机器人互相讨论不推，未读徽标足够。
  if (topic === 'message.created' && payload.role === 'assistant' && payload.roomId && ctx.roomKind?.(payload.roomId) === 'direct') {
    return { kind: 'message', title: String(ctx.botName?.(payload.botId) ?? '新消息').slice(0, NOTIFY_CAPS.title),
      body: String(payload.text ?? '').slice(0, NOTIFY_CAPS.body), deepLink: roomLink(payload.roomId), roomId: payload.roomId };
  }
  return null;
}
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
async function dispatch(input, push = () => {}) {
  if (input.bot.backend==='api') return runApi({...input,
    // 聊天流式：provider 逐段发 delta（上限分段）；不支持的走 phase（生成中→完成）。
    onPhase:phase=>push('task.phase',{taskId:input.taskId,roomId:input.roomId,botId:input.botId,phase}),
    onDelta:delta=>push('task.delta',{taskId:input.taskId,roomId:input.roomId,botId:input.botId,delta})});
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

export async function startServer({dataDir,token,bots,host='127.0.0.1',port=0,run,crewModel,analysisSources={},modelConcurrency=3,isolatedReads=process.env.CREWBOT_ISOLATED_READS==='1',memoryKey=process.env.CREWBOT_MEMORY_KEY,synthetic=false,allowedOrigins=originsFor(),pushSealed,voiceDeps={}}) {
  if (!['127.0.0.1','::1'].includes(host)) throw new Error('只监听环回；远程请用私网中的 HTTPS 反向代理');
  if (typeof dataDir!=='string' || !dataDir) throw new Error('需要数据目录');
  if (typeof token!=='string' || token.length<16 || token.length>=300 || /\s/.test(token)) throw new Error('控制口令须为至少 16 位的非空白字符串');
  let clean=validateBots(bots,synthetic || !!run);
  const rosterPath=join(dataDir,'crewbot-bots.json');
  let revision=0, writer=Promise.resolve();
  try{
    const managed=await readFile(rosterPath,'utf8');
    if(managed.length>524288)throw Error('岗位配置盘点超出上限');
    const record=JSON.parse(managed);
    if(!Number.isInteger(record.revision)||record.revision<1)throw Error('岗位配置版本无效');
    clean=validateBots(record.bots,synthetic||!!run);revision=record.revision;
  }catch(e){if(e.code!=='ENOENT')throw e;}
  const viewBots=()=>clean.map(({id,name,role,backend,model,primary,notify,title,avatar,visibility,tools,commands,webhooks,mcp,browser,voice})=>({id,name,role,backend,model,primary,notify,title,avatar,visibility,tools,
    ...(commands!==undefined?{commands}:{}),...(webhooks!==undefined?{webhooks}:{}),...(mcp!==undefined?{mcp}:{}),...(browser!==undefined?{browser}:{}),...(voice!==undefined?{voice}:{})}));
  // 岗位编辑：支持 {id,deleted:true} 删岗——primary 不可删（400）；删最后一个岗位、
  // 被删岗位有未完成（queued/running/awaiting_approval）工单拒删（409）；未完成 chat 工单
  // 按既有停手口径落 failed（core.stop：queued 直接落，running 中断后落）。带 requestId 时
  // 幂等：同号同参重放返回与首次相同的响应（echoedRequestId 原样回显），只挂内存小账，
  // 复用 revision 乐观锁语义，不另造存储。
  const rosterReceipts=new Map();
  function editRoster(req){
    const operation=writer.then(async()=>{
      const {bot,revision:expected,requestId}=req;
      const idempotent=typeof requestId==='string'&&requestId.length>=1&&requestId.length<=128;
      if(idempotent){
        const hit=rosterReceipts.get(requestId);
        if(hit){
          if(hit.key!==JSON.stringify(bot??null))throw err(409,'此请求号已用于不同岗位编辑');
          return hit.reply;
        }
      }
      if(expected!==revision)throw err(409,'岗位配置有新版本，请重新读取再编辑');
      if(!bot||typeof bot!=='object'||typeof bot.id!=='string'||!Object.keys(bot).every(k=>['id','deleted','name','role','backend','model','primary','notify','auto_run','webSearch','title','avatar','visibility','tools','commands','webhooks','mcp','browser','voice',...privateKeys].includes(k)))throw err(400,'岗位字段无效；密钥正文不可写入');
      const previous=clean.find(x=>x.id===bot.id);
      // 删除岗位后其历史私聊仍保留。新建岗位不能沿用旧身份读到原有记忆和工作区。
      if(!previous&&!bot.deleted&&core.getRoom("dm:"+bot.id))throw err(409,"该编号曾经使用过。请换一个编号，避免混用历史消息和记忆。");
      let next;
      if(bot.deleted===true){
        if(!previous)throw err(404,'岗位不存在');
        if(Object.keys(bot).some(k=>k!=='id'&&k!=='deleted'))throw err(400,'删除请求只接受 id 与 deleted');
        if(previous.primary)throw err(400,'默认接话人岗位不可删除');
        if(clean.length===1)throw err(409,'至少保留一个岗位，不能删除最后一个岗位');
        const raw=new DatabaseSync(dbPath,{readOnly:true,timeout:5000});
        let stuck,chatPending;
        try{
          stuck=raw.prepare("SELECT count(*) n FROM tickets WHERE kind IN ('work','routine','team') AND bot_id=? AND state IN ('queued','running','awaiting_approval')").get(bot.id).n;
          chatPending=stuck?[]:raw.prepare("SELECT id FROM tickets WHERE kind='chat' AND bot_id=? AND state IN ('queued','running')").all(bot.id);
        }finally{raw.close();}
        if(stuck)throw err(409,'该岗位还有 '+stuck+' 张未完成工单，先停办或结案再删除');
        for(const t of chatPending)core.stop(t.id);
        next=validateBots(clean.filter(x=>x.id!==bot.id),synthetic||!!run);
      }else{
        const patch={...previous,...bot};
        for(const k of ['maxOutputTokens','reasoningEffort','voice'])if(patch[k]===null)delete patch[k];
        if(patch.backend==='api'&&patch.baseUrl){
          let u;
          try{u=new URL(patch.baseUrl);}catch{throw err(400,'API 地址无效');}
          const issue=modelCredentialIssue(patch.keyEnv,u);
          if(issue)throw err(400,issue);
          if(previous?.keyEnv && !Object.hasOwn(bot,'keyEnv') && previous.baseUrl && URL.parse(previous.baseUrl)?.origin!==u.origin)
            throw err(400,'接口地址已变更，请重新指定密钥变量或留空。');
          if(u.username||u.password||u.search||u.hash||!(u.protocol==='https:'||u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname)))throw err(400,'API 地址仅支持 HTTPS 或本机回环 HTTP，且不能嵌入凭据');
        }
        try{next=validateBots([...clean.filter(x=>x.id!==bot.id).map(x=>bot.primary?{...x,primary:false}:x),patch],synthetic||!!run);}
        catch(e){throw err(400,e.message);}
      }
      const fresh=revision+1, tmp=rosterPath+'.pending-'+randomUUID();
      const file=await open(tmp,'wx',0o600);
      try{await file.writeFile(JSON.stringify({revision:fresh,bots:next},null,2)+'\n','utf8');await file.sync();}
      finally{await file.close();}
      try{await rename(tmp,rosterPath);}catch(e){await unlink(tmp).catch(()=>{});throw e;}
      core.replaceRoster(next);
      crew.replaceRoster?.(next);
      clean=next;revision=fresh;
      if(idempotent){
        const reply={revision,bots:clean,echoedRequestId:requestId};
        rosterReceipts.set(requestId,{key:JSON.stringify(bot),reply});
        if(rosterReceipts.size>200)rosterReceipts.delete(rosterReceipts.keys().next().value);
        return reply;
      }
      return {revision,bots:clean};
    });
    writer=operation.catch(()=>{});
    return operation;
  }
  for(const origin of allowedOrigins){
    const u=new URL(origin);
    if (u.protocol!=='https:' || u.origin!==origin) throw new Error('私网来源必须是准确的 HTTPS origin');
  }
  await mkdir(dataDir,{recursive:true,mode:0o700});
  const limit=createConcurrencyGate(modelConcurrency);
  let core, server, network, devices, crew, router, memory, team, routines, bus, dbPath, relay, voiceHub;
  let closed=false;
  let ticketsDb=null;
  const close=async()=>{
    if(closed)return; closed=true;
    voiceHub?.close();devices?.close();
    if(server?.listening){const done=new Promise(resolve=>server.close(resolve)); server.closeAllConnections();await done;}
    await writer;
    try{relay?.close();await network?.close();await closeMcpSessions();await closeBrowser().catch(()=>{});routines?.close();team?.close();router?.close();try{ticketsDb?.close();}catch{}await crew?.close();}finally{bus?.close();try{memory?.close();}finally{await core?.close();}}
  };
  // A10 观测：只读聚合（独立只读连接、纯 SELECT），不写任何账。
  // 口径：token 用量与 elapsedMs 取自 crew_events 的 model.responded/tool.result 明细；
  // 失败与 blocked 计数取自 task.failed/task.blocked 事件；当前卡步取工单现势（state='blocked'）。
  const metricsSnapshot=()=>{
    const db=new DatabaseSync(dbPath,{readOnly:true,timeout:5000});
    try{
      db.exec('PRAGMA busy_timeout=5000;');
      const bots=new Map();
      const ensure=botId=>bots.get(botId)??bots.set(botId,{botId,tokens:{input:0,output:0},
        elapsedMs:{avg:null,max:null,toolResults:0},failures:0,blocked:0,stuck:[]}).get(botId);
      for(const r of db.prepare(`
        SELECT bot_id botId,
          SUM(CASE WHEN event='model.responded' THEN json_extract(payload,'$.usage.input') END) inputTokens,
          SUM(CASE WHEN event='model.responded' THEN json_extract(payload,'$.usage.output') END) outputTokens,
          SUM(CASE WHEN event='tool.result' THEN 1 ELSE 0 END) toolResults,
          AVG(CASE WHEN event='tool.result' THEN json_extract(payload,'$.elapsedMs') END) avgElapsedMs,
          MAX(CASE WHEN event='tool.result' THEN json_extract(payload,'$.elapsedMs') END) maxElapsedMs,
          SUM(CASE WHEN event='task.failed' THEN 1 ELSE 0 END) failures,
          SUM(CASE WHEN event='task.blocked' THEN 1 ELSE 0 END) blockedCount
        FROM crew_events GROUP BY bot_id ORDER BY bot_id
      `).all()){
        const bot=ensure(r.botId);
        bot.tokens={input:r.inputTokens??0,output:r.outputTokens??0};
        bot.elapsedMs={avg:r.avgElapsedMs??null,max:r.maxElapsedMs??null,toolResults:r.toolResults??0};
        bot.failures=r.failures??0;bot.blocked=r.blockedCount??0;
      }
      for(const r of db.prepare(`SELECT id,bot_id botId,goal,block_reason blockReason,updated_at updatedAt
        FROM tickets WHERE kind IN ('work','routine','team') AND state='blocked'
        ORDER BY updated_at DESC LIMIT 100`).all()){
        ensure(r.botId).stuck.push({taskId:r.id,goal:r.goal,blockReason:r.blockReason,updatedAt:r.updatedAt});
      }
      const chat={total:0,byState:{}};
      for(const r of db.prepare(`SELECT state,count(*) n FROM tickets WHERE kind='chat' GROUP BY state`).all()){
        chat.byState[r.state]=r.n;chat.total+=r.n;
      }
      return {bots:[...bots.values()],chat};
    }finally{db.close();}
  };
  try {
    // A2 真单一库：先建/迁移 pangdun.sqlite，再让全部子系统各自打开同一文件。
    dbPath=await openLedger({dataDir});
    bus=openEvents({dbPath});
    const runDispatch=run||(input=>dispatch(input,(topic,payload)=>bus.emit(topic,payload)));
    core=createCore({dbPath,commitAttachments:(stage,id)=>commit(dataDir,stage,id),bots:clean,emit:bus.emit,run:input=>limit(()=>runDispatch(input),input.signal)});
    devices=openDevices(dbPath);
    // B3 通知闭环：三类紧急事件 → 中继密封推。出口按加密中继工人契约（src/relay-client.mjs：
    // openRelayClient(...) 返回的 client.pushSealed({kind,title,body,deepLink}) → Promise<boolean>，
    // 未连接即刻 false）；优先用注入实现（壳内/测试），CREWBOT_RELAY_URL 配置后（监听成功、
    // 拿到环回地址）才启动出站连接。未配置/未连接都只记事件，不排队不重试，失败如实可见。
    const pushFn=()=>typeof pushSealed==='function'?pushSealed:relay?.pushSealed??null;
    const notifyCtx={botName:id=>clean.find(b=>b.id===id)?.name??String(id??''),roomKind:id=>core.getRoom(id)?.kind??null,ticketRoom:id=>crew?.get?.(id)?.roomId??null};
    bus.subscribe(ev=>{
      if(closed)return;
      const note=classifyNotify(ev.topic,ev.payload,notifyCtx);
      if(!note)return;
      if(ev.topic==='message.created'||ev.topic==='routine.blocked'){
        const botId=ev.payload.botId??routines?.botIdFor(ev.payload.routineId);
        if(!clean.find(b=>b.id===botId)?.notify)return;
        // 不嵌套发布，保证同一事件流的序号按次序到达。
        queueMicrotask(()=>{if(!closed)bus.emit('notify.available',{kind:note.kind,roomId:note.roomId??null});});
      }
      // 信封契约：只有 kind/title/body/deepLink 四个字段；roomId 只进本地记的事件。
      // 经 Promise 转换调用：pushSealed 同步抛错也不得打断事件总线（发送路径共用此总线）。
      const {roomId,...envelope}=note;
      const fn=pushFn();
      const sealed=typeof fn==='function'?Promise.resolve().then(()=>fn(envelope)):Promise.resolve(false);
      void sealed.then(
        ok=>{if(!ok)bus.emit('notify.push_skipped',{kind:envelope.kind,roomId:roomId??null,reason:typeof fn==='function'?'中继未连接，不排队不重试':'中继未配置或未就绪'});},
        e=>{bus.emit('notify.push_failed',{kind:envelope.kind,roomId:roomId??null,error:String(e?.message??e).slice(0,200)});});
    });
    const workspaces=join(dataDir,'crewbot-workspaces');
    await mkdir(workspaces,{recursive:true,mode:0o700});
    const testModel=async ({items,bot})=> {
      if(items.at(-1)?.kind==='result')return {text:items.at(-1).output.created?'合成任务：已写入文件并取得工具回执。':'合成任务：工具没有写入成功，请核对回执。'};
      return {call:{id:'synthetic-create',name:'create_file',args:{path:'sample-result-'+randomUUID().slice(0,8)+'.txt',content:'这是一份合成验收交付。\n'}}};
    };
    memory=openMemory({dbPath,keyText:memoryKey});
    const dispatchTool=async params=>{
      const {call}=params;
      // run_command/webhook_post/mcp_call/browser_* 的白名单都来自 Bot 配置，
      // 由服务器（而非模型参数）选定并传入。
      const bot=clean.find(b=>b.id===params.botId);
      switch(call.name){
        case 'read_file': case 'create_file': case 'edit_file': case 'delete_file': return useTool(params);
        case 'create_routine': {
          const requestId='schedule:'+createHash('sha256').update(JSON.stringify([params.taskId,call.id])).digest('hex');
          const routine=routines.create({...call.args,requestId,botId:params.botId});
          return {id:routine.id,title:routine.title,enabled:routine.enabled,intervalMinutes:routine.intervalMinutes};
        }
        case 'web_fetch': return webFetch(params);
        case 'web_search': return webSearch(params);
        case 'computer_use': return computerUse(params);
        case 'run_command': return runCommand({...params,bot});
        case 'webhook_post': return webhookPost({...params,bot});
        case 'mcp_call': return mcpCall({...params,bot});
        case 'browser_open': case 'browser_read': case 'browser_click': case 'browser_fill': case 'browser_submit': return browserAction({...params,bot});
        default: throw Error('此工具未开放');
      }
    };
    const safeTools=async params=>{
      if(!isolatedReads||params.call.name!=='read_file')return dispatchTool(params);
      // The root and Bot ID are selected by the server, never by model args.
      const anchor=join(workspaces,params.botId);
      await mkdir(anchor,{recursive:true,mode:0o700});
      const {text,...meta}=await runLocalTool({root:anchor,action:'read_text',args:{path:params.call.args.path}});
      return {...meta,content:text};
    };
    crew=openCrew({dbPath,root:workspaces,bots:clean,tool:safeTools,emit:bus.emit,recall:memory.enabled?(botId,ids,roomId)=>{
        const group=roomId && core.getRoom(roomId)?.kind==='group' ? roomId : null;
        if(ids)return memory.byIds(botId,ids,group);
        return group ? memory.groupList(group,botId,{onlyApproved:true}) : memory.list(botId,{onlyApproved:true});
      }:null,
      model:input=>limit(()=>(crewModel||(synthetic?testModel:nextModel))(input),input.signal)});
    if(process.env.CREWBOT_TOBS_HOME){
      network=await (await import('./tobs.mjs')).openTobs({home:process.env.CREWBOT_TOBS_HOME,bots:viewBots,crew,workspaces});
    }
    // 例程事件（routine.fired/routine.blocked）按 W3 契约接入事件总线，B3 通知消费。
    routines=openRoutines({dbPath,crew,botFor:id=>clean.find(b=>b.id===id),emit:bus.emit});
    team=openTeam({dbPath,crew,roomFor:id=>core.getRoom(id),botFor:id=>clean.find(b=>b.id===id)});
    await mkdir(join(dataDir,'crewbot-artifacts'),{recursive:true,mode:0o700});
    router=openRouter({dbPath,artifactRoot:join(dataDir,'crewbot-artifacts'),sources:analysisSources});
    // 工单管理路由（置顶/标签/归档/排序 + 附件）：独立可写连接，与账本 WAL 并存；关服时随 close 关闭。
    ticketsDb=new DatabaseSync(dbPath,{timeout:5000});
    const ticketRoutes=registerTicketRoutes({db:ticketsDb,dataDir,router,err,emit:(topic,payload)=>bus.emit(topic,payload)});
    // 岗位级语音通话：豆包只当耳朵（ASR+打断），每句最终转写经 core.submit 走岗位完整管线；
    // 回嘴两段（确认语+回执）与挂断纪要都由 voice.mjs 编排（DeepSeek TTS，凭据用岗位 keyEnv）。
    const voiceAccess=new Map();
    // 本机语音由管理员显式开启，加载失败时不将音频转发给云服务。
    const speaker=process.env.CREWBOT_LOCAL_VOICE
      ? (await import('../integrations/voice/local.mjs')).localVoice(process.env.CREWBOT_LOCAL_VOICE) : {};
    voiceHub=createVoiceHub({core,crew,...speaker,botFor:id=>clean.find(b=>b.id===id),emit:(topic,payload)=>bus.emit(topic,payload),...voiceDeps});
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
        const u=new URL(req.url,'http://localhost'),p=u.pathname;
        if(req.method==='GET'&&assets.has(p)){
          const [name,type]=assets.get(p);
          const bytes=await readFile(new URL('../public/'+name,import.meta.url));
          res.writeHead(200,{'content-type':type});return res.end(bytes);
        }
        if(req.method==='GET'&&p==='/healthz')return json(200,{state:'ok'});
        if (!p.startsWith('/api/')) throw err(404,'未找到');
        if(p==='/api/devices/redeem'&&req.method==='POST')return json(200,devices.redeem(await body(req)));
        const owner=safeEqual(req.headers.authorization,proof);
        if(!owner&&!devices.admit(req.headers.authorization,res))throw err(401,'先输入控制口令');
        // 手机可以交办、逐单审批和下载。设备签发、岗位权限和常驻设置只能由主机修改。
        if(p==='/api/voice/access'&&req.method==='POST'){
          const {room,bot}=await body(req);
          if(typeof room!=='string'||!core.getRoom(room)?.members.includes(bot))throw err(400,'请选择有效会话和岗位');
          for(const [k,v] of voiceAccess)if(v.until<=Date.now())voiceAccess.delete(k);
          if(voiceAccess.size>=128)throw err(429,'请稍后再发起通话');
          const nonce=randomUUID();
          voiceAccess.set(nonce,{room,bot,auth:req.headers.authorization,until:Date.now()+30000});
          return json(201,{nonce});
        }
        if(p==='/api/devices'&&['GET','POST'].includes(req.method)){
          if(!owner)throw err(403,'请在主机管理设备');
          return json(200,devices.manage(req.method==='POST'?await body(req):null));
        }
        if(!owner&&req.method!=='GET'&&/^\/api\/(bots|routines|memory)(?:\/|$)/.test(p))
          throw err(403,'请在主机修改岗位、记忆和自动化设置');
        const shared=/^\/api\/network\/files\/([a-f0-9]{64})\/([^/]+)$/.exec(p);
        if(req.method==='GET'&&shared&&network){
          const {name,data}=network.file(shared[1],decodeURIComponent(shared[2]));
          res.writeHead(200,{'content-type':'application/octet-stream','content-length':data.length,
            'content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(name),'cache-control':'no-store'});
          return res.end(data);
        }
        const inbound=/^\/api\/network\/receipts\/([a-f0-9]{64})$/.exec(p);
        if(req.method==='GET'&&inbound&&network){
          const bytes=Buffer.from(network.receipt(inbound[1]),'utf8');
          res.writeHead(200,{'content-type':'application/octet-stream','content-length':bytes.length,'content-disposition':'attachment; filename="CrewBot-result.txt"'});
          return res.end(bytes);
        }
        if(p==='/api/network'&&['GET','POST'].includes(req.method)){
          if(!network)return json(200,{enabled:false});
          if(req.method==='GET')return json(200,network.state());
          let action,upload;
          const type=req.headers['content-type']||'';
          if(/^multipart\/form-data;/i.test(type)){
            const limit=ATTACHMENT_MAX+128*1024;
            if(Number(req.headers['content-length'])>limit)throw err(413,'附件不能超过 20 MiB');
            const bytes=await rawBody(req,limit);
            let file;
            try{
              const form=await new Response(bytes,{headers:{'content-type':type}}).formData();
              action=JSON.parse(form.get('action'));
              file=form.get('file');
            }catch{throw err(400,'附件请求无效');}
            if(!['reply','send'].includes(action?.action)||!(file instanceof File)||!file.size||file.size>ATTACHMENT_MAX)
              throw err(400,'请选择一份非空、最大 20 MiB 的文件');
            upload={name:file.name,data:Buffer.from(await file.arrayBuffer())};
          }else action=await body(req);
          if(!owner&&!['collect','refresh','send','accept','dismiss','reply'].includes(action.action))throw err(403,'请在主机管理网络授权');
          return json(200,await network.act(action,upload));
        }
        const visibleBots=()=>owner?viewBots():viewBots().map(({id,name,backend,model,primary,notify,tools,voice})=>
          ({id,name,backend,model,primary,notify,tools,...(voice?{voice:{provider:voice.provider}}:{})}));
        const noteRoute=/^\/api\/memory\/([a-z][a-z0-9_-]{0,39})\/([a-f0-9-]{36})\/(correct|history)$/.exec(p);
        if(noteRoute){
          const [,botId,id,action]=noteRoute;
          if(!clean.some(b=>b.id===botId))throw err(404,'岗位不存在');
          if(req.method==='GET'&&action==='history')return json(200,{entries:memory.history(botId,id)});
          if(req.method==='POST'&&action==='correct')return json(200,memory.correct(botId,id,await body(req)));
        }
        const vault=/^\/api\/memory\/([a-z][a-z0-9_-]{0,39})$/.exec(p);
        if(vault){
          const botId=vault[1];if(!clean.some(b=>b.id===botId))throw err(404,'岗位不存在');
          if(req.method==='GET')return json(200,{enabled:memory.enabled,entries:memory.enabled?memory.list(botId):[]});
          if(req.method==='POST')return json(201,memory.add(botId,await body(req)));
        }
        // 群共享记忆（W3 契约挂点）：路径多一段，与上方单人 vault 不重叠。
        // 转调记忆与压缩工人按契约导出的 memory.groupList/groupAdd（roomId, botId, …）；
        // botId 即读写身份，成员闸由其内部把关。接口缺席时明确 503，交修复轮联调。
        const groupVault=/^\/api\/memory\/group\/([^/]+)$/.exec(p);
        if(groupVault){
          if(typeof memory.groupList!=='function'||typeof memory.groupAdd!=='function')throw err(503,'群共享记忆接口尚未就绪');
          const groupId=decodeURIComponent(groupVault[1]);
          if(req.method==='GET'){
            const botId=u.searchParams.get('bot');
            if(!botId)throw err(400,'请指定读取身份：?bot=群成员编号');
            return json(200,{enabled:memory.enabled,entries:memory.enabled?memory.groupList(groupId,botId):[]});
          }
          if(req.method==='POST'){
            const entry=await body(req);
            return json(201,memory.groupAdd(groupId,entry.botId,entry));
          }
        }
        if(req.method==='GET'&&p==='/api/bots')return json(200,{revision,bots:owner?clean:visibleBots()});
        if(req.method==='POST'&&p==='/api/bots'){
          if(!crew.replaceRoster)throw err(503,'运行时尚未启用岗位热更新');
          return json(200,await editRoster(await body(req)));
        }
        if(req.method==='GET'&&p==='/api/routines')return json(200,{routines:routines.recent()});
        if(req.method==='POST'&&p==='/api/routines')return json(201,routines.create(await body(req)));
        const routine=/^\/api\/routines\/([a-zA-Z0-9_-]{1,64})\/enabled$/.exec(p);
        if(req.method==='POST'&&routine)return json(200,routines.setEnabled(routine[1],await body(req)));
        if(req.method==='GET'&&p==='/api/team'){
          const room=u.searchParams.get('room');if(!room||!core.getRoom(room))throw err(404,'会话不存在');
          return json(200,{teams:team.recent(room)});
        }
        if(req.method==='POST'&&p==='/api/team')return json(202,team.submit(await body(req)));
        const teamRoute=/^\/api\/team\/([a-zA-Z0-9_-]{1,64})$/.exec(p);
        if(req.method==='GET'&&teamRoute){const x=team.get(teamRoute[1]);return x?json(200,x):json(404,{error:'协作不存在'});}
        // 工单管理路由（src/tickets-routes.mjs）：置顶/标签/归档/排序 + 附件暂存与下载。
        // 须登记在既有 GET /api/tickets（分析工单列表）之前；不带参数时该组放行既有路由。
        for(const tr of ticketRoutes){
          if(req.method!==tr.method)continue;
          const tm=tr.path.exec(p);
          if(!tm)continue;
          const out=await tr.handler(req,{url:u,match:tm,res,json,readBody:max=>rawBody(req,max)});
          if(out===false)break;
          if(out===undefined)return;
          return json(out.status,out.value);
        }
        if(req.method==='GET'&&p==='/api/tickets')return json(200,{sources:router.sources(),tickets:router.recent()});
        if(req.method==='POST'&&p==='/api/tickets')return json(202,router.initial(await body(req)));
        const ticket=/^\/api\/tickets\/([^/]+)(?:\/(final|artifacts)(?:\/([^/]+))?)?$/.exec(p);
        if(ticket){
          const id=decodeURIComponent(ticket[1]);
          if(req.method==='GET'&&!ticket[2]){const item=router.get(id);return item?json(200,item):json(404,{error:'Ticket 不存在'});}
          if(req.method==='POST'&&ticket[2]==='final'&&!ticket[3]){
            // partial 回执仅由本人显式「按现状结案」产出，绝不自动产出。
            const b=await body(req).catch(()=>({}));
            return json(200,await router.checkedFinalize(id,{acceptPartial:b?.acceptPartial===true}));
          }
          if(req.method==='GET'&&ticket[2]==='artifacts'&&ticket[3])return json(200,await router.artifact(id,decodeURIComponent(ticket[3])));
        }
        const inbox=/^\/api\/threads\/([^/]+)\/events$/.exec(p);
        if(req.method==='POST'&&inbox)return json(202,router.onThread(decodeURIComponent(inbox[1]),await body(req)));
        if(req.method==='POST'&&p==='/api/work/history'){
          const query=await body(req);
          if(query.roomId!=null&&(typeof query.roomId!=='string'||!core.getRoom(query.roomId)))throw err(404,'会话不存在');
          return json(200,crew.history(query));
        }
        if(req.method==='GET'&&p==='/api/work'){
          const room=u.searchParams.get('room');
          if(room&&!core.getRoom(room))throw err(404,'会话不存在');
          if(u.searchParams.get('pending')==='1')return json(200,{tasks:crew.pendingReviews(room)});
          const tasks=crew.recent(room);
          const target=u.searchParams.get('task');
          if(target&&!tasks.some(t=>t.id===target)){
            const older=crew.get(target);
            if(older&&(!room||older.roomId===room))tasks.unshift(older);
          }
          return json(200,{tasks});
        }
        if(req.method==='POST'&&p==='/api/work'){
          const b=await body(req);
          if(b.roomId!==undefined&&(typeof b.roomId!=='string'||!core.getRoom(b.roomId)?.members.includes(b.botId)))throw err(400,'只能交办给当前会话成员');
          return json(202,crew.submit(b));
        }
        // 工作产物下载：≤64KiB 且 UTF-8 纯文本沿用 workspace rooted+readBounded（预览/下载同一份）；
        // 超限或非文本按 Grok「过大回退」口径流式直出（streamWorkArtifact，64MiB 上限）；
        // 分析单产物沿用下方 router.artifact，两条路由互不重叠。
        const workArtifact=/^\/api\/work\/([^/]+)\/artifacts\/(.+)$/.exec(p);
        if(workArtifact&&req.method==='GET'){
          const id=decodeURIComponent(workArtifact[1]);
          const job=crew.get(id);
          if(!job)throw err(404,'找不到任务');
          const wanted=decodeURIComponent(workArtifact[2]);
          const name=wanted.split('/').at(-1);
          const disposition="attachment; filename=\""+name.replace(/[^\x20-\x7e]/g,'_').replace(/["\\]/g,'_')+"\"; filename*=UTF-8''"+encodeURIComponent(name);
          if(job.verification.verifiedArtifacts.some(a=>a.path===wanted)){
            const data=crew.artifact(id,wanted);
            if(!data)throw err(409,'无法核验原交付版本，请在本机检查留存文件。');
            res.writeHead(200,{'content-type':'application/octet-stream','content-length':data.length,'content-disposition':disposition,'cache-control':'no-store'});
            return res.end(data);
          }
          if(!owner)throw err(403,'手机仅可领取该任务已核验的交付文件');
          return await streamWorkArtifact(res,join(workspaces,job.botId),wanted,disposition);
        }
        const work=/^\/api\/work\/([^/]+)(?:\/(approval|approval\/revoke|approval\/renew|events|stop|resume|recheck))?$/.exec(p);
        if(work){
          const id=decodeURIComponent(work[1]);
          if(req.method==='POST'&&work[2]==='recheck')return json(200,await crew.recheck(id,await body(req)));
          if(req.method==='POST'&&work[2]==='stop'&&crew.stop)return json(200,crew.stop(id));
          if(req.method==='POST'&&work[2]==='resume'&&crew.resume){
            const consent=await body(req);
            if(consent.confirmed!==true)throw err(400,'续办需要明确核对并确认');
            return json(200,crew.resume(id,{confirm:true}));
          }
          if(req.method==='POST'&&work[2]==='approval')return json(200,crew.approve(id,await body(req)));
          if(req.method==='POST'&&work[2]==='approval/renew')return json(200,crew.renew(id,await body(req)));
          if(req.method==='POST'&&work[2]==='approval/revoke')return json(200,crew.revoke(id,await body(req)));
          if(req.method==='GET'&&work[2]==='events'){
            const rows=crew.events(id);
            res.writeHead(200,{'content-type':'application/x-ndjson; charset=utf-8'});
            return res.end(rows.map(v=>JSON.stringify(v)).join('\n')+'\n');
          }
          if(req.method==='GET'&&!work[2]){const item=crew.get(id);return item?json(200,item):json(404,{error:'找不到任务'});}
        }
        // outbox 回执：{acked:true} 或 {read:true}（read 蕴含 acked，不降级）。
        const outbox=/^\/api\/outbox\/([^/]+)$/.exec(p);
        if(outbox&&req.method==='POST')return json(200,core.outbox(decodeURIComponent(outbox[1]),await body(req)));
        // B6 发送账查询：按会话与 rowid 游标补缺，重启/断线后客户端拿它对账四步状态。
        if(req.method==='GET'&&p==='/api/outbox'){
          const room=u.searchParams.get('room');
          if(!room)throw err(400,'请指定会话');
          if(!core.getRoom(room))throw err(404,'会话不存在');
          const since=u.searchParams.get('since');
          if(since!==null&&!/^\d{1,15}$/.test(since))throw err(400,'since 须为非负整数序号');
          return json(200,{rows:core.outboxList(room,since===null?0:Number(since))});
        }
        if(req.method==='GET'&&p==='/api/state')return json(200,{hostname:hostname(),canManage:owner,bots:visibleBots(),rooms:core.listRooms().map(viewRoom)});
        if(req.method==='GET'&&p==='/api/metrics')return json(200,metricsSnapshot());
        if(req.method==='POST'&&p==='/api/groups')return json(201,viewRoom(core.createGroup(await body(req))));
        let m=/^\/api\/rooms\/([^/]+)(\/messages)?$/.exec(p);
        if(m){
          const id=decodeURIComponent(m[1]);
          if(req.method==='GET'&&!m[2]){const room=core.getRoom(id);return room?json(200,{...viewRoom(room),crewTasks:crew.recent(id),teamFinals:team.recent(id).map(t=>t.final).filter(Boolean)}):json(404,{error:'未找到会话'});}
          if(req.method==='POST'&&m[2]){
            let {text,botId,botIds,requestId,sourceTaskId,replyToId,isFork,attachments}=await body(req);
            if(!botId && botIds===undefined && typeof text==='string' && text.startsWith('@')){
              const room=core.getRoom(id);
              if(room?.kind==='group'){
                const mentions=resolveLeadingMentions(text,room.members,viewBots());
                if(mentions.length===0)throw err(400,'找不到明确的群成员；请从接话人列表选');
                if(mentions.length===1)botId=mentions[0]; else botIds=mentions;
              }
            }
            if(botIds!==undefined){
              if(attachments?.length||replyToId||isFork)throw err(400,'带附件或引用的消息请只选一个接话人');
              if(botId||sourceTaskId)throw err(400,'只能指定一种接话方式；转交须单独选一个人');
              const tasks=core.submitMany({roomId:id,text,botIds,requestId}).map(viewTask);
              // B6 第二步：202 返回即置 sent；没拿到 202 的行停在 queued（发送方视为未送达）。
              if(tasks[0]?.outboxId)core.outboxSent(tasks[0].outboxId);
              return json(202,{tasks});
            }
            const sent=viewTask(core.submit({roomId:id,text,botId,requestId,sourceTaskId,replyToId,isFork,attachments}));
            if(sent.outboxId)core.outboxSent(sent.outboxId);
            return json(202,sent);
          }
        }
        m=/^\/api\/tasks\/([^/]+)(?:\/(stop|resume))?$/.exec(p);
        if(m){
          const id=decodeURIComponent(m[1]);
          if(req.method==='GET'&&!m[2]){const t=core.getTask(id);return t?json(200,viewTask(t)):json(404,{error:'未找到任务'});}
          if(req.method==='POST'&&m[2])return json(200,viewTask(core[m[2]](id)));
        }
        // SSE 推送：Bearer 鉴权同其他 /api 面；帧格式 id:<seq>\nevent:<topic>\ndata:<json>\n\n；
        // 连接即以注释行推最新 seq（`: seq N`），此后每 15s 一行心跳注释（`: ping`）；
        // ?since=<seq> 补发缺口，再续实时流，seq 全程单调递增。
        if(req.method==='GET'&&p==='/api/events'){
          const raw=u.searchParams.get('since');
          if(raw!==null&&!/^\d{1,15}$/.test(raw))throw err(400,'since 须为非负整数序号');
          let last=raw===null?0:Number(raw);
          res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8'});
          const push=ev=>{last=ev.seq;res.write('id:'+ev.seq+'\nevent:'+ev.topic+'\ndata:'+JSON.stringify(ev.payload)+'\n\n');};
          const unsubscribe=bus.subscribe(ev=>{if(ev.seq>last)push(ev);});
          const beat=setInterval(()=>{if(!res.destroyed)res.write(': ping\n\n');},15000);
          beat.unref();
          res.on('close',()=>{clearInterval(beat);unsubscribe();});
          for(let cursor=last;;){
            const rows=bus.since(cursor,500);
            if(!rows.length)break;
            for(const ev of rows)push(ev);
            cursor=rows.at(-1).seq;
          }
          res.write(': seq '+bus.latest()+'\n\n');
          return;
        }
        throw err(404,'未找到');
      }catch(e){const code=e instanceof URIError?400:Number(e.status);json(code>=400&&code<500?code:500,{error:code>=400&&code<500?e.message:'本地服务出错；请核对版本和状态'});}
    });
    // WS 升级路由使用一次性凭证，旧客户端兼容 token
    // （鉴权同 ownerToken 口径）。host/origin 与 HTTP 面同规则，不合规直接断开；
    // token/岗位/会话校验在握手后以 JSON 错误帧回给客户端（浏览器可读），再以 1008 关闭。
    server.on('upgrade',(req,socket,head)=>{
      try{
        const u=new URL(req.url,'http://localhost');
        if(u.pathname!=='/api/voice'){socket.destroy();return;}
        if(!requestHost(req,allowedOrigins)){socket.destroy();return;}
        const origin=req.headers.origin;
        if(origin&&!((isLoopbackHost(req.headers.host)&&origin==='http://'+req.headers.host)||(allowedOrigins.includes(origin)&&new URL(origin).host===req.headers.host))){socket.destroy();return;}
        const conn=wsAccept({req,socket,head});
        if(!conn)return;
        const fail=message=>{conn.sendText(JSON.stringify({event:'error',message}));conn.close(1008,'rejected');};
        const nonce=u.searchParams.get('nonce');
        const grant=voiceAccess.get(nonce);
        voiceAccess.delete(nonce);
        if(nonce&&(!grant||grant.until<=Date.now()||grant.room!==u.searchParams.get('room')||
            grant.bot!==u.searchParams.get('bot')))return fail('通话凭证失效，请重新拨打');
        // 旧客户端仍可用 token，当前网页和 Android 只在 URL 携带短时单次票据。
        const auth=grant?.auth??('Bearer '+(u.searchParams.get('token')??''));
        if(!safeEqual(auth,proof)&&!devices.admit(auth,socket))return fail('先输入控制口令');
        voiceHub.connect({conn,roomId:u.searchParams.get('room'),botId:u.searchParams.get('bot')});
      }catch{socket.destroy();}
    });
    await new Promise((ok,fail)=>{server.once('error',fail);server.listen({host,port},()=>{server.off('error',fail);ok();});});
    const address=server.address();
    const url='http://'+(host==='::1'?'[::1]':host)+':'+address.port;
    // B3：配置了中继地址才发起出站连接（主机只出站；未配置不起任何连接）。
    if(!pushSealed&&process.env.CREWBOT_RELAY_URL){
      const {openRelayClient}=await import('./relay-client.mjs');
      relay=await openRelayClient({dataDir,relayUrl:process.env.CREWBOT_RELAY_URL,url,token,hostName:hostname()});
    }
    return {url,close,core,crew,network};
  }catch(e){await close();throw e;}
}
