// Exercise the extracted Chinese .cmd entries in an isolated Windows CI user directory.
import {get} from 'node:http';
import {spawn,spawnSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

assert.equal(process.platform,'win32');
assert.equal(process.env.GITHUB_ACTIONS,'true','只在临时 CI 账户运行');
const cwd=resolve(process.argv[2]);
const {stop,current}=await import(pathToFileURL(join(cwd,'windows','service.mjs')));
const {vault}=await import(pathToFileURL(join(cwd,'windows','vault.mjs')));
const {setStartup,startupEntry}=await import(pathToFileURL(join(cwd,'windows','startup.mjs')));
const base=await mkdtemp(join(tmpdir(),'CrewBot CI '));
const home=join(base,'CrewBot','demo');
const team=join(base,'CrewBot','team');
const startup=join(base,'临时启动目录');
const env={...process.env,LOCALAPPDATA:base};
for(const key of Object.keys(env))if(/^(NODE_OPTIONS|NODE_PATH|CREWBOT_|DEEPSEEK_|PANGDUN_|DOUBAO_)/i.test(key))delete env[key];
let stage='start';
const deadline=setTimeout(()=>{
  console.error('::error title=Launcher::Timed out at '+stage);
  process.exit(1);
},150000).unref();
function run(file,answers,folder=cwd){
  stage=file;

  return new Promise((resolve,reject)=>{
    const child=spawn(process.env.ComSpec,['/d','/c',file],{cwd:folder,env,timeout:45000});
    let printed='';
    child.stderr.resume();
    child.stdin.on('error',()=>{});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      printed=(printed+chunk).slice(-2000);
      if(!answers.length)return;
      const [prompt,answer='']=Array.isArray(answers[0])?answers[0]:[answers[0]];
      if(printed.includes(prompt)){
        stage=file+' prompt '+prompt;
        answers.shift();
        printed='';
        if(answers.length)child.stdin.write(answer+'\r\n');
        else child.stdin.end(answer+'\r\n');
      }
    });
    if(!answers.length)child.stdin.end('\r\n');
    child.on('error',reject);
    child.on('exit',code=>{
      // A browser child can keep inherited handles open after cmd has exited.
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      if(code===0&&!answers.length){
        stage=file+' exited';
        resolve();
      }
      else reject(Error(file+' 退出码 '+code+'，未经过的提示数 '+answers.length));
    });
  });
}
try{
  await run('双击启动.cmd',['[1]','按 Y']);
  const {url}=JSON.parse(await readFile(join(home,'running.json'),'utf8'));
  assert.equal(url,'http://127.0.0.1:8766');
  stage='read identity';
  const {token}=await vault(home);
  stage='read two roles';
  const response=await fetch(url+'/api/state',{headers:{Authorization:'Bearer '+token},redirect:'error'});
  assert.equal(response.status,200);
  assert.deepEqual((await response.json()).bots.map(b=>b.id).sort(),['chief','review']);
  await run('停止服务.cmd',[]);
  await assert.rejects(readFile(join(home,'running.json')),{code:'ENOENT'});
  console.log('PASS 便携版首次回车、关闭启动器、后台两岗位鉴权与命令停服');
  // No access to the real Windows Startup folder. The CLI cancellation path must
  // return before resolving it. Run the actual startup command in a disposable folder.
  await run('双击启动.cmd',[['[1]','3'],'按 Y']);
  await run('启用登录启动.cmd',[['确认后按 Y','N']]);
  await run('配置跨机协作.cmd',['选择监听地址','设备名称',['开放的岗位 ID','chief'],['确认后按 Y','Y']]);
  const formal=await vault(team);
  const network=async()=>{
    const active=await current(team);
    assert.equal(active.url,'http://127.0.0.1:8765');
    const r=await fetch(active.url+'/api/network',{headers:{Authorization:'Bearer '+formal.token},redirect:'error'});
    assert.equal(r.status,200);
    return r.json();
  };
  const origin='https://crewbot.private.test';
  function viaProxy(){
    return new Promise((resolve,reject)=>{
      get('http://127.0.0.1:8765/api/state',{headers:{Host:new URL(origin).host,Origin:origin,
        Authorization:'Bearer '+formal.token}},r=>{r.resume();resolve(r.statusCode);}).on('error',reject);
    });
  }
  assert.equal(await viaProxy(),403);
  await run('配置手机访问.cmd',[['输入私网 HTTPS 地址',origin],['确认后按 Y','N']]);
  assert.equal(await viaProxy(),403);
  await run('配置手机访问.cmd',[['输入私网 HTTPS 地址',origin],['确认后按 Y','Y']]);
  assert.equal(await viaProxy(),200);
  stage='check private Tobs adapter';
  const before=await network();
  assert.equal(before.enabled,true);
  assert.equal(before.self.origin,'http://127.0.0.1:8767');
  assert.deepEqual(before.directory.map(b=>b.botSlug),['chief']);
  await run('停止服务.cmd',[]);
  stage='create disposable login command';
  await setStartup(startup,true);
  await setStartup(startup,true);
  const link=await startupEntry(startup);
  assert.equal(link.filename,'CrewBot-login.cmd');
  assert.equal(link.cwd.toLowerCase(),cwd.toLowerCase());
  const entry=await readFile(link.path,'utf8');
  assert.ok(entry.includes('"runtime\\node.exe" "windows\\launcher.mjs" login'));
  assert.ok(!entry.includes(formal.token)&&!entry.includes(formal.memoryKey));
  await run(link.filename,[],startup);
  const first=await current(team);
  await run(link.filename,[],startup);
  assert.equal((await current(team)).id,first.id);
  assert.equal((await network()).self.hostId,before.self.hostId);
  await setStartup(startup,false);
  assert.equal(await startupEntry(startup),null);
  assert.equal((await current(team)).id,first.id);
  assert.equal(await viaProxy(),200);
  await run('关闭手机访问.cmd',[['确认后按 Y','Y']]);
  assert.equal(await viaProxy(),403);
  console.log('PASS 明确设置手机来源、登录后沿用、取消设置。不需要开放公网端口。');
  await run('关闭跨机协作.cmd',[['确认后按 Y','Y']]);
  assert.equal((await network()).enabled,false);
  await run('停止服务.cmd',[]);
  assert.equal(await current(team),null);
  console.log('PASS 跨机向导、正式团队、临时目录安装登录启动项并实际执行、身份复用、撤销和关闭跨机');
  stage='interrupt and recover extracted service';
  const result=spawnSync(join(cwd,'runtime','node.exe'),[fileURLToPath(new URL('./windows-recovery.mjs',import.meta.url)),cwd],
    {cwd,env,stdio:'inherit',timeout:30000});
  assert.equal(result.status,0);
}catch(error){
  console.error('::error title=Launcher::'+stage+' '+error.message.split('\n')[0]);
  throw error;
}finally{
  stage='close test server';
  await stop(home);
  await stop(team);
  // Only remove CrewBot's disposable profile. An open default browser may
  // own other cache files in the CI runner's temporary LocalAppData.
  stage='remove disposable CrewBot profile';
  await rm(join(base,'CrewBot'),{recursive:true,force:true,maxRetries:5});
  await rm(startup,{recursive:true,force:true,maxRetries:5});
  clearTimeout(deadline);
}
