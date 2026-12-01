import {spawn} from 'node:child_process';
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
