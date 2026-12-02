import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {openLedger} from '../src/ledger.mjs';
import {openMemory} from '../src/crew/memory.mjs';

async function fixture(t,keyText=randomBytes(32).toString('base64url')){
 const dir=await mkdtemp(join(tmpdir(),'crew-group-mem-'));
 const dbPath=await openLedger({dataDir:dir});
 const bootstrap=new DatabaseSync(dbPath);
 const room=bootstrap.prepare("INSERT INTO rooms(id,name,kind,members,updated_at) VALUES(?,?,'group',?,?)");
 const stamp=new Date().toISOString();
 room.run('group:room-1','合成甲群',JSON.stringify(['a7','x9']),stamp);
 room.run('group:room-2','合成乙群',JSON.stringify(['x9']),stamp);
 bootstrap.close();
 const m=openMemory({dbPath,keyText});
 let shut=false;
 const closeMemory=async()=>{if(!shut){shut=true;m.close();}};
 t.after(async()=>{await closeMemory();await rm(dir,{recursive:true,force:true});});
 return {m,dbPath,dir,keyText,closeMemory};
}

test('群共享记忆按群封装共享给全体成员，私档与群条目互不渗漏',async t=>{
 const {m}=await fixture(t);
 m.add('a7',{kind:'preference',text:'甲的私档备注',source:'本人决定',sendToModel:true});
 m.add('x9',{kind:'routine',text:'乙的私档例行',source:'本人决定',sendToModel:true});
 const added=m.groupAdd('group:room-1','a7',{kind:'project_fact',text:'甲群共享事实',source:'群成员录入',sendToModel:true});
 assert.equal(added.roomId,'group:room-1');
 assert.equal(added.sendToModel,true);
 // 共享：同群任一成员（含非录入人）都读得到
 for(const member of ['a7','x9']){
  const entries=m.groupList('group:room-1',member);
  assert.equal(entries.length,1);
  assert.equal(entries[0].text,'甲群共享事实');
  assert.equal(entries[0].botId,'a7','条目保留录入成员署名');
  assert.equal(entries[0].scope,'group:room-1');
 }
 assert.equal(m.groupList('group:room-2','x9').length,0,'群与群之间隔离');
 // 私档不进群，群条目不进私档
 assert.deepEqual(m.list('a7').map(e=>e.text),['甲的私档备注']);
 assert.equal(m.groupList('group:room-1','a7').some(e=>e.text.includes('私档')),false);
 // 私档召回绑定（byIds）照旧，且绑不到群条目
 assert.deepEqual(m.byIds('a7',[m.list('a7',{onlyApproved:true})[0].id]).map(e=>e.text),['甲的私档备注']);
 assert.throws(()=>m.byIds('a7',[added.id]),{status:409});
});

test('授权闸：onlyApproved 只放行成员自己批准（sendToModel=true）的条目',async t=>{
 const {m}=await fixture(t);
 m.groupAdd('group:room-1','a7',{kind:'project_fact',text:'允许供模型参考',source:'本人明确打开',sendToModel:true});
 m.groupAdd('group:room-1','x9',{kind:'project_fact',text:'仅群内可见不进模型',source:'本人未授权',sendToModel:false});
 assert.equal(m.groupList('group:room-1','a7').length,2,'成员可见全部群条目');
 const approved=m.groupList('group:room-1','a7',{onlyApproved:true});
 assert.deepEqual(approved.map(e=>e.text),['允许供模型参考'],'只注入成员自己批准的条目');
 assert.equal(m.groupList('group:room-1','x9',{onlyApproved:true}).length,1,'授权跟条目走，跟读取人无关');
});

test('非成员读写一律挡下，群不存在报 404，未配密钥拒绝存取',async t=>{
 const {m,dbPath}=await fixture(t);
 assert.throws(()=>m.groupList('group:room-1','ghost'),{status:403,message:/群成员/});
 assert.throws(()=>m.groupAdd('group:room-1','ghost',{kind:'preference',text:'偷写',source:'来源',sendToModel:true}),{status:403});
 assert.throws(()=>m.groupList('group:room-2','a7'),{status:403},'非本群成员读不到另一群的共享记忆');
 assert.throws(()=>m.groupAdd('group:missing','a7',{kind:'preference',text:'x',source:'s',sendToModel:true}),{status:404});
 assert.throws(()=>m.groupList('dm:chief','a7'),{status:404},'私聊会话不是群');
 const noKey=openMemory({dbPath,keyText:''});
 try{assert.throws(()=>noKey.groupList('group:room-1','a7'),{status:503},'未配密钥时拒绝存取');}
 finally{noKey.close();}
});

test('群条目同法 AES-256-GCM 封装：重启后同钥可解、异钥拒解、密文不含明文',async t=>{
 const {dir,keyText,closeMemory}=await fixture(t);
 const dbPath=join(dir,'pangdun.sqlite');
 const m=openMemory({dbPath,keyText});
 m.groupAdd('group:room-1','a7',{kind:'project_fact',text:'加密回归事实甲',source:'群成员录入',sendToModel:true});
 await closeMemory();
 m.close();
 const blob=(await readFile(join(dir,'pangdun.sqlite'))).toString('utf8');
 assert.doesNotMatch(blob,/加密回归事实甲|群成员录入/,'明文不落库');
 const reopened=openMemory({dbPath,keyText});
 assert.deepEqual(reopened.groupList('group:room-1','a7').map(e=>e.text),['加密回归事实甲']);
 reopened.close();
 const wrong=openMemory({dbPath,keyText:randomBytes(32).toString('base64url')});
 assert.throws(()=>wrong.groupList('group:room-1','a7'),{status:409,message:/原加密密钥/});
 wrong.close();
});
