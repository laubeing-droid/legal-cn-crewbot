import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runDsh } from '../src/dsh.mjs';

const bot = {id:'analyst',name:'分析员',role:'核对材料',keyEnv:'DSH_TEST_KEY'};

async function fixture(t, body) {
  const root = await mkdtemp(path.join(tmpdir(), 'pangdun-dsh-'));
  t.after(() => rm(root, {recursive:true,force:true}));
  const install = path.join(root, 'install');
  const pkg = path.join(install,'node_modules','@deepseek-ai','dsh');
  await mkdir(path.join(pkg,'lib'), {recursive:true});
  await writeFile(path.join(pkg,'package.json'), JSON.stringify({
    name:'@deepseek-ai/dsh',version:'0.0.0-synthetic',type:'module',bin:{dsh:'lib/bin.js'},
  }));
  await writeFile(path.join(pkg,'lib','bin.js'), body);
  return {root,pkg,env:{
    PANGDUN_DSH_ENABLE:'1',PANGDUN_DSH_SANDBOX:root,PANGDUN_DSH_PACKAGE:pkg,
    PANGDUN_DSH_VERSION:'0.0.0-synthetic',DSH_TEST_KEY:'synthetic_key',
    PANGDUN_AUTH_TOKEN:'synthetic_secret_should_not_inherit', NODE_OPTIONS:'--throw-deprecation',
  }};
}

test('DSH stays opt-in and validates package identity before execution', async (t) => {
  const {env} = await fixture(t, 'throw new Error("should not start");');
  const args = {bot,text:'hello',env};
  await assert.rejects(runDsh({...args,env:{}}), /未启用/u);
  await assert.rejects(runDsh({...args,env:{...env,PANGDUN_DSH_VERSION:'0.0.1'}}), /不匹配/u);
  await assert.rejects(runDsh({...args,env:{...env,DSH_TEST_KEY:''}}), /缺少/u);
  await assert.rejects(runDsh({...args,bot:{...bot,id:'../secret'}}), / ID 无效/u);
});

test('DSH invokes fixed argv, keeps payload in stdin, and strips unrelated env', async (t) => {
  const {env,root} = await fixture(t, `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    import assert from 'node:assert/strict';
    import path from 'node:path';
    assert.deepEqual(process.argv.slice(2), ['--profile','headless','--permission-mode','read-only','--approval-policy','never','-']);
    assert.equal(process.env.DEEPSEEK_API_KEY, 'synthetic_key');
    assert.equal(process.env.PANGDUN_AUTH_TOKEN, undefined);
    assert.equal(process.env.NODE_OPTIONS, undefined);
    assert.equal(process.permission.has('child'), false);
    assert.throws(() => spawnSync(process.execPath, ['-e', '0']), {code:'ERR_ACCESS_DENIED'});
    assert.equal(process.permission.has('fs.read', path.join(process.env.HOME,'../../../../not-in-sandbox')), false);
    assert.throws(() => readFileSync(path.join(process.env.HOME,'../../../../not-in-sandbox')), {code:'ERR_ACCESS_DENIED'});
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = Buffer.concat(chunks).toString();
    assert.match(input, /旧消息/);
    assert.ok(input.endsWith('---task; $fake'));
    assert.equal(input.split('---task; $fake').length, 2);
    writeFileSync(path.join(process.cwd(),'synthetic.txt'),'ok');
    console.log('SYNTHETIC_OK');
  `);
  const text = '---task; $fake';
  const messages = [{role:'assistant',botId:'chief',text:'旧消息'},{role:'user',text}];
  assert.equal(await runDsh({bot,text,messages,env}), 'SYNTHETIC_OK');
  assert.equal(await readFile(path.join(root,'state','analyst','work','synthetic.txt'),'utf8'),'ok');
});

test('DSH abort waits for process to close; no attempt replay', async (t) => {
  const {env,root} = await fixture(t, `
    import { writeFileSync } from 'node:fs';
    process.on('SIGTERM', () => {
      setTimeout(() => { writeFileSync('signal-closed.txt','closed'); process.exit(0); }, 80);
    });
    writeFileSync('started.txt','started');
    setInterval(() => {}, 1000);
  `);
  const controller = new AbortController();
  const pending = runDsh({bot,text:'long',env,signal:controller.signal,timeoutMs:3500});
  void pending.catch(() => {});
  const folder = path.join(root,'state','analyst','work');
  let ready=false;
  for (let i=0; i<100 && !ready; i++) {
    try { ready = Boolean(await readFile(path.join(folder,'started.txt'))); }
    catch { await new Promise((resolve) => setTimeout(resolve,15)); }
  }
  assert.ok(ready);
  controller.abort();
  await assert.rejects(pending, {name:'AbortError'});
  if (process.platform !== 'win32') assert.equal(await readFile(path.join(folder,'signal-closed.txt'),'utf8'),'closed');
});

test('DSH reports timeout or redacted failure; output is bounded', async (t) => {
  const long = await fixture(t, 'setInterval(() => {}, 2000);');
  await assert.rejects(runDsh({bot,text:'hang',env:long.env,timeoutMs:100}), /超时/u);
  const bad = await fixture(t, 'console.error(process.env.DEEPSEEK_API_KEY); process.exit(1);');
  await assert.rejects(runDsh({bot,text:'bad',env:bad.env}), (error) => {
    assert.match(error.message,/未确认成功/u);
    assert.doesNotMatch(error.message,/synthetic_key/u);
    return true;
  });
  const oversize = await fixture(t, 'process.stdout.write("x".repeat(150000));');
  await assert.rejects(runDsh({bot,text:'oversize',env:oversize.env}), /超过长度上限/u);
});

test('DSH refuses linked bot state directory before launching', {skip:process.platform==='win32'}, async (t) => {
  const {env,root} = await fixture(t, 'throw new Error("should not start");');
  await mkdir(path.join(root,'state'));
  await symlink(root,path.join(root,'state','analyst'),'dir');
  await assert.rejects(runDsh({bot,text:'hello',env}), /符号链接/u);
});
