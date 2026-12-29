// Dedicated background child. An ordinary user can stop their own instance
// through its local directory, without a TCP administration API or PID kills.
import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { startServer } from '../src/server.mjs';
import { startHeartbeat } from '../src/crew/watchdog.mjs';
import { LEDGER_FILE } from '../src/ledger.mjs';

const statusPath=home=>join(home,'running.json');
const stopPath=(home,id)=>join(home,'stop-'+id);

async function current(home) {
  let record;
  try { record=JSON.parse(await readFile(statusPath(home),'utf8')); }
  catch(error) { if(error.code==='ENOENT')return null; throw error; }
  if(!Number.isSafeInteger(record.pid)||record.pid<1||!/^[0-9a-f-]{36}$/.test(record.id)||
     !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(record.url))throw Error('本地服务状态文件无效，请检查数据目录。');
  try { process.kill(record.pid,0); }
  catch(error) { if(error.code==='ESRCH')return null; throw error; }
  return record;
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

export async function launch({home, synthetic, credentials, port=synthetic?8766:8765}) {
  await mkdir(home,{recursive:true,mode:0o700});
  const active=await current(home);
  if(active){
    const response=await fetch(active.url+'/healthz',{redirect:'error',signal:AbortSignal.timeout(2500)});
    if(!response.ok || (await response.json()).state!=='ok')throw Error('后台进程未通过健康检查。');
    return active;
  }
  const env={...process.env};
  for(const key of ['PANGDUN_TOKEN','PANGDUN_DATA','PANGDUN_SYNTHETIC','PANGDUN_BOTS','CREWBOT_MEMORY_KEY'])delete env[key];
  if(synthetic)for(const key of Object.keys(env)){
    if(/^(CREWBOT_|PANGDUN_|DEEPSEEK_|DOUBAO_)/i.test(key))delete env[key];
  }
  const child=fork(new URL(import.meta.url),[],{
    stdio:['ignore','ignore','ignore','ipc'],detached:true,windowsHide:true,env,execArgv:[],
  });
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>finish(null,Error('后台启动超时，请重试启动或检查端口。')),30000);
    function finish(record, error) {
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

async function serve({home,synthetic,credentials,port}) {
  const {token,memoryKey,apiKey}=credentials;
  const dataDir=join(home,'data');
  if(!synthetic && apiKey)process.env.DEEPSEEK_API_KEY=apiKey;
  const bots=[['chief','总管','安排工作，核实交付，说明未完成的事项。'],['review','审核员','复查证据，逐条列出遗漏与修正建议。']]
    .map(([id,name,role])=>({id,name,role,primary:id==='chief',tools:['read_file','create_file'],
      ...(synthetic?{backend:'synthetic'}:{backend:'api',protocol:'chat',model:'deepseek-chat',baseUrl:'https://api.deepseek.com',keyEnv:'DEEPSEEK_API_KEY'})}));
  const app=await startServer({dataDir,token,memoryKey,synthetic,bots,port});
  const id=randomUUID();
  const record={id,pid:process.pid,url:app.url};
  let heartbeat,timer;
  const close=async()=>{
    clearInterval(timer);
    heartbeat?.stop();
    await app.close();
    if((await current(home))?.id===id)await rm(statusPath(home));
    await rm(stopPath(home,id),{force:true});
  };
  try {
    heartbeat=startHeartbeat({dbPath:join(dataDir,LEDGER_FILE)});
    const temp=statusPath(home)+'.'+id;
    await writeFile(temp,JSON.stringify(record),{flag:'wx',mode:0o600});
    await rename(temp,statusPath(home));
    timer=setInterval(()=>{ if(existsSync(stopPath(home,id)))void close(); },500);
    process.send?.(record);
  }catch(error){await close();throw error;}
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url && process.send) {
  process.once('message',settings=>serve(settings).catch(error=>{
    const message=error.code==='EADDRINUSE'?'端口已被占用，请停止冲突的服务后重试。':'服务未能启动，请核对数据目录、访问权限和岗位配置。';
    process.send?.({error:message},()=>process.exit(1));
  }));
}
