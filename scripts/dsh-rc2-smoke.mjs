// Disposable RC2 profile with a loopback model and a scoped approval responder.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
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
  if(input.tools?.some(t=>t.name==='crewbot_assign') && !JSON.stringify(input.messages).includes('receipt-demo-234')) {
    events[1].content_block={type:'tool_use', id:'receipt-demo-234', name:'crewbot_assign', input:{}};
    events[2].delta={type:'input_json_delta',partial_json:JSON.stringify({goal:'由 DSH 委派工单',requestId:'agent-ticket',requireArtifact:true})};
    events[4].delta.stop_reason='tool_use';
  }
  if(input.tools?.some(t=>t.name==='create_file') && !input.tools.some(t=>t.name==='crewbot_assign') &&
     JSON.stringify(input.messages).includes('由 DSH 委派工单') && !JSON.stringify(input.messages).includes('write-321')) {
    events[1].content_block={type:'tool_use',id:'write-321',name:'create_file',input:{}};
    events[2].delta={type:'input_json_delta',partial_json:JSON.stringify({path:'receipt.txt',content:'RC2 smoke receipt'})};
    events[4].delta.stop_reason='tool_use';
  }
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
  return Object.assign(api,{origin,cookie});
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
  env.CREWBOT_TOBS_HOME=join(home,'demo-network');
  await mkdir(env.CREWBOT_TOBS_HOME);
  await writeFile(join(env.CREWBOT_TOBS_HOME,'settings.json'),JSON.stringify({address:'127.0.0.1',port:0,publish:['chief']}));
  // Disposable observer executing the RC2 registry, never included in the plugin.
  await writeFile(join(home,'check.mjs'),`
    export const name='crewbot-test-client';
    export const inject=['connection','tools','agents','agentPresets','agentDefaultModel'];
    export function apply(ctx){
      ctx.effect(()=>ctx.connection.fetch.register({
        path:'/api/crewbot/test',methods:['GET'],requestBody:'buffered',
        async fetch(req){
          const query=new URL(req.url).searchParams;
          if(query.has('agent')||query.has('resume')){
            try{
              const preset=await ctx.agentPresets.resolve('standard');
              const active=await ctx.agentPresets.acquireScope(preset.id);
              const options={
                agentOptions:ctx.agentDefaultModel.currentSelection(),
                setup:async child=>{await ctx.agentPresets.mount(child,preset.id)},
              };
              const handle=query.has('resume')
                ?await ctx.agents.resume({...options,resumeSessionId:'crewbot-test'})
                :await ctx.agents.create({...options,sessionId:'crewbot-test',meta:{cwd:process.cwd(),agentPreset:preset.id}});
              const {agent}=handle;
              const receipts=[];
              try{
                if(query.has('resume')){
                  // Do not authorize anything after reconnect. An existing
                  // request may only be looked up in its original session.
                  agent.ctx.on('approval/request',async()=>{receipts.push('unexpected');return 'rejected';},{prepend:true});
                  const invoke=async(name,args)=>{
                    const calls=[{name,id:'restored-'+name+'-'+query.get('resume'),type:'tool-call',arguments:JSON.stringify(args)}];
                    const {results}=await agent.ctx.tools.execute({agent,calls,signal:AbortSignal.timeout(5000)});
                    const {result}=results[0];
                    return result.isError?{error:true}:result.value;
                  };
                  const args={requestId:'agent-ticket',goal:'由 DSH 委派工单',requireArtifact:true};
                  return Response.json({
                    status:await invoke('crewbot_ticket_status',{requestId:args.requestId}),
                    duplicate:await invoke('crewbot_assign',args),
                    conflict:await invoke('crewbot_assign',{...args,requireArtifact:false}),
                    receipts,
                  });
                }
                agent.ctx.on('approval/request',async(req,next)=>{
                  if(req.toolName!=='crewbot_assign'||req.callId!=='receipt-demo-234')return 'rejected';
                  return 'allowed-once';
                },{prepend:true});
                agent.ctx.on('session/event', (session,event)=>{
                  if(session===agent.session&&event.type==='approval/decided')receipts.push(event.data.outcome);
                });
                agent.followup({id:'test-1',role:'user',content:[{type:'text',text:'验收一次岗位交办'}],source:{kind:'user'}});
                await agent.whenIdle();
                return Response.json({receipts});
              } finally{await handle.dispose(); await active[Symbol.asyncDispose]();}
            }catch(e){return Response.json({reason:String(e.message).slice(0,300)});}
          }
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
  const network=await (await fetch(link+'api/network',{headers:{Authorization:'Bearer '+token}})).json();
  assert.equal(network.enabled,true);
  assert.deepEqual(network.directory.map(row=>row.botSlug),['chief']);
  assert.match(network.self.origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  console.log('PASS owner auth + UI + local team + packaged Tobs transport');
  if(process.env.CREWBOT_DSH_BROWSER){
    const {chromium}=createRequire(import.meta.url)('playwright');
    const browser=await chromium.launch({executablePath:process.env.CREWBOT_DSH_BROWSER,chromiumSandbox:true});
    try{
      const context=await browser.newContext({viewport:{width:1240,height:790},locale:'zh-CN'});
      await context.addCookies(api.cookie.split('; ').map(pair=>{
        const at=pair.indexOf('=');
        return {url:api.origin,name:pair.slice(0,at),value:pair.slice(at+1),httpOnly:true};
      }));
      const page=await context.newPage();
      await page.goto(api.origin+'/api/crewbot/ui');
      assert.match(await page.locator('main').ariaSnapshot(),/进入 CrewBot 工作台/);
      assert.equal(await page.getByLabel('访问口令').getAttribute('type'),'password');
      const dir=process.env.CREWBOT_DSH_CAPTURE;
      if(dir)await page.screenshot({path:join(dir,'dsh-entrance.png')});
      await page.getByRole('link',{name:'进入 CrewBot 工作台'}).focus();
      const [team]=await Promise.all([context.waitForEvent('page'),page.keyboard.press('Enter')]);
      await team.getByLabel('访问口令').fill(token);
      await team.keyboard.press('Enter');
      await team.locator('#contacts').getByText('总管').first().waitFor({timeout:6000});
      if(dir)await team.screenshot({path:join(dir,'dsh-team.png')});
      console.log('PASS Chromium accessible landing page + keyboard launch + CrewBot login');
    }finally{await browser.close();}
  }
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
  assert.equal(result.requireArtifact,false);
  assert.equal(result.verification.state,'response_only');
  assert.equal((await (await api('ticket?requestId=receipt-1')).json()).id,ticketId);
  assert.equal(posts.length,1);
  assert.ok(posts[0].tools.some(t=>t.name==='create_file'));
  console.log('PASS host llm to loopback model + idempotency + ticket');
  const probe=await (await api('test?id='+ticketId)).json();
  assert.equal(probe.denied.error,true);
  assert.match(JSON.stringify(probe.denied.content),/approval/i);
  assert.equal(probe.status.error,false);
  assert.match(JSON.stringify(probe.status.content),/CREW_RC2_OK/);
  assert.equal((await (await api('tickets')).json()).tickets.length,1);
  assert.match(JSON.stringify(probe.status.content),/response_only/);
  console.log('PASS host tools.execute + denial without approval channel + receipt');
  const unmet={requestId:'missing-file',goal:'需要文件而非口头回执',requireArtifact:true};
  assert.equal((await api('tickets',{...unmet,requireArtifact:'false'})).status,400);
  const receipt=await (await api('tickets',unmet)).json();
  assert.equal(receipt.requireArtifact,true);
  const blocked=await until(async()=>{
    const job=await (await api('ticket?id='+receipt.ticketId)).json();
    return job.state==='blocked'&&job;
  });
  assert.equal(blocked.blockReason,'artifact_missing');
  assert.equal(blocked.step,2);
  assert.equal(blocked.result,null);
  assert.equal((await api('tickets',{...unmet,requireArtifact:false})).status,409);
  console.log('PASS host API requireArtifact + text-only result blocked + no silent downgrade');
  const approval=await (await api('test?agent=1')).json();
  assert.deepEqual(approval,{receipts:['allowed-once']});
  const second=await until(async()=>{
    const tickets=(await (await api('tickets')).json()).tickets;
    const job=tickets.find(t=>t.goal==='由 DSH 委派工单');
    if(job?.state==='failed')throw Error('CrewBot 交办失败');
    return job?.state==='awaiting_approval'&&job;
  });
  assert.equal(second.requireArtifact,true);
  const {approvalId,argHash,call}=second.approval;
  assert.equal(call.name,'create_file');
  assert.deepEqual(call.args,{path:'receipt.txt',content:'RC2 smoke receipt'});
  // Interrupt a write before its approval and restart the actual host.
  await stop();
  const resumed=await start(join(home,'check.yml'));
  const landing=await (await resumed('ui')).text();
  const nextLink=landing.match(/href="(http:\/\/127\.0\.0\.1:\d+\/)"/)?.[1];
  const nextToken=landing.match(/value="([\w-]{43})"/)?.[1];
  assert.ok(nextLink&&nextToken&&token!==nextToken);
  assert.equal((await fetch(nextLink+'api/state',{headers:{Authorization:'Bearer '+token}})).status,401);
  const headers={Authorization:'Bearer '+nextToken,'content-type':'application/json'};
  const action=nextLink+'api/work/'+second.id;
  const pending=await (await fetch(action,{headers})).json();
  assert.equal(pending.state,'awaiting_approval');
  assert.equal(pending.requireArtifact,true);
  assert.equal(pending.approval.approvalId,approvalId);
  assert.equal(pending.approval.argHash,argHash);
  const reconnected=await (await fetch(nextLink+'api/network',{headers})).json();
  assert.equal(reconnected.self.hostId,network.self.hostId);
  console.log('PASS restart + stale token rejected + persistent pending approval + same network identity');
  const reconnect=async state=>{
    const check=await (await resumed('test?resume='+state)).json();
    assert.deepEqual(check.receipts,[],check.reason);
    assert.equal(check.status.ticketId,second.id);
    assert.equal(check.status.state,state);
    assert.deepEqual(check.duplicate,{ticketId:second.id,state,requireArtifact:true});
    assert.equal(check.conflict.error,true);
    return check.status;
  };
  assert.equal((await resumed('ticket?requestId=agent-ticket')).status,404);
  const before=posts.length;
  await reconnect('awaiting_approval');
  assert.equal(posts.length,before);
  const grant=await fetch(action+'/approval',{headers,method:'POST',body:JSON.stringify({approvalId,argHash,allow:true})});
  assert.equal(grant.status,200);
  const done=await until(async()=>{
    const job=await (await resumed('ticket?id='+second.id)).json();
    if(job.state==='failed')throw Error('CrewBot 回灌失败');
    return job.state==='completed'&&job;
  });
  assert.equal(done.result,'CREW_RC2_OK');
  assert.equal(done.verification.state,'artifact_verified');
  const artifact=await fetch(action+'/artifacts/receipt.txt',{headers});
  assert.equal(artifact.status,200);
  assert.equal(await artifact.text(),'RC2 smoke receipt');
  const restored=await reconnect('completed');
  assert.deepEqual(restored.artifacts,done.verification.verifiedArtifacts);
  assert.equal(restored.artifacts[0].path,'receipt.txt');
  assert.equal(posts.length,before+1);
  assert.equal((await (await resumed('tickets')).json()).tickets.length,3);
  const history=JSON.stringify(posts.at(-1).messages);
  assert.match(history,/write-321/);
  assert.match(history,new RegExp(restored.artifacts[0].sha256));
  const bytes=Buffer.from('RC2 smoke receipt');
  assert.equal(restored.artifacts[0].bytes,bytes.length);
  assert.equal(restored.artifacts[0].sha256,createHash('sha256').update(bytes).digest('hex'));
  const timeline=(await (await fetch(action+'/events',{headers})).text()).trim().split('\n').map(line=>JSON.parse(line));
  const actions=timeline.filter(row=>['tool.call','tool.result'].includes(row.event))
    .map(({event,payload:{name,callId}})=>({event,name,callId}));
  assert.deepEqual(actions,['tool.call','tool.result'].map(event=>({event,name:'create_file',callId:'write-321'})));
  console.log('PASS DSH standard agent + allowed-once responder + owner-approved file + verified download');
  console.log('PASS resumed DSH session + requestId recovery before and after delivery + no second approval, write or model call');
  await stop();
  await writeFile(join(home,'disabled.yml'),'- id: crewbot\n  disabled: true\n');
  const disabled=await start(join(home,'disabled.yml'));
  assert.equal((await disabled('state')).status,404);
  await stop();
  dsh('plugin','--profile','web','remove','crewbot');
  assert.doesNotMatch(dsh('web','--dump-config'),/name: crewbot\/dsh-rc2/);
  console.log('PASS disable + remove');
  if(process.env.CREWBOT_DSH_CAPTURE){
    const receipt={
      host:'DSH Web 0.4.0-rc.2',node:process.version,platform:process.platform,
      packageSha256:createHash('sha256').update(await readFile(tarball)).digest('hex'),
      model:'Loopback Messages test server',approval:'Test responder for one matching assignment',
      browserLogin:!!process.env.CREWBOT_DSH_BROWSER,ticketId:second.id,
      agentDecisions:approval.receipts,recovered:['awaiting_approval','completed'],actions,artifacts:restored.artifacts,
      disabled:true,uninstalled:true,
    };
    await writeFile(join(process.env.CREWBOT_DSH_CAPTURE,'dsh-rc2.json'),JSON.stringify(receipt,null,2)+'\n');
  }
} finally {
  await stop();
  model.closeAllConnections();
  model.close();
  await rm(home,{recursive:true,force:true,maxRetries:3});
}
