// Install the packaged plugin into a disposable DSH 0.4.0-rc.2 Web profile.
// Configure the built-in OpenAI-compatible provider to use a local, real llama.cpp server.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
const cli=process.env.DSH_CLI||'dsh';
const {version}=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
const tarball=resolve(process.argv[2]||'dist/crewbot-'+version+'.tgz');
const home=await mkdtemp(join(tmpdir(),'crewbot-rc2-real-'));
const base='http://127.0.0.1:19892';
const env={DSH_HOME:home,HOME:home,USERPROFILE:home,CREWBOT_TEST_LOCAL_KEY:randomUUID(),CI:'1',PANGDUN_BOTS:join(home,'roles.json')};
for(const key of ['PATH','TMPDIR','TEMP','SystemRoot','LANG','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','NODE_EXTRA_CA_CERTS','XDG_CACHE_HOME','PNPM_HOME','COREPACK_HOME'])if(process.env[key])env[key]=process.env[key];
const dsh=(...args)=>execFileSync(cli,args,{cwd:home,env,encoding:'utf8',timeout:90000});
const record={started:new Date(),llm:base,sha256:createHash('sha256').update(await readFile(tarball)).digest('hex')};
let child;
async function until(check){
 for(let i=0;i<500;i++){const row=await check();if(row)return row;await delay(100);}
 throw Error('DSH 等待超时');
}
async function stop(){
 if(!child||child.exitCode!==null||child.signalCode)return;
 const done=once(child,'exit');child.kill('SIGTERM');
 const timer=setTimeout(()=>child.kill('SIGKILL'),6000);
 await done;clearTimeout(timer);
}
async function launch(){
 let out='';
 child=spawn(cli,['--profile','web','--patch',join(home,'local.yml'),'--host','127.0.0.1','--port','0','--no-open'],{cwd:home,env,stdio:['ignore','pipe','pipe']});
 for(const stream of [child.stdout,child.stderr])stream.on('data',buf=>{out=(out+buf).slice(-16000);});
 const login=await until(()=>{
  if(child.exitCode!==null)throw Error('DSH 启动失败');
  return out.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)?.[0];
 });
 const origin=new URL(login).origin;
 const cookie=(await fetch(login,{redirect:'manual'})).headers.getSetCookie().map(x=>x.split(';')[0]).join('; ');
 const api=async(path,data)=>{
  const response=await fetch(origin+'/api/crewbot/'+path,{method:data?'POST':'GET',headers:{origin,cookie,'content-type':'application/json'},body:data&&JSON.stringify(data)});
  assert.ok(response.ok,path+' '+response.status);
  return path==='ui'?response.text():response.json();
 };
 return api;
}
try{
 const model='Qwen3-0.6B';
 record.serving=(await (await fetch(base+'/v1/models')).json()).data.find(r=>r.id===model);
 assert.ok(record.serving);
 record.version=dsh('--version').trim();
 assert.equal(record.version,'0.4.0-rc.2');
 const bots=[
  {id:'chief',name:'总管',backend:'api',primary:true,model,maxOutputTokens:512,role:'只使用中文，回答简洁。',tools:[]},
  {id:'clerk',name:'文员',backend:'api',model,maxOutputTokens:512,role:'You are an assistant that uses tools to create documents.',tools:['create_file']},
 ];
 await writeFile(env.PANGDUN_BOTS,JSON.stringify(bots));
 await writeFile(join(home,'local.yml'),`- id: llm-pi-ai
  config:
    providers:
      crew-local:
        apiKeyEnv: CREWBOT_TEST_LOCAL_KEY
        api: openai-completions
        baseURL: ${base}/v1
        models:
          - id: Qwen3-0.6B
            contextWindow: 16384
            maxTokens: 4096
- id: agent-default-model
  config:
    provider: crew-local
    model: Qwen3-0.6B
`);
 record.provider='llm-pi-ai/openai-completions';
 dsh('web','--dump-config');dsh('plugin','--profile','web','add',tarball);
 console.log('PASS install',record.version);
 let api=await launch();
 console.log(await api('state'));
 const run=async(path)=>until(async()=>{
  const t=await api(path); return ['running','queued'].includes(t.state)?null:t;
 });
 const summary=await api('tickets',{botId:'chief',goal:'宿舍有5个人，每人都带来了2本书。一共有多少本书？',requestId:'one'});
 const first=await run('ticket?id='+summary.ticketId);
 record.first={id:first.id,result:first.result,state:first.state,error:first.error};
 console.log(record.first);
 assert.equal(first.state,'completed');
 assert.match(first.result,/10|十/);
 const request={botId:'clerk',goal:'请新建文件 meeting.txt，内容是：周五下午三点，请到二楼会议室参加例会。',requestId:'two',requireArtifact:true};
 const task=await api('tickets',request);
 const pending=await run('ticket?id='+task.ticketId);
 record.before={requireArtifact:pending.requireArtifact,id:pending.id,result:pending.result,state:pending.state,error:pending.error,call:pending.approval?.call};
 console.log(record.before);
 assert.equal(pending.state,'awaiting_approval');
 assert.equal(pending.requireArtifact,true);
 const {approvalId,argHash,call}=pending.approval;
 assert.equal(call.name,'create_file');
 assert.deepEqual(call.args,{path:'meeting.txt',content:'周五下午三点，请到二楼会议室参加例会。'});
 await stop();
 api=await launch();
 const body=await api('ui');
 const link=body.match(/href="(http:\/\/127\.0\.0\.1:\d+\/)"/)?.[1];
 const token=body.match(/value="([\w-]{43})"/)?.[1];
 assert.ok(link&&token);
 // A disconnected caller may only have the request it sent. Recover the
 // durable job first, then confirm a retry cannot create a second one.
 const restored=await run('ticket?requestId='+encodeURIComponent(request.requestId));
 assert.equal(restored.id,task.ticketId);
 assert.equal((await api('tickets',request)).ticketId,task.ticketId);
 assert.equal(restored.approval.approvalId,approvalId);
 assert.equal(restored.approval.argHash,argHash);
 record.restored=true;
 const headers={Authorization:'Bearer '+token,'content-type':'application/json'};
 const action=link+'api/work/'+task.ticketId;
 assert.equal((await fetch(action+'/approval',{method:'POST',headers,body:JSON.stringify({approvalId,argHash,allow:true})})).status,200);
 const done=await run('ticket?id='+task.ticketId);
 record.after={id:done.id,result:done.result,state:done.state,error:done.error,verification:done.verification};
 console.log(record.after);
 assert.equal(done.state,'completed');
 assert.equal(done.verification.state,'artifact_verified');
 const receipt=await fetch(action+'/artifacts/meeting.txt',{headers});
 assert.equal(receipt.status,200);assert.equal(await receipt.text(),call.args.content);
 record.downloaded=true;
 assert.equal((await api('tickets',request)).ticketId,task.ticketId);
 const recovered=await api('ticket?requestId='+encodeURIComponent(request.requestId));
 assert.equal(recovered.id,task.ticketId);
 assert.deepEqual(recovered.verification,done.verification);
 const history=await (await fetch(action+'/events',{headers})).text();
 const events=history.trim().split('\n').map(line=>JSON.parse(line));
 record.tools=events.filter(row=>['tool.call','tool.result'].includes(row.event)).map(row=>({event:row.event,name:row.payload.name}));
 assert.deepEqual(record.tools,[{event:'tool.call',name:'create_file'},{event:'tool.result',name:'create_file'}]);
 assert.equal((await api('tickets')).tickets.length,2);
 record.metrics=await (await fetch(link+'api/metrics',{headers})).json();
 await stop();
 dsh('plugin','--profile','web','remove','crewbot');
 assert.doesNotMatch(dsh('web','--dump-config'),/name: crewbot\/dsh-rc2/);
 record.removed=true;
 console.log('PASS DSH host to Qwen + approved tool + restart + verified file + uninstall');
}finally{
 await stop();
 await writeFile('dist/dsh-local-model.json',JSON.stringify(record,null,2)+'\n');
 await rm(home,{recursive:true,force:true,maxRetries:3});
}
