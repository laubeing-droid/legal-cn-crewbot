import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { startServer } from './server.mjs';

if(process.argv[2]==='token') {
  console.log(randomBytes(32).toString('base64url'));
} else {
  try {
    const synthetic=process.env.PANGDUN_SYNTHETIC==='1';
    const bots=synthetic&&!process.env.PANGDUN_BOTS
      ? [{id:'chief',name:'胖蹲',role:'合成调度',backend:'synthetic',primary:true,tools:['read_file','create_file']},{id:'math',name:'数学研究员',role:'合成角色',backend:'synthetic',tools:['read_file','create_file']},{id:'review',name:'独立验收',role:'合成角色',backend:'synthetic',tools:['read_file','create_file']}]
      : JSON.parse((await readFile(process.env.PANGDUN_BOTS || new URL('../config/bots.example.json',import.meta.url),'utf8')).replace(/^\uFEFF/,''));
    const port=Number(process.env.PANGDUN_PORT || '8765');
    if(!Number.isInteger(port)||port<0||port>65535)throw new Error('端口无效');
    const analysisSources=JSON.parse(process.env.CREWBOT_ANALYSIS_SOURCES||'{}');
    const server=await startServer({port,analysisSources,dataDir:resolve(process.env.PANGDUN_DATA || resolve(homedir(),synthetic?'pangdun-demo':'pangdun-data')),token:process.env.PANGDUN_TOKEN,bots,synthetic});
    console.log('胖蹲已启动：'+server.url+(synthetic?'（合成模式）':''));
    const stop=()=>server.close().catch(()=>{process.exitCode=1;});
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
  }catch(e){console.error('未启动：'+e.message);process.exitCode=1;}
}
