// Stdio contract fixture only. Real DSH and application checks live in scripts/desktop-*.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mcpCall,closeMcpSessions} from '../src/crew/mcp.mjs';
import {computerUse} from '../src/crew/computer.mjs';

async function fixture(t){
  const dir=await mkdtemp(join(tmpdir(),'desktop-test-'));
  const file=join(dir,'stdio.mjs');
  t.after(async()=>{
    await closeMcpSessions();
    await rm(dir,{recursive:true,force:true,maxRetries:5});
  });
  await writeFile(file,`
    import {createInterface} from 'node:readline';
    import {appendFileSync} from 'node:fs';
    const log=new URL('./log.txt',import.meta.url);
    const tools=['cua_get_api_reference','cua_run_code','cua_reset'].map(name=>({name}));
    for await(const line of createInterface({input:process.stdin})){
      const {method,id,params}=JSON.parse(line);
      if(!id)continue;
      const reply=result=>console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
      if(method==='initialize'){
        await new Promise(resolve=>setTimeout(resolve,50));
        reply({serverInfo:{name:'dsh_cua', version:'0.4.0-rc.2'}});
      }else if(method==='tools/list')reply({tools});
      else if(method==='tools/call'){
        appendFileSync(log,params.name+'\\n');
        if(params.name==='hang')continue;
        if(params.name==='drop')process.exit(1);
        if(params.name==='missing')reply({});
        else if(params.name==='structured')reply({content:[],structuredContent:{count:42}});
        else reply({content:[{type:'text',text:String(process.pid)}],
          isError:params.name==='denied'||params.arguments.code==='partial'});
      }
    }
  `);
  return {file,log:()=>readFile(join(dir,'log.txt'),'utf8')};
}

test('stdio 超时或断线后不重放，后续连接重新初始化，保留结构化回执和失败标记',async t=>{
  const {file,log}=await fixture(t);
  const bot={id:'test',mcp:[{name:'app',command:process.execPath,args:[file]}]};
  const call=(tool,timeoutMs)=>mcpCall({bot,call:{args:{server:'app',tool}},timeoutMs});
  const [first,second]=await Promise.all([call('first'),call('second')]);
  assert.equal(first.text,second.text);
  await assert.rejects(call('hang',250),/超时/);
  const third=await call('third');
  assert.notEqual(first.text,third.text);
  await assert.rejects(call('drop'),/退出/);
  assert.equal((await call('structured')).text,'{"count":42}');
  assert.ok((await call('denied')).error);
  await assert.rejects(call('missing'),/回执/);
  assert.equal(await log(),'first\nsecond\nhang\nthird\ndrop\nstructured\ndenied\nmissing\n');
});

test('电脑程序按岗位与工单隔离，缺授权或重连未读接口不发送，部分执行报错须人工核实',async t=>{
  const {file,log}=await fixture(t);
  const vars=['CREWBOT_DSH_CLI','DSH_CUA_CONSENT'].map(name=>[name,process.env[name]]);
  t.after(()=>{for(const [name,value] of vars)if(value==null)delete process.env[name];else process.env[name]=value;});
  delete process.env.DSH_CUA_CONSENT;
  process.env.CREWBOT_DSH_CLI=file;
  const call=(taskId,action,value='test')=>computerUse({botId:'tester',taskId,call:{args:{action,value}}});
  assert.match((await call('one','program')).error,/未启用/);
  process.env.DSH_CUA_CONSENT='allow';
  const ref=await call('one','reference');
  assert.equal((await call('one','program')).text,ref.text);
  assert.match((await call('two','program')).error,/先读取/);
  const next=await call('two','reference');
  assert.notEqual(next.text,ref.text);
  await assert.rejects(call('two','program','partial'),/人工核实/);
  assert.match((await call('two','program')).error,/先读取/);
  assert.equal(await log(),'cua_get_api_reference\ncua_run_code\ncua_get_api_reference\ncua_run_code\n');
});
