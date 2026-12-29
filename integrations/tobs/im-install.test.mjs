// Optional official package check. Every file, plugin and DSH profile lives under a fresh HOME.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync,spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

const tar=process.env.CREWBOT_IM_TARBALL;
test('DSH RC2 Web installs the published IM Provider, injects dshIm and removes the package',
  {skip:!tar&&'Set CREWBOT_IM_TARBALL to the official .31 tgz'},async t=>{
  const bundle=resolve(tar);
  assert.equal(createHash('sha256').update(await readFile(bundle)).digest('hex'),
    '761d43a2b564d438719afa313abeb66c92a3b47c8f2b332785e22a46653f2524');
  const home=await mkdtemp(join(tmpdir(),'crewbot-im-web-'));
  const env={HOME:home,USERPROFILE:home,DSH_HOME:home,CI:'1',npm_config_ignore_scripts:'true'};
  for(const key of ['PATH','TMPDIR','TEMP','SystemRoot','LANG','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','NODE_EXTRA_CA_CERTS','COREPACK_HOME'])
    if(process.env[key])env[key]=process.env[key];
  const cli=process.env.DSH_CLI||'dsh';
  const dsh=(...args)=>execFileSync(cli,args,{cwd:home,env,timeout:90000,encoding:'utf8',stdio:'pipe'});
  let child;
  try{
    assert.equal(dsh('--version').trim(),'0.4.0-rc.2');
    dsh('web','--dump-config');
    dsh('plugin','--profile','web','add',bundle);
    assert.match(dsh('web','--dump-config'),/xmanrui-dsh-im/);
    const marker=join(home,'attached.json');
    await writeFile(join(home,'observe.mjs'),[
      "import {writeFileSync} from 'node:fs';",
      "import {channels} from "+JSON.stringify(new URL('./channels.mjs',import.meta.url).href)+";",
      "export const name='crewbot-observe-im',inject=['dshIm'];",
      "export function apply(ctx){",
      "const service=ctx.get('dshIm');",
      "const ready=['describeBot','consumeInbound','replyChecked','listBots','sendChecked'].every(k=>typeof service[k]==='function');",
      "const binding={platform:'slack',accountRef:'unconfigured_test_bot',fingerprint:'b'.repeat(64),",
      "  botId:'chief',senders:['test'],conversations:['test']};",
      "const im=channels({bindings:[binding],receive(){throw Error('No real account allowed');}});",
      "let probes=0;",
      "const stop=im.attach({...service,describeBot(id){probes++;return service.describeBot(id);}});",
      "const timer=setInterval(()=>{",
      " if(probes<2||im.state()[0].state!=='failed')return;",
      " clearInterval(timer);stop();",
      " writeFileSync("+JSON.stringify(marker)+",JSON.stringify({version:service.contractVersion,ready,probes}));",
      "},100);",
      "ctx.effect(()=>()=>{clearInterval(timer);stop();});",
      "}"
    ].join('\n'));
    await writeFile(join(home,'observe.yml'),'- insert:\n    - id: crewbot-observe-im\n      name: ./observe.mjs\n');
    child=spawn(cli,['--profile','web','--patch',join(home,'observe.yml'),'--host','127.0.0.1','--port','0','--no-open'],
      {cwd:home,env,stdio:['ignore','pipe','pipe']});
    let listening=false;
    for(const stream of [child.stdout,child.stderr]){
      stream.on('data',chunk=>{if(/http:\/\/127\.0\.0\.1:\d+/.test(chunk.toString()))listening=true;});
    }
    let observed;
    for(let tries=0;tries<300&&child.exitCode===null;tries++){
      try{observed=JSON.parse(await readFile(marker,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
      if(observed&&listening)break;
      await wait(100);
    }
    assert.equal(listening,true,'DSH Web never reported a loopback address');
    assert.equal(observed?.version,1);
    assert.equal(observed.ready,true);
    assert.ok(observed.probes>=2);
    t.diagnostic('Verified dshIm injection and automatic retry against a missing account on the RC2 host.');
  }finally{
    if(child&&child.exitCode===null&&!child.signalCode){
      const exit=once(child,'exit');
      child.kill('SIGTERM');
      const timeout=setTimeout(()=>child.kill('SIGKILL'),6000);
      await exit;clearTimeout(timeout);
    }
    try{
      if(child){
        dsh('plugin','--profile','web','remove','@botharness/im-provider');
        assert.doesNotMatch(dsh('web','--dump-config'),/xmanrui-dsh-im/);
      }
    }finally{await rm(home,{recursive:true,force:true,maxRetries:5});}
  }
});
