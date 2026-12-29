// Uses a disposable DSH profile. Only the model endpoint is simulated.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const version=JSON.parse(await readFile(new URL('../package.json',import.meta.url))).version;
const tarball=resolve(process.argv[2]||'dist/crewbot-'+version+'.tgz');
const home=await mkdtemp(join(tmpdir(),'crewbot-rc2-test-'));
const env={DSH_HOME:home,HOME:home,USERPROFILE:home,DEEPSEEK_API_KEY:randomUUID(),CI:'1'};
for(const name of ['PATH','TMPDIR','TEMP','SystemRoot','LANG','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','NODE_EXTRA_CA_CERTS','XDG_CACHE_HOME','PNPM_HOME','COREPACK_HOME'])if(process.env[name])env[name]=process.env[name];
const cli=process.env.DSH_CLI||'dsh';
const dsh=(...args)=>execFileSync(cli,args,{cwd:home,env,encoding:'utf8',timeout:90000});
const posts=[];
const model=createServer(async(req,res)=>{
  const parts=[];
  for await(const c of req)parts.push(c);
  if(req.method!=='POST'||!req.url.endsWith('/messages'))return res.writeHead(404).end('{}');
  const input=JSON.parse(Buffer.concat(parts));
  posts.push(input);
  const events=[
    {type:'message_start',message:{id:'msg_test',type:'message',role:'assistant',model:input.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:14,output_tokens:0}}},
    {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'CREW_RC2_OK'}},
    {type:'content_block_stop',index:0},
    {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}},
    {type:'message_stop'},
  ];
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.end(events.map(event=>'event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n').join(''));
});
model.listen(0,'127.0.0.1');
await once(model,'listening');
env.DEEPSEEK_BASE_URL='http://127.0.0.1:'+model.address().port;

async function until(check) {
  for(let i=0;i<250;i++){
    const ok=await check();
    if(ok)return ok;
    await sleep(100);
  }
  throw Error('等待 DSH 结果超时');
}
let processHandle;
async function start(patch){
  let log='';
  processHandle=spawn(cli,['--profile','web','--patch',patch,'--host','127.0.0.1','--port','0','--no-open'],{cwd:home,env,stdio:['ignore','pipe','pipe']});
  for(const stream of [processHandle.stdout,processHandle.stderr])stream.on('data',data=>{log=(log+data).slice(-32000);});
  const url=await until(()=>{
    if(processHandle.exitCode!==null)throw Error('DSH 启动失败 '+log.replace(/token=\S+/g,'[redacted]').slice(-1300));
    return log.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)?.[0];
  });
  const {origin}=new URL(url);
  const signIn=await fetch(url,{redirect:'manual'});
  const cookie=signIn.headers.getSetCookie().map(x=>x.split(';')[0]).join('; ');
  assert.ok(cookie,'DSH owner login required');
  const api=(path,data)=>fetch(origin+'/api/crewbot/'+path,{
    method:data?'POST':'GET',headers:{cookie,origin,'content-type':'application/json'},body:data&&JSON.stringify(data),
  });
  assert.equal((await fetch(origin+'/api/crewbot/state')).status,401);
  return api;
}
async function stop(){
  const p=processHandle;
  if(!p||p.exitCode!==null||p.signalCode)return;
  const done=once(p,'exit');
  p.kill('SIGTERM');
  const timer=setTimeout(()=>p.kill('SIGKILL'),6000);
  await done;
  clearTimeout(timer);
}
try {
  assert.equal(dsh('--version').trim(),'0.4.0-rc.2');
  dsh('web','--dump-config');
  dsh('plugin','--profile','web','add',tarball);
  assert.match(dsh('web','--dump-config'),/name: crewbot\/dsh-rc2/);
  console.log('PASS install CLI 0.4.0-rc.2 + bundle');
  // Disposable observer executing the RC2 registry, never included in the plugin.
  await writeFile(join(home,'check.mjs'),`
    export const name='crewbot-test-client';
    export const inject=['connection','tools'];
    export function apply(ctx){
      ctx.effect(()=>ctx.connection.fetch.register({
        path:'/api/crewbot/test',methods:['GET'],requestBody:'buffered',
        async fetch(req){
          const ticketId=new URL(req.url).searchParams.get('id');
          const invoke=async(name,args)=>{
            const batch=await ctx.tools.execute({calls:[{name,id:'test-'+name,type:'tool-call',arguments:JSON.stringify(args)}],signal:AbortSignal.timeout(5000)});
            const r=batch.results[0].result;
            return {error:r.isError,content:r.content};
          };
          return Response.json({
            denied:await invoke('crewbot_assign',{goal:'untrusted request'}),
            status:await invoke('crewbot_ticket_status',{ticketId}),
          });
        }
      }));
    }
  `);
  await writeFile(join(home,'check.yml'),'- insert:\n    - id: crewbot-test-client\n      name: ./check.mjs\n');
  const api=await start(join(home,'check.yml'));
  const page=await api('ui');
  assert.equal(page.status,200);
  const html=await page.text();
  const link=html.match(/href="(http:\/\/127\.0\.0\.1:\d+\/)"/)?.[1];
  assert.ok(link);
  const token=html.match(/value="([\w-]{43})"/)?.[1];
  assert.ok(token);
  assert.equal((await fetch(link+'api/state')).status,401);
  const state=await fetch(link+'api/state',{headers:{Authorization:'Bearer '+token}});
  assert.equal(state.status,200);
  assert.equal((await state.json()).bots[0].id,'chief');
  console.log('PASS owner auth + UI + local team');
  const payload={goal:'交付 RC2 结果',requestId:'receipt-1'};
  const submitted=await api('tickets',payload);
  assert.equal(submitted.status,202);
  const {ticketId}=await submitted.json();
  assert.ok(ticketId);
  assert.equal((await (await api('tickets',payload)).json()).ticketId,ticketId);
  const result=await until(async()=>{
    const ticket=await (await api('ticket?id='+ticketId)).json();
    if(ticket.state==='failed')throw Error('模型调用失败，收到 '+posts.length+' 次模型请求');
    return ticket.state==='completed'&&ticket;
  });
  assert.equal(result.result,'CREW_RC2_OK');
  assert.equal(posts.length,1);
  assert.ok(posts[0].tools.some(t=>t.name==='create_file'));
  console.log('PASS host llm to loopback model + idempotency + ticket');
  const probe=await (await api('test?id='+ticketId)).json();
  assert.equal(probe.denied.error,true);
  assert.match(JSON.stringify(probe.denied.content),/approval/i);
  assert.equal(probe.status.error,false);
  assert.match(JSON.stringify(probe.status.content),/CREW_RC2_OK/);
  assert.equal((await (await api('tickets')).json()).tickets.length,1);
  console.log('PASS host tools.execute + denial without approval channel + receipt');
  await stop();
  await writeFile(join(home,'disabled.yml'),'- id: crewbot\n  disabled: true\n');
  const disabled=await start(join(home,'disabled.yml'));
  assert.equal((await disabled('state')).status,404);
  await stop();
  dsh('plugin','--profile','web','remove','crewbot');
  assert.doesNotMatch(dsh('web','--dump-config'),/name: crewbot\/dsh-rc2/);
  console.log('PASS disable + remove');
} finally {
  await stop();
  model.closeAllConnections();
  model.close();
  await rm(home,{recursive:true,force:true,maxRetries:3});
}
