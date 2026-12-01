import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {setTimeout as wait} from 'node:timers/promises';
import {openRouter} from '../src/crew/router.mjs';
import {runWatchdog} from '../src/crew/watchdog.mjs';

test('Router: real separate watchdog, independent ticket, reload, direct thread follow-up and checked artifacts',async t=>{
 const root=await mkdtemp(join(tmpdir(),'crewbot-router-'));
 const src=join(root,'src');
 await mkdir(src);await writeFile(join(src,'entry.mjs'),"import './worker.mjs';\nexport function read() {}\n");
 await writeFile(join(src,'worker.mjs'),"export function result() {}\n");
 let router;
 t.after(async()=>{router?.close();await rm(root,{recursive:true,force:true});});
 const config={dbPath:join(root,'router.sqlite'),artifactRoot:join(root,'artifacts'),sources:{example:src}};
 const open=()=>{router=openRouter(config);};
 async function completed(id,n){
  for(let i=0;i<190;i++){const x=router.get(id).events[n];if(x?.state==='completed')return x;if(x?.state==='interrupted')assert.fail(x.error);await wait(12);}
  assert.fail('worker did not deliver');
 }
 open();
 const req={source:'example',title:'查源码样例',action:'inventory',path:'',requestId:'ticket-1'};
 const task=router.initial(req);
 assert.equal(router.initial(req).id,task.id);
 const first=await completed(task.id,0);
 assert.equal(first.checkpoint.seen,2);
 const a=await router.artifact(task.id,first.id);
 assert.equal(a.kind,'SEEN');assert.equal(a.files.length,2);
 router.close();open();
 assert.equal(router.get(task.id).worker,task.worker);
 assert.equal(router.get(task.id).thread,task.thread);
 assert.throws(()=>router.onThread('unknown',{action:'file',path:'entry.mjs',requestId:'thread-invalid'}));
 const follow={kind:'follow_up',action:'file',path:'entry.mjs',requestId:'thread-valid'};
 router.onThread(task.thread,follow);
 assert.equal(router.onThread(task.thread,follow).events.length,2);
 const next=await completed(task.id,1);
 assert.equal(next.checkpoint.previous,first.id);
 const code=await router.artifact(task.id,next.id);
 assert.equal(code.linked[0].kind,'INFERRED');
 assert.equal(code.linked[0].target,'worker.mjs');
 assert.ok(code.clues.some(x=>x.line===2&&x.kind==='SEEN'));
 const final=router.finalize(task.id);
 assert.equal(final.status,'completed');
 assert.equal(final.sender,'router');
 assert.equal(final.threadId,task.thread);
 assert.deepEqual(router.finalize(task.id),final);
 router.close();open();
 assert.deepEqual(router.finalize(task.id),final);
 assert.throws(()=>router.onThread(task.thread,{action:'inventory',path:'',requestId:'post-closure'}),/已结案/u);
 const artifact=join(root,'artifacts',task.id,next.checkpoint.artifact);
 await writeFile(artifact,await readFile(artifact,'utf8')+' ');
 await assert.rejects(router.artifact(task.id,next.id),/校验失败/u);
 await assert.rejects(runWatchdog({root:src,path:'../outside',action:'file'}));
});
