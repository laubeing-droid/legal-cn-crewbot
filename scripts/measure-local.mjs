// 同一台机器的前后对照。无真实服务调用、无生产数据；每次用独立进程和空账本。
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
const quantile=(list,p)=>list.sort((a,b)=>a-b)[Math.ceil(list.length*p)-1];
if(process.argv[2]!=='--sample'){
 const pair=process.argv[2]==='--compare';
 if(pair&&!process.argv[3])throw Error('请指定基线检出目录');
 const sources=pair?[process.argv[3],'.']:[process.argv[2]||'.'];
 const samples=sources.map(()=>[]);
 for(let i=0;i<(pair?9:5);i++){
  // Alternate order so one revision doesn't get all the warm or busy samples.
  for(let j=0;j<sources.length;j++){
   const index=(i+j)%sources.length;
   samples[index].push(JSON.parse(execFileSync(process.execPath,[fileURLToPath(import.meta.url),'--sample',sources[index]],
     {encoding:'utf8',env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot}})));
  }
 }
 const reports=samples.map(records=>({
   node:process.version,
   median:Object.fromEntries(Object.keys(records[0]).map(k=>[k,quantile(records.map(r=>r[k]),0.5)])),
   records
 }));
 console.log(JSON.stringify(pair?{before:reports[0],after:reports[1]}:reports[0],null,2));
}else{
 const token=randomUUID(),dataDir=await mkdtemp(join(tmpdir(),'crewbot-bench-'));
 const start=performance.now();
 const {startServer}=await import(pathToFileURL(resolve(process.argv[3],'src/server.mjs')));
 const bots=['chief','review'].map((id,i)=>({id,name:id,backend:'api',primary:i===0,tools:[]}));
 let requests=0;
 const app=await startServer({bots,token,dataDir,crewModel:async()=>{requests++;return {text:'已核对'};}});
 const startupMs=performance.now()-start;
 async function api(path,body){
   const response=await fetch(app.url+'/api/'+path,{headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
    method:body?'POST':'GET',body:body?JSON.stringify(body):undefined});
   assert.ok(response.ok);return response.json();
 }
 try{
  const times=[];
  for(let i=0;i<210;i++){
   const t=performance.now();await api('state');if(i>=10)times.push(performance.now()-t);
  }
  const t=performance.now();
  for(let i=0;i<40;i++)await api('work',{botId:bots[i%2].id,goal:'核对',requestId:'sample-'+i});
  let records;
  do{
    records=(await api('work')).tasks;
    assert.ok(performance.now()-t<10000,'等待工单超时');
  }while(records.filter(r=>r.state==='completed').length<40);
  assert.equal(requests,40);
  const row={startupMs,stateP50:quantile(times,.5),stateP95:quantile(times,.95),fortyMs:performance.now()-t,rssMiB:process.memoryUsage.rss()/1048576};
  console.log(JSON.stringify(Object.fromEntries(Object.entries(row).map(([k,v])=>[k,+v.toFixed(3)]))));
 }finally{await app.close();await rm(dataDir,{recursive:true,force:true});}
}
