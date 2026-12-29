// Running as an unprivileged user in one isolated test container.
import {createInterface} from 'node:readline';
import {networkInterfaces} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';

const address=Object.values(networkInterfaces()).flat().find(a=>!a.internal&&a.family==='IPv4').address;
const token=randomUUID(),name=process.argv[2],home='/tmp/net';
await mkdir(home,{mode:0o700});
await writeFile(home+'/settings.json',JSON.stringify({name,address,publish:['chief','math']}));
const model=process.argv[3];
if(model){
  await writeFile(home+'/bots.json',JSON.stringify([{
    id:'math',primary:true,name:'文员',role:'You are an assistant that uses tools to review files and create documents.',
    backend:'api',protocol:'chat',model,baseUrl:'http://127.0.0.1:19895/v1',
    maxOutputTokens:512,tools:['read_file','create_file']
  }]));
}
let cli;
async function start(){
  cli=spawn(process.execPath,['src/cli.mjs'],{env:{PATH:process.env.PATH,PANGDUN_TOKEN:token,
    ...(model?{PANGDUN_BOTS:home+'/bots.json'}:{PANGDUN_SYNTHETIC:'1'}),PANGDUN_DATA:'/tmp/team',CREWBOT_TOBS_HOME:home},stdio:['ignore','pipe','inherit']});
  await once(cli.stdout,'data',{signal:AbortSignal.timeout(10000)});
}
async function stop(){
  const done=once(cli,'exit');cli.kill('SIGKILL');await done;
}
const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
async function http(path,action,file,credential=token){
  const headers={Authorization:'Bearer '+credential};
  let body;
  if(file){
    body=new FormData();
    body.set('action',JSON.stringify(action));
    body.set('file',new Blob([file.data]),file.name);
  }else if(action){
    headers['Content-Type']='application/json';body=JSON.stringify(action);
  }
  return fetch('http://127.0.0.1:8765'+path,{method:body?'POST':'GET',body,headers,redirect:'error'});
}
async function run({path='/api/network',action,file,from,download,expect=200,interrupt,device,asDevice,corrupt}){
  if(corrupt){
    const db=new DatabaseSync(home+'/tobs.sqlite');
    try{assert.equal(db.prepare('UPDATE mail_files SET data=zeroblob(length(data)) WHERE id=?').run(corrupt).changes,1);}
    finally{db.close();}
    return true;
  }
  if(action)action.confirmed=true;
  if(file)file.data=Buffer.from(file.data,'base64');
  if(from){
    // The reply uses only this role's local accepted workspace copy.
    assert.match(from.workspaceName,/^incoming-[a-f0-9]{32}\.[a-z0-9]+$/);
    const data=await readFile('/tmp/team/crewbot-workspaces/math/'+from.workspaceName);
    assert.equal(hash(data),from.attachment.hash);
    file={name:from.attachment.name,data};
  }
  let auth=token;
  if(asDevice){
    const {offer}=await (await http('/api/devices',{action:'offer',confirmed:true})).json();
    const grant=await (await http('/api/devices/redeem',{offer,name:'移动端测试'})).json();
    assert.ok(grant.credential);auth=grant.credential;
  }
  if(action?.action==='restart'){
    await stop();await start();return true;
  }
  if(interrupt){
    const pending=http(path,action).catch(()=>null);
    let found;
    for(let i=0;i<500;i++){
      const rows=(await (await http(path)).json()).messages;
      found=rows.find(row=>row.id===action.id).attachment;
      if(found.received)break;
      await wait(4);
    }
    assert.ok(found.received>0&&!found.ready);
    await stop();await pending;
    await start();
    const state=(await (await http(path)).json()).messages.find(m=>m.id===action.id);
    assert.ok(state.attachment.received>=found.received&&!state.attachment.ready&&!state.task);
    return state.attachment;
  }
  const response=await http(path,action,file,device?'invalid':auth);
  if(response.status!==expect)throw Error(response.status+' '+path+' '+(await response.text()).slice(0,130));
  if(download){
    const bytes=Buffer.from(await response.arrayBuffer());
    await writeFile('/tmp/download',bytes);
    const sum=execFileSync('sha256sum',['/tmp/download'],{encoding:'utf8'}).split(' ')[0];
    return {hash:'sha256:'+sum,size:bytes.length};
  }
  if(path.endsWith('/events'))return (await response.text()).trim().split('\n').map(row=>JSON.parse(row));
  return response.json();
}
await start();
for await(const line of createInterface({input:process.stdin})){
  try{console.log(JSON.stringify({result:await run(JSON.parse(line))}));}
  catch(e){console.log(JSON.stringify({error:e.stack}));}
}
await stop();
