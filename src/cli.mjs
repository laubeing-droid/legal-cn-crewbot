import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';
import { LEDGER_FILE } from './ledger.mjs';
import { startHeartbeat, superviseService } from './crew/watchdog.mjs';

if(process.argv[2]==='token') {
  console.log(randomBytes(32).toString('base64url'));
} else if(process.argv[2]==='watch') {
  // A11 独立看门狗：只读 runtime_owner（PID 探活 + heartbeat_at 新鲜度），
  // 60s 无心跳或 PID 死即回收重启主服务（cli.mjs 默认分支）。自身不写任何业务事件。
  const synthetic=process.env.PANGDUN_SYNTHETIC==='1';
  const dataDir=resolve(process.env.PANGDUN_DATA || resolve(homedir(),synthetic?'pangdun-demo':'pangdun-data'));
  console.log('胖蹲看门狗已启动：监视 '+join(dataDir,LEDGER_FILE));
  const supervisor=superviseService({dbPath:join(dataDir,LEDGER_FILE),cliPath:fileURLToPath(import.meta.url)});
  const stop=()=>supervisor.stop();
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
} else {
  try {
    const synthetic=process.env.PANGDUN_SYNTHETIC==='1';
    const bots=synthetic&&!process.env.PANGDUN_BOTS
      ? [{id:'chief',name:'胖蹲',role:'合成调度',backend:'synthetic',primary:true,tools:['read_file','create_file']},{id:'math',name:'数学研究员',role:'合成角色',backend:'synthetic',tools:['read_file','create_file']},{id:'review',name:'独立验收',role:'合成角色',backend:'synthetic',tools:['read_file','create_file']}]
      : JSON.parse((await readFile(process.env.PANGDUN_BOTS || new URL('../config/bots.example.json',import.meta.url),'utf8')).replace(/^\uFEFF/,''));
    const port=Number(process.env.PANGDUN_PORT || '8765');
    if(!Number.isInteger(port)||port<0||port>65535)throw new Error('端口无效');
    const analysisSources=JSON.parse(process.env.CREWBOT_ANALYSIS_SOURCES||'{}');
    const dataDir=resolve(process.env.PANGDUN_DATA || resolve(homedir(),synthetic?'pangdun-demo':'pangdun-data'));
    const server=await startServer({port,analysisSources,dataDir,token:process.env.PANGDUN_TOKEN,bots,synthetic});
    console.log('胖蹲已启动：'+server.url+(synthetic?'（合成模式）':''));
    // A11 心跳：startServer 返回即代表本进程已取得 runtime_owner 锁；
    // 此后每 5s 用独立连接刷新 heartbeat_at（core.mjs 零改动）。
    const heartbeat=startHeartbeat({dbPath:join(dataDir,LEDGER_FILE)});
    const stop=()=>{heartbeat.stop();server.close().catch(()=>{process.exitCode=1;});};
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
  }catch(e){console.error('未启动：'+e.message);process.exitCode=1;}
}
