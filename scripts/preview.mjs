// No listener beyond CrewBot itself. Only the local account can read the temporary entry page.
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {startServer} from '../src/server.mjs';

const real=process.argv.includes('--local-model');
const api={backend:'api',protocol:'chat',model:'Qwen3-0.6B',baseUrl:'http://127.0.0.1:19891/v1',maxOutputTokens:512};
if(real){
  const res=await fetch(api.baseUrl+'/models',{redirect:'error',signal:AbortSignal.timeout(4000)}).catch(()=>null);
  if(!res?.ok||!(await res.json()).data?.some(m=>m.id===api.model))throw Error('请先在另一终端按 docs/LOCAL-MODEL.md 启动本机体验模型。');
}
const model=real?api:{backend:'synthetic'};
// Never attach existing mail accounts, private workspaces, relay or provider credentials.
for(const key of Object.keys(process.env)){
  if(!['HOME','USERPROFILE','PATH','TMP','TEMP','TMPDIR','SYSTEMROOT','WINDIR','LOCALAPPDATA','LANG'].includes(key.toUpperCase()))
    delete process.env[key];
}
const dataDir=await mkdtemp(join(tmpdir(),'crewbot-preview-'));
const entry=join(dataDir,'login.crewbot');
const token=randomBytes(32).toString('base64url');
let server;
async function stop(){
  try{await server?.close();}finally{await rm(dataDir,{recursive:true,force:true});}
}
try{
  server=await startServer({dataDir,token,host:'127.0.0.1',port:0,synthetic:!real,allowedOrigins:[],
    memoryKey:randomBytes(32).toString('base64url'),bots:[
      {...model,id:'chief',primary:true,name:'总管',role:'只使用中文，回答简洁。',tools:[]},
      {...model,id:'clerk',name:'文员',role:'You are an assistant that uses tools to create documents.',tools:['read_file','create_file']}
    ]});
  await writeFile(entry,JSON.stringify({origin:server.url,token}),{flag:'wx',mode:0o600});
  console.log(real?'本地模型体验 · '+api.model:'合成体验 · 示例回复，文件实际写入临时目录');
  console.log('在这台电脑的浏览器打开 '+server.url+'/?preview=1');
  console.log('选择本机登录文件 '+entry+'（请勿转发）');
  console.log('先下载成果。按 Ctrl+C 停止并清除本次体验数据。');
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}catch(error){await stop();throw error;}
