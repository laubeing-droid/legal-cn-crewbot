// A detached per-user supervisor owns exactly one server child. Only its exit
// can trigger recovery. A stale PID or a failed HTTP check never triggers a kill.
import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const statusPath=home=>join(home,'running.json');
const stopPath=(home,id)=>join(home,'stop-'+id);
const pid=value=>Number.isSafeInteger(value)&&value>0;
function alive(id){
  try{process.kill(id,0);return true;}
  catch(error){if(error.code==='ESRCH')return false;throw error;}
}

export function phoneOrigin(value){
  const url=URL.parse(value);
  if(!url||url.protocol!=='https:'||url.username||url.password||
      (value!==url.origin && value!==url.origin+'/')||url.hostname.includes('*')||value.includes(','))
    throw Error('只填私网 HTTPS 地址，不要带路径、查询参数、用户名或密码。');
  return url.origin;
}
export async function configuredPhone(home){
  try{return phoneOrigin((await readFile(join(home,'phone.origin'),'utf8')).trim());}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
}

export async function current(home) {
  let record;
  try { record=JSON.parse(await readFile(statusPath(home),'utf8')); }
  catch(error) { if(error.code==='ENOENT')return null; throw error; }
  if(!pid(record.pid)||(record.supervisorPid!==undefined&&!pid(record.supervisorPid))||
     !/^[0-9a-f-]{36}$/.test(record.id)||!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(record.url))
    throw Error('本地服务状态文件无效，请检查数据目录。');
  // Keep the previous running.json format readable during a portable upgrade.
  if(record.supervisorPid && alive(record.supervisorPid))return record;
  return alive(record.pid)?record:null;
}

export async function stop(home) {
  const active=await current(home);
  if(!active)return false;
  await writeFile(stopPath(home,active.id),'',{mode:0o600});
  for(let i=0;i<300;i++){
    if((await current(home))?.id!==active.id)return true;
    await delay(100);
  }
  throw Error('服务仍在处理任务，未强行终止。请稍后重新停止。');
}

export async function healthy(active) {
  if(active.recovering||!alive(active.pid))return false;
  try{
    const response=await fetch(active.url+'/healthz',{redirect:'error',signal:AbortSignal.timeout(2500)});
    return response.ok && (await response.json()).state==='ok';
  }catch{return false;}
}

export async function launch({home, synthetic, credentials, port=synthetic?8766:8765}) {
  await mkdir(home,{recursive:true,mode:0o700});
  let active=await current(home);
  const deadline=Date.now()+22000;
  while(active){
    if(existsSync(stopPath(home,active.id)))throw Error('正在停服，未重新启动。请稍后再试。');
    if(await healthy(active))return active;
    if(!active.supervisorPid||Date.now()>=deadline)
      throw Error('后台服务暂未就绪。请查看服务状态，稍后重试。');
    await delay(300);
    active=await current(home);
  }
  const env={...process.env};
  for(const key of ['PANGDUN_TOKEN','PANGDUN_DATA','PANGDUN_SYNTHETIC','PANGDUN_BOTS','CREWBOT_MEMORY_KEY'])delete env[key];
  if(synthetic){
    for(const key of Object.keys(env))if(/^(CREWBOT_|PANGDUN_|DEEPSEEK_|DOUBAO_)/i.test(key))delete env[key];
  }else if(!env.CREWBOT_TOBS_HOME&&existsSync(join(home,'network.enabled'))){
    env.CREWBOT_TOBS_HOME=join(home,'network');
  }
  if(!synthetic&&!env.PANGDUN_ALLOWED_ORIGINS){
    const origin=await configuredPhone(home);
    if(origin)env.PANGDUN_ALLOWED_ORIGINS=origin;
  }
  const child=fork(new URL(import.meta.url),['supervise'],{
    stdio:['ignore','ignore','ignore','ipc'],detached:true,windowsHide:true,env,execArgv:[],
  });
  return new Promise((resolve,reject)=>{
    let settled=false;
    const timer=setTimeout(()=>finish(null,Error('后台启动超时，请重试启动或检查端口。')),30000);
    function finish(record,error) {
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      if(child.connected)child.disconnect();
      child.unref();
      if(error)reject(error);
      else resolve(record);
    }
    child.once('error',()=>finish(null,Error('未能启动内置运行时。')));
    child.once('exit',()=>finish(null,Error('后台进程未就绪，请检查数据目录和端口。')));
    child.once('message',message=>{
      if(message.error)finish(null,Error(message.error));
      else finish(message);
    });
    child.send({home,synthetic,credentials,port});
  });
}

async function publish(home,record){
  const temp=statusPath(home)+'.'+record.id;
  await writeFile(temp,JSON.stringify(record),{flag:'wx',mode:0o600});
  await rename(temp,statusPath(home));
}

async function supervise(settings){
  const {home}=settings;
  const id=randomUUID();
  const stopFile=stopPath(home,id);
  const retries=[1000,2000,4000,8000,16000];
  let record,worker,failures=0;
  try{
    while(!existsSync(stopFile)){
      worker=fork(new URL(import.meta.url),['serve'],{
        stdio:['ignore','ignore','ignore','ipc'],windowsHide:true,execArgv:[],
      });
      // Register exit before sending settings. The child may fail during imports.
      const child=worker;
      const exited=new Promise(resolve=>{
        worker.once('exit',()=>resolve(null));
        worker.on('error',()=>{if(!child.pid)resolve(null);});
      });
      const ready=new Promise(resolve=>worker.once('message',resolve));
      worker.send({...settings,id},error=>{if(error&&child.connected)child.disconnect();});
      const info=await Promise.race([ready,exited]);
      let started;
      if(info?.url){
        started=Date.now();
        settings.port=Number(new URL(info.url).port);
        record={id,pid:worker.pid,supervisorPid:process.pid,url:info.url,restarts:(record?.restarts??-1)+1};
        await publish(home,record);
        if(process.connected)process.send(record);
      }else if(!record){
        if(process.connected)process.send({error:info?.error||'服务启动失败，请检查数据目录。'});
        return;
      }
      await exited;
      if(existsSync(stopFile))break;
      if(started && Date.now()-started>=60000)failures=0;
      if(failures===retries.length)break;
      const until=Date.now()+retries[failures++];
      await publish(home,{...record,recovering:true});
      while(Date.now()<until&&!existsSync(stopFile))await delay(100);
    }
  }finally{
    if(worker?.connected)worker.disconnect();
    if(record && (await current(home))?.id===id)await rm(statusPath(home),{force:true});
    await rm(stopFile,{force:true});
  }
}

async function serve({home,synthetic,credentials,port,id}) {
  const {startServer}=await import('../src/server.mjs');
  const {startHeartbeat}=await import('../src/crew/watchdog.mjs');
  const {LEDGER_FILE}=await import('../src/ledger.mjs');
  if(!process.connected||existsSync(stopPath(home,id)))return process.exit(0);
  const {token,memoryKey,apiKey}=credentials;
  const dataDir=join(home,'data');
  if(!synthetic && apiKey)process.env.DEEPSEEK_API_KEY=apiKey;
  const bots=[['chief','总管','安排工作，核实交付，说明未完成的事项。'],['review','审核员','复查证据，逐条列出遗漏与修正建议。']]
    .map(([id,name,role])=>({id,name,role,primary:id==='chief',tools:['read_file','create_file'],
      ...(synthetic?{backend:'synthetic'}:{backend:'api',protocol:'chat',model:'deepseek-chat',baseUrl:'https://api.deepseek.com',keyEnv:'DEEPSEEK_API_KEY'})}));
  const app=await startServer({dataDir,token,memoryKey,synthetic,bots,port});
  let heartbeat,timer,closing=false;
  const close=async()=>{
    if(closing)return;
    closing=true;
    clearInterval(timer);
    heartbeat?.stop();
    await app.close();
    process.exit(0);
  };
  if(!process.connected||existsSync(stopPath(home,id)))return close();
  process.once('disconnect',()=>void close());
  heartbeat=startHeartbeat({dbPath:join(dataDir,LEDGER_FILE)});
  timer=setInterval(()=>{ if(existsSync(stopPath(home,id)))void close(); },300);
  process.send({url:app.url});
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url && process.send){
  const start=process.argv[2]==='supervise'?supervise:serve;
  process.once('message',settings=>start(settings).catch(error=>{
    const message=error.code==='EADDRINUSE'?'端口已被占用，请停止冲突的服务后重试。':
      '服务未能启动，请核对数据目录、访问权限和岗位配置。已启用跨机协作时也请检查私网地址。';
    if(process.connected)process.send({error:message},()=>process.exit(1));
    else process.exit(1);
  }));
}
