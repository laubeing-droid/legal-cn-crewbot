// 本地验收驱动器。模型只决定动作序列，实际工具走服务端审批、执行和 SQLite 账。
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {startServer} from '../src/server.mjs';
import {cuaCall,closeMcpSessions} from '../src/crew/mcp.mjs';

export async function run(steps, expected, check, restartAt){
  const dataDir=await mkdtemp(join(tmpdir(),'crewbot-app-'));
  const token=randomUUID();
  const tools=[...new Set(steps.map(([name])=>name))];
  let app,validationError;
  try{
    const launch=()=>startServer({dataDir,token,synthetic:true,
      bots:[{id:'tester',name:'复核',backend:'synthetic',tools,auto_run:true}],
      crewModel:async({items})=>{
        const receipts=items.filter(i=>i.kind==='result').map(i=>i.output);
        if(receipts.length===steps.length){
          try{return {text:check(receipts)};}catch(error){validationError=error;throw error;}
        }
        const [name,args]=steps[receipts.length];
        return {call:{id:'op'+receipts.length,name,args}};
      }});
    app=await launch();
    const {id}=app.crew.submit({botId:'tester',goal:'执行并核实合成日报',requestId:randomUUID()});
    const end=Date.now()+60000;
    let approvals=0,restarted=false;
    while(Date.now()<end){
      const row=app.crew.get(id);
      if(row.state==='awaiting_approval'){
        const {approvalId,argHash,call}=row.approval;
        // 只批准当前本地测试脚本明列、逐字匹配的动作。
        const finished=app.crew.events(id).filter(e=>e.event==='tool.result').length;
        assert.deepEqual([call.name,call.args],steps[finished]);
        if(!restarted&&finished===restartAt){
          await app.close();
          app=await launch();
          const restored=app.crew.get(id);
          assert.equal(restored.state,'awaiting_approval');
          assert.deepEqual(restored.approval,row.approval);
          restarted=true;
        }
        app.crew.approve(id,{approvalId,argHash,allow:true});
        approvals++;
      }else if(validationError)throw validationError;
      else if(row.state==='completed')break;
      else assert.ok(['running','queued'].includes(row.state),row.error);
      await wait(40);
    }
    const {crew}=app;
    assert.equal(crew.get(id).state,'completed');
    assert.equal(approvals,expected);
    assert.equal(restarted,restartAt!==undefined);
    for(const event of ['tool.call','tool.result'])
      assert.deepEqual(crew.events(id).filter(e=>e.event===event).map(e=>e.payload.callId),steps.map((_,i)=>'op'+i));
    console.log(JSON.stringify({id,approvals,restarted,steps:steps.length,result:crew.get(id).result}));
  }finally{await app?.close();await rm(dataDir,{recursive:true,force:true});}
}

if(process.argv.includes('--browser')){
  assert.ok(process.env.CREWBOT_BROWSER||process.platform==='win32');
  const site=createServer((req,res)=>{
    res.writeHead(200,{'Content-Type':'text/html;charset=UTF-8'});
    res.end('<title>日报</title><label>数量<input id="qty" type="number"></label><button onclick="document.querySelector(\'p\').textContent=Number(qty.value)*7+\' items\'">合计</button><p>尚未计算</p>');
  });
  await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
  try{
    const url='http://127.0.0.1:'+site.address().port;
    await run([['browser_open',{url}],['browser_fill',{selector:'#qty',value:'6'}],
      ['browser_click',{selector:'button'}],['browser_read',{}]],2,rows=>{
      assert.equal(rows[0].title,'日报');
      assert.match(rows[3].text,/42 items/);
      return 'Chromium 实测：'+rows[3].text;
    });
  }finally{site.close();}
}
if(process.argv.includes('--dsh')){
  try{
    const ref=await cuaCall('tester','cua_get_api_reference',{});
    assert.equal(ref.provider.version,'0.4.0-rc.2');
    console.log(ref.provider,ref.tools);
    if(ref.tools.includes('cua_run_code')){
      const result=await cuaCall('tester','cua_run_code',{code:'console.log(await cua.getCapabilities())',description:'检查可用权限'});
      assert.ok(!result.error,result.error);
      console.log(result.text.slice(0,500));
    }else console.log('SKIP',ref.text);
    const reset=await cuaCall('tester','cua_reset',{});
    assert.ok(reset.tools.includes('cua_reset'));
  }finally{await closeMcpSessions();}
}
if(process.argv.includes('--mousepad')){
  assert.ok(process.env.CREWBOT_X11_WINDOW);
  assert.ok(process.env.CREWBOT_TEST_DOCUMENT);
  const before=await readFile(process.env.CREWBOT_TEST_DOCUMENT,'utf8');
  assert.equal(before.length,0,'仅支持专用空白文档');
  const value=' Review 73';
  const actions=[{action:'read'},{action:'type',value:'!'}, {action:'type',value},{action:'save'},{action:'read'}];
  await run(actions.map(args=>['computer_use',args]),5,rows=>{
    assert.match(rows[0].window,/mousepad/i);
    assert.match(rows[1].error,/仅支持/);
    assert.match(rows.at(-1).text,/Review 73/i);
    return 'Mousepad 输入限制已反馈，更正后重启服务，继续保存并读屏确认 Review 73';
  },3);
  assert.equal(await readFile(process.env.CREWBOT_TEST_DOCUMENT,'utf8'),before+value);
  console.log('PASS 文件实读与预期一致');
}
if(import.meta.main)assert.ok(process.argv.some(v=>['--browser','--mousepad','--dsh'].includes(v)),'请选择 --browser / --mousepad / --dsh');
