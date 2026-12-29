// Exercise the extracted Chinese .cmd entries in an isolated Windows CI user directory.
import {spawn} from 'node:child_process';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

assert.equal(process.platform,'win32');
assert.equal(process.env.GITHUB_ACTIONS,'true','只在临时 CI 账户运行');
const cwd=resolve(process.argv[2]);
const {stop}=await import(pathToFileURL(join(cwd,'windows','service.mjs')));
const {vault}=await import(pathToFileURL(join(cwd,'windows','vault.mjs')));
const base=await mkdtemp(join(tmpdir(),'CrewBot CI '));
const home=join(base,'CrewBot','demo');
let stage='start';
const deadline=setTimeout(()=>{
  console.error('::error title=Launcher::Timed out at '+stage);
  process.exit(1);
},75000).unref();
function run(file,answers){
  stage=file;

  return new Promise((resolve,reject)=>{
    const env={...process.env,LOCALAPPDATA:base};
    delete env.DEEPSEEK_API_KEY;
    const child=spawn(process.env.ComSpec,['/d','/c',file],{cwd,env,timeout:45000});
    let printed='';
    child.stderr.resume();
    child.stdin.on('error',()=>{});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{
      printed=(printed+chunk).slice(-2000);
      if(answers.length&&printed.includes(answers[0])){
        stage=file+' prompt '+answers.shift();
        printed='';
        if(answers.length)child.stdin.write('\r\n');
        else child.stdin.end('\r\n');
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
}catch(error){
  console.error('::error title=Launcher::'+stage+' '+error.message.split('\n')[0]);
  throw error;
}finally{
  stage='close test server';
  await stop(home);
  // Only remove CrewBot's disposable profile. An open default browser may
  // own other cache files in the CI runner's temporary LocalAppData.
  stage='remove disposable CrewBot profile';
  await rm(join(base,'CrewBot'),{recursive:true,force:true,maxRetries:5});
  clearTimeout(deadline);
}
