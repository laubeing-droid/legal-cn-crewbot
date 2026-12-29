import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, link, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkLocalIsolation, LocalToolError, localToolDefinitions, runLocalTool } from '../src/crew/local-exec.mjs';

const compatible = process.platform==='linux' && process.arch==='x64' && existsSync('/usr/bin/bwrap');

async function fixture(t) {
  const parent=await mkdtemp(join(tmpdir(),'crew-local-test-'));
  t.after(()=>rm(parent,{recursive:true,force:true}));
  const root=join(parent,'approved');
  await mkdir(join(root,'team'),{recursive:true});
  await writeFile(join(root,'team','notes.txt'),'一号\n第二行\n三号\n');
  await writeFile(join(root,'project.md'),'# 合成项目');
  await writeFile(join(parent,'outside.txt'),'NEVER RETURN EXTERNAL TEXT');
  return {root,parent};
}
const code=(code)=>({name:'LocalToolError',code});

test('runner advertises only four fixed read commands and rejects any extra or unsafe input',async()=>{
  assert.deepEqual(localToolDefinitions.map(x=>x.name),['list','stat','sha256','read_text']);
  assert.ok(localToolDefinitions.every(x=>x.parameters.additionalProperties===false));
  for (const [action,args] of [
    ['shell',{command:'pwd'}],['create_file',{path:'note.txt'}],['list',{root:'/'}],
    ['stat',{path:'note.txt',extra:true}],['read_text',{path:'note.txt',startLine:8,endLine:1}],
    ['read_text',{path:'note.txt',startLine:1,endLine:201}],
  ]) await assert.rejects(runLocalTool({root:'/',action,args}),code('BAD_INPUT'));
  for(const path of ['/etc/passwd','../outside.txt','folder/../inside.txt','folder//doc.md',
    'C:/some-file.txt','foo\\bar.txt','.env','keys/api_key.txt','con.txt','node_modules/file.json']) {
    await assert.rejects(runLocalTool({root:'/',action:'stat',args:{path}}),code('PATH_REJECTED'));
  }
});

test('runtime is real read-only and sockets are rejected by kernel', {skip:!compatible}, async(t)=>{
  const {root}=await fixture(t);
  const before=await readdir(root);
  assert.deepEqual(await checkLocalIsolation({root}),{socketDenied:true,readOnlyMount:true});
  assert.deepEqual(await readdir(root),before);
  assert.equal(await readFile(join(root,'project.md'),'utf8'),'# 合成项目');
});

test('fixed inventory, read selection, stat and SHA round-trip over real isolation', {skip:!compatible}, async(t)=>{
  const {root}=await fixture(t);
  await writeFile(join(root,'.githidden'),'not exposed');
  await writeFile(join(root,'api-key.txt'),'not exposed');
  await writeFile(join(root,'secret.json'),'not exposed');
  await writeFile(join(root,'run.exe'),'not exposed');
  const listed=await runLocalTool({root,action:'list'});
  assert.equal(listed.truncated,false);
  assert.deepEqual(listed.entries.map(x=>x.name).sort(),['project.md','team']);
  const content='一号\n第二行\n三号\n';
  const byteLen=Buffer.byteLength(content);
  const expectedSha=createHash('sha256').update(content).digest('hex');
  assert.deepEqual(await runLocalTool({root,action:'stat',args:{path:'team/notes.txt'}}),{
    path:'team/notes.txt',kind:'file',bytes:byteLen,
  });
  assert.deepEqual(await runLocalTool({root,action:'sha256',args:{path:'team/notes.txt'}}),{
    path:'team/notes.txt',bytes:byteLen,sha256:expectedSha,
  });
  assert.deepEqual(await runLocalTool({root,action:'read_text',args:{path:'team/notes.txt',startLine:2,endLine:3}}),{
    path:'team/notes.txt',bytes:byteLen,sha256:expectedSha,totalLines:4,fromLine:2,throughLine:3,text:'第二行\n三号',truncated:false,
  });
});

test('symlink traversal, aliases, bad roots and absent paths are not admitted', {skip:!compatible}, async(t)=>{
  const {root,parent}=await fixture(t);
  await symlink(join(parent,'outside.txt'),join(root,'direct.txt'));
  await symlink(parent,join(root,'external'));
  await link(join(parent,'outside.txt'),join(root,'hard.txt'));
  await symlink(root,join(parent,'alias'));
  for(const path of ['direct.txt','external/outside.txt','hard.txt','absent.txt']) {
    await assert.rejects(runLocalTool({root,action:'read_text',args:{path}}),code('PATH_REJECTED'));
  }
  await assert.rejects(runLocalTool({root:join(parent,'alias'),action:'list'}),code('BAD_ROOT'));
  await assert.rejects(runLocalTool({root:'/',action:'list'}),code('BAD_ROOT'));
  const actual=await runLocalTool({root,action:'list'});
  assert.deepEqual(actual.entries.map(x=>x.name).sort(),['project.md','team']);
});

test('size, output, UTF-8 and cancellation limits are enforced', {skip:!compatible}, async(t)=>{
  const {root}=await fixture(t);
  await writeFile(join(root,'large.txt'),'x'.repeat(262145));
  await writeFile(join(root,'wide.txt'),'宽'.repeat(12000));
  await writeFile(join(root,'bad.txt'),Buffer.from([0xe0,0x80]));
  await assert.rejects(runLocalTool({root,action:'sha256',args:{path:'large.txt'}}),code('TOO_LARGE'));
  await assert.rejects(runLocalTool({root,action:'read_text',args:{path:'bad.txt'}}),code('NOT_UTF8'));
  const actual=await runLocalTool({root,action:'read_text',args:{path:'wide.txt'}});
  assert.equal(actual.truncated,true);
  assert.ok(Buffer.byteLength(actual.text)<48*1024);
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(runLocalTool({root,action:'list',signal:controller.signal}),code('INTERRUPTED'));
  // Repeated early termination exercises the fork/parent-death setup race.
  for(let i=0;i<8;i++)
    await assert.rejects(runLocalTool({root,action:'list',timeoutMs:1}),code('TIMEOUT'));
  assert.ok(await runLocalTool({root,action:'list'}));
});

test('unsupported hosts have no direct-run fallback', {skip:compatible}, async()=>{
  await assert.rejects(runLocalTool({root:process.cwd(),action:'list'}),e=>e instanceof LocalToolError && e.code==='UNSUPPORTED');
});
