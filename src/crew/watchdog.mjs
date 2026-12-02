import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

const worker=fileURLToPath(new URL('./analyze-worker.mjs',import.meta.url));
export function superviseAnalysis(args,{timeoutMs=12000,signal}={}){
 return new Promise((resolve,reject)=>{
  let child, settled=false, timeout;
  if(signal?.aborted){reject(Error('已取消'));return;}
  if(!Number.isInteger(timeoutMs)||timeoutMs<50||timeoutMs>60000){reject(Error('watchdog deadline invalid'));return;}
  child=spawn(process.execPath,['--max-old-space-size=96',worker,'--stdin'],{
   windowsHide:true,shell:false,stdio:['pipe','pipe','pipe'],env:{},cwd:args.root,
  });
  const finish=(error,value)=>{
   if(settled)return;settled=true;clearTimeout(timeout);signal?.removeEventListener('abort',abort);
   if(error)reject(error);else resolve(value);
  };
  const abort=()=>{child.kill('SIGKILL');finish(Error('Worker 已请求终止，未自动重跑'));};
  timeout=setTimeout(abort,timeoutMs).unref();
  signal?.addEventListener('abort',abort,{once:true});
  let out=0;const buf=[];
  child.stdout.on('data',chunk=>{
   out+=chunk.length;
   if(out>450000){abort();return;}
   buf.push(chunk);
  });
  child.stderr.resume();
  child.stdin.on('error',()=>{});
  child.on('error',()=>finish(Error('Worker 未启动')));
  child.on('close',code=>{
   if(code!==0){finish(Error('Worker 校验未过，任务未自动重跑'));return;}
   try{finish(null,JSON.parse(Buffer.concat(buf)));}catch{finish(Error('Worker 回执不可解析'));}
  });
  child.stdin.end(JSON.stringify(args));
 });
}

if(process.argv[2]==='--watch'){
 try{
  let raw='';
  for await(const chunk of process.stdin){raw+=chunk;if(raw.length>8192)throw Error('input limit');}
  const {args,timeoutMs}=JSON.parse(raw);
  console.log(JSON.stringify(await superviseAnalysis(args,{timeoutMs})));
 }catch{console.error('Watchdog: local worker stopped or failed.');process.exitCode=1;}
}

const executable=fileURLToPath(import.meta.url);
export function runWatchdog(args,{timeoutMs=12000}={}){
 return new Promise((resolve,reject)=>{
  const p=spawn(process.execPath,[executable,'--watch'],{shell:false,windowsHide:true,stdio:['pipe','pipe','pipe'],env:{}});
  const buf=[];let bytes=0;
  const deadline=setTimeout(()=>{p.kill('SIGKILL');reject(Error('Watchdog timed out'));},timeoutMs+3000).unref();
  p.stdin.on('error',()=>{});
  p.stderr.resume();
  p.stdout.on('data',b=>{bytes+=b.byteLength;if(bytes>450000){p.kill('SIGKILL');return;}buf.push(b);});
  p.on('error',()=>{clearTimeout(deadline);reject(Error('Watchdog launch failed'));});
  p.on('close',code=>{
   clearTimeout(deadline);
   if(code!==0){reject(Error('独立 Worker 未返回成功；保持中断，不自动重跑。'));return;}
   try{resolve(JSON.parse(Buffer.concat(buf)));}catch{reject(Error('Watchdog returned invalid data'));}
  });
  p.stdin.end(JSON.stringify({args,timeoutMs}));
 });
}

// —— A11 通用监管：主服务进程活性与重启。——
// 职责边界：只看 runtime_owner 的 PID 探活与心跳新鲜度，失联即回收重启；
// 绝不写任何「已执行/已交付」业务判断（本模块对业务账零写入，心跳由 cli.mjs 自己写）。
// 接管是否成功只认 runtime_owner 锁：旧进程还在时新进程拿不到锁即自行退出（cli 默认分支 409）。
// 心跳落 runtime_heartbeat 伴生表而非 runtime_owner.heartbeat_at：core.mjs 对 runtime_owner
// 的写入是定位 VALUES（core.mjs 零改动为波次验收项），加列会让旧式 REPLACE 因列数不符而失败。
const HEARTBEAT_TABLE='runtime_heartbeat';
const isoNow=()=>new Date().toISOString();
const hasHeartbeatTable=db=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(HEARTBEAT_TABLE);
const ensureHeartbeatTable=db=>{
 db.exec(`CREATE TABLE IF NOT EXISTS ${HEARTBEAT_TABLE}(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), heartbeat_at TEXT NOT NULL
 )`);
};

// cli.mjs 默认分支的心跳写入：startServer 返回后调用。独立 DatabaseSync 连接，
// 每 intervalMs 刷新一次心跳行（core.mjs 零改动）。
export function startHeartbeat({dbPath,intervalMs=5000}={}){
 const db=new DatabaseSync(dbPath,{timeout:5000});
 db.exec('PRAGMA busy_timeout=5000;');
 ensureHeartbeatTable(db);
 const beat=db.prepare(`INSERT OR REPLACE INTO ${HEARTBEAT_TABLE}(singleton,heartbeat_at) VALUES(1,?)`);
 beat.run(isoNow());
 const timer=setInterval(()=>beat.run(isoNow()),intervalMs);
 timer.unref();
 return {stop(){clearInterval(timer);db.close();}};
}

// watch 常驻监管循环。spawnService 仅作测试注入缝；生产即 spawn 同 env 的 cli.mjs 默认分支。
export function superviseService({dbPath,cliPath,pollMs=5000,heartbeatTimeoutMs=60000,killGraceMs=10000,spawnService,log=console.error}={}){
 const db=new DatabaseSync(dbPath,{timeout:5000});
 db.exec('PRAGMA busy_timeout=5000;');
 const readOwner=()=>{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_owner'").get())return null;
  const row=db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get();
  if(!row)return null;
  const heartbeatAt=hasHeartbeatTable(db)
   ?db.prepare('SELECT heartbeat_at FROM '+HEARTBEAT_TABLE+' WHERE singleton=1').get()?.heartbeat_at??null
   :null;
  return {pid:row.pid,heartbeatAt};
 };
 const pidAlive=pid=>{try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}};
 const waitForExit=async pid=>{
  const deadline=Date.now()+killGraceMs;
  while(Date.now()<deadline){
   if(!pidAlive(pid))return true;
   await new Promise(resolve=>setTimeout(resolve,200));
  }
  return !pidAlive(pid);
 };
 const stopProcess=async pid=>{
  try{process.kill(pid,'SIGTERM');}catch{} // ESRCH：刚退出属正常竞态，不是被吞的错误
  if(await waitForExit(pid))return true;
  try{process.kill(pid,'SIGKILL');}catch{}
  return waitForExit(pid);
 };
 const takeOver=()=>new Promise(resolve=>{
  const child=spawnService?spawnService():spawn(process.execPath,[cliPath],{env:process.env,windowsHide:true,shell:false,stdio:'inherit'});
  let done=false;
  const owned=()=>{
   try{const owner=readOwner();return !!owner&&owner.pid===child.pid;}catch{return false;}
  };
  const finish=result=>{
   if(done)return;done=true;
   clearInterval(poll);child.off('exit',onExit);child.off('error',onError);
   resolve(result);
  };
  // 接管成功标志：runtime_owner 锁易主到本代子进程。
  const poll=setInterval(()=>{if(owned())finish(true);},Math.min(pollMs,500));
  const onExit=()=>{
   // 子进程没拿到锁就退出：锁未易主（旧进程仍在干活，或子进程自检未过），不重复启动、不执行任何动作。
   log(owned()?'watchdog：新进程曾取得锁后退出':'watchdog：新进程未取得 runtime_owner 锁即退出（锁未易主，不重复启动）');
   finish(owned());
  };
  const onError=()=>finish(false);
  child.on('exit',onExit);child.on('error',onError);
 });
 // heartbeat 列缺失（旧库未写过心跳）时无从算「60s 无心跳」，从首次观察到起给同一超时窗口。
 const nullSince=new Map();
 const staleHeartbeat=owner=>{
  const stamp=Date.parse(owner.heartbeatAt);
  if(Number.isFinite(stamp))return Date.now()-stamp>heartbeatTimeoutMs;
  const since=nullSince.get(owner.pid)??Date.now();
  nullSince.set(owner.pid,since);
  return Date.now()-since>heartbeatTimeoutMs;
 };
 let stopped=false,timer=null;
 const tick=async()=>{
  if(stopped)return;
  try{
   const owner=readOwner();
   if(owner&&Number.isInteger(owner.pid)){
    const dead=!pidAlive(owner.pid);
    const stale=staleHeartbeat(owner);
    if(dead||stale){
     log('watchdog：'+(dead?'进程已消失':'心跳超时')+'（pid='+owner.pid+'），回收并重启主服务');
     nullSince.delete(owner.pid);
     if(!dead)await stopProcess(owner.pid);
     await takeOver();
    }else nullSince.delete(owner.pid);
   }
  }catch(error){log('watchdog：巡检失败，下轮重试——'+error.message);}
  if(!stopped)timer=setTimeout(tick,pollMs);
 };
 timer=setTimeout(tick,pollMs);
 return {stop(){stopped=true;clearTimeout(timer);db.close();}};
}
