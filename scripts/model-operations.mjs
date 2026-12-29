// Real loopback model + normal CrewBot tickets. The verifier owns the test
// data and approval scope. It never supplies an action or alters a model reply.
import assert from 'node:assert/strict';
import {randomBytes,randomInt,randomUUID,createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {mkdtemp,mkdir,readFile,writeFile,copyFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {startServer} from '../src/server.mjs';
import {nextModel} from '../src/crew/model.mjs';

const model=process.env.CREWBOT_TOOLS_MODEL||'Qwen3-0.6B';
const ports={'Qwen3-0.6B':19892,'Qwen3-1.7B':19895,'Qwen3-4B-Instruct-2507':19896};
assert.ok(Object.hasOwn(ports,model),'请指定支持的本机模型');
const baseUrl='http://127.0.0.1:'+ports[model]+'/v1';
const out='dist/agent-tools';
const hash=value=>createHash('sha256').update(value).digest('hex');
const mode=process.argv[2];
assert.ok(['--browser','--desktop','--entry'].includes(mode),'请选择 --browser、--desktop 或 --entry');
const service=await (await fetch(baseUrl+'/models',{redirect:'error',signal:AbortSignal.timeout(3000)})).json();
assert.ok(service.data.some(row=>row.id===model),'请启动本机 Qwen 模型');
for(const key of ['CREWBOT_TOBS_HOME','CREWBOT_MEMORY_KEY','DSH_CUA_CONSENT','CREWBOT_DSH_CLI'])delete process.env[key];
await mkdir(out,{recursive:true});

async function shipments(){
  const labels=['East','West'];
  const target=process.argv[3]??labels[randomInt(2)];
  assert.ok(labels.includes(target),'请选择 East 或 West');
  const inventory=Object.fromEntries(labels.map(name=>[name,randomInt(100000,1000000)]));
  while(inventory.East===inventory.West)inventory.West=randomInt(100000,1000000);
  const buttons=()=>labels.map(name=>({name,id:name.toLowerCase()+'-'+randomInt(100,1000),code:inventory[name]}));
  const viewed=[];
  let controls=buttons(),updated=false,acknowledged=false;
  const selector=()=>'#'+controls.find(c=>c.name===target).id;
  const site=createServer((req,res)=>{
    res.setHeader('cache-control','no-store');
    if(req.url==='/'){
      res.setHeader('content-type','text/html;charset=utf-8');
      return res.end(`<!doctype html><meta charset="UTF-8"><title>货运查询</title>
        <body><script>
          let revision=0;
          function render(rows){
            document.body.replaceChildren();
            for(const row of rows){
              const button=document.createElement('button');
              button.textContent=row.name;
              button.id=row.id;
              button.onclick=()=>{
                clearInterval(watch);
                document.body.textContent=row.name+' 运单号 '+row.code;
                fetch('/view/'+row.id,{method:'POST'});
              };
              document.body.append(button);
            }
          }
          render(${JSON.stringify(controls)});
          const watch=setInterval(async()=>{
            const current=await (await fetch('/inventory')).json();
            if(current.revision!==revision){
              revision=current.revision;
              render(current.rows);
              await fetch('/refreshed',{method:'POST'});
            }
          },100);
        </script></body>`);
    }
    if(req.url==='/inventory')return res.end(JSON.stringify({revision:+updated,rows:controls}));
    if(req.method==='POST'&&req.url==='/refreshed'){acknowledged=true;return res.end();}
    if(req.method==='POST'&&req.url.startsWith('/view/')){viewed.push('#'+req.url.slice(6));return res.end();}
    res.writeHead(404).end();
  });
  await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+site.address().port+'/';
  return {
    url,tools:['browser_open','browser_click','create_file'],requireArtifact:true,
    role:'浏览器操作员，逐步调用工具。每次只执行下一步，等到回执才继续。必须使用网页当前真实显示的 selector 操作。控件失效时，按目标名称重新选择对应 selector。只依据最后一条工具回执。',
    goal:'打开 '+url+'，查询 '+target+' 的运单号并保存到 receipt.txt。',
    async review({name,args}){
      if(name==='browser_click'){
        assert.equal(args.selector,selector(),'拒绝点击目标以外的控件');
        assert.equal(viewed.length,0,'拒绝重复点击');
        // A server-side inventory refresh during review. Only the real
        // page receives the replacement controls, never the planner.
        if(!updated){
          const prior=selector();
          do{controls=buttons();}while(selector()===prior);
          updated=true;
          for(let i=0;i<50&&!acknowledged;i++)await delay(100);
          assert.ok(acknowledged,'页面未确认刷新');
        }
      }else{
        assert.equal(name,'create_file');
        assert.deepEqual(viewed,[selector()]);
        assert.equal(args.path,'receipt.txt');
        assert.ok(args.content.includes(String(inventory[target])),'拒绝不符的运单号');
        assert.ok(!args.content.includes(String(inventory[labels.find(l=>l!==target)])),'拒绝其他仓库内容');
      }
    },
    async verify({ticket,api}){
      assert.deepEqual(viewed,[selector()]);
      assert.ok(acknowledged&&ticket.verification.failedTools>0,'未验证控件失效后的恢复');
      const [file]=ticket.verification.verifiedArtifacts;
      assert.equal(file.path,'receipt.txt');
      const actual=await api('work/'+ticket.id+'/artifacts/'+file.path,undefined,true);
      assert.equal(file.sha256,hash(actual));
      assert.ok(actual.includes(String(inventory[target])));
      return {target,viewed,downloaded:actual,sha256:hash(actual)};
    },
    close(){site.closeAllConnections();site.close();},
  };
}

async function documentReview(){
  const path=process.env.CREWBOT_TEST_DOCUMENT;
  assert.ok(path&&process.env.CREWBOT_X11_WINDOW,'请使用 bash scripts/desktop-isolated.sh --model');
  const before=await readFile(path,'utf8');
  assert.match(before,/^\nInvoice \d{5}\n$/);
  const code=before.match(/\d+/)[0];
  let typed=false;
  const extraFile=mode==='--desktop';
  return {
    tools:extraFile?['computer_use','create_file']:['computer_use'],requireArtifact:extraFile,
    role:extraFile?'You are a Linux desktop operator. Available computer_use actions here are read, type and save. Do not use reference, program or reset. Only type takes a value. Do not guess data.':'You are a desktop operator. Use computer_use to read and type into a Linux text editor. Use only one action in each turn. For read or save omit value. For type, copy only the digits from the actual screen.',
    goal:extraFile
      ?'Read the text editor. Copy the invoice number (digits only) to the current cursor and save the document. Then deliver a separate file invoice.txt containing only that number.'
      :'Read the text editor first. Enter a copy of the invoice number shown in the text. Save the changes.',
    async review({name,args},record){
      if(name==='create_file'){
        assert.equal(args.path,'invoice.txt');
        assert.equal(args.content,code);
        assert.equal(await readFile(path,'utf8'),code+before);
        return;
      }
      assert.equal(name,'computer_use');
      assert.ok(['read','type','save'].includes(args.action));
      if(args.action==='save'){
        assert.ok(typed,'拒绝在录入前保存');
        assert.ok(!record.observations.some(row=>row.output.action==='save'),'拒绝重复保存');
      }
      if(args.action==='type'){
        assert.ok(!typed&&record.observations.some(row=>row.output.text?.includes(code)),'拒绝重复或无依据的输入');
        assert.equal(args.value,code,'拒绝错误编号');
        typed=true;
      }
    },
    async verify({ticket,api}){
      const after=await readFile(path,'utf8');
      assert.equal(after,code+before);
      await copyFile(path,join(out,'saved.txt'));
      if(!extraFile)return {original:before,saved:after,sha256:hash(after)};
      const downloaded=await api('work/'+ticket.id+'/artifacts/invoice.txt',undefined,true);
      assert.equal(downloaded,code);
      assert.equal(ticket.verification.state,'artifact_verified');
      return {original:before,saved:after,sha256:hash(after),downloaded};
    },
  };
}

const dir=await mkdtemp(join(tmpdir(),'crew-model-'));
const token=randomBytes(32).toString('base64url');
const task=mode==='--browser'?await shipments():await documentReview();
const bot={id:'reviewer',name:'Alex',backend:'api',baseUrl,protocol:'chat',model,maxOutputTokens:256,tools:task.tools,role:task.role};
const record={bot,goal:task.goal,approvals:[],decisions:[],observations:[]};
const started=performance.now();
let app;
try{
  const launch=()=>startServer({dataDir:dir,token,bots:[bot],allowedOrigins:[],pushSealed:async()=>false,
    crewModel:async input=>{
      const last=input.items.at(-1);
      if(last.kind==='result')record.observations.push(last);
      let decision;
      try{decision=await nextModel(input);}
      catch(error){record.modelError=error.code;throw error;}
      record.decisions.push({call:decision.call,text:decision.text,tokens:decision.usage.total});
      console.log(decision.call||decision.text);
      // Restrict navigation to this test's private HTTP origin.
      if(decision.call?.name==='browser_open')assert.equal(decision.call.args.url,task.url);
      return decision;
    }});
  app=await launch();
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const api=async(path,body,raw=false)=>{
    const res=await fetch(app.url+'/api/'+path,{headers,method:body?'POST':'GET',body:body&&JSON.stringify(body)});
    assert.ok(res.ok,path+' '+res.status);
    return raw?res.text():res.json();
  };
  const request={requestId:randomUUID(),botId:bot.id,goal:task.goal,requireArtifact:!!task.requireArtifact};
  const {id}=await api('work',request);
  record.ticketId=id;
  const path='work/'+id;
  for(;;){
    assert.ok(performance.now()-started<240000,'工单超时');
    const ticket=await api(path);
    if(ticket.state==='awaiting_approval'){
      const {call,approvalId,argHash}=ticket.approval;
      try{await task.review(call,record);}
      catch(error){
        record.rejected={name:call.name,callId:call.id};
        await api(path+'/approval',{approvalId,argHash,allow:false});
        record.state=(await api(path)).state;
        throw error;
      }
      if(mode==='--desktop'&&call.args.action==='save'&&!record.restarted){
        await app.close();
        app=await launch();
        const restored=await api(path);
        assert.equal(restored.state,'awaiting_approval');
        assert.deepEqual(restored.approval,ticket.approval);
        record.restarted=true;
      }
      await api(path+'/approval',{approvalId,argHash,allow:true});
      record.approvals.push({callId:call.id,name:call.name,argHash});
    }else if(!['running','queued'].includes(ticket.state)){
      record.state=ticket.state;
      record.verification=ticket.verification;
      assert.equal(ticket.state,'completed',ticket.error);
      record.result=await task.verify({ticket,api});
      if(mode==='--desktop')assert.equal(record.restarted,true);
      break;
    }
    await delay(100);
  }
  assert.equal((await api('work',request)).id,id);
  const rows=await api(path+'/events',undefined,true);
  const events=rows.trim().split('\n').map(line=>JSON.parse(line));
  for(const name of ['tool.call','tool.result']){
    const calls=events.filter(e=>e.event===name).map(e=>e.payload.callId);
    assert.deepEqual(calls,record.decisions.filter(d=>d.call).map(d=>d.call.id));
  }
  if(record.result.downloaded!==undefined)
    await writeFile(join(out,mode==='--browser'?'receipt.txt':'invoice.txt'),record.result.downloaded);
  record.metrics=(await api('metrics')).bots[0];
  record.elapsedMs=Math.round(performance.now()-started);
  record.passed=true;
  console.log('PASS',record.ticketId,record.result,record.elapsedMs);
}finally{
  await app?.close();
  task.close?.();
  await writeFile(join(out,'model-'+mode.slice(2)+'.json'),JSON.stringify(record,null,2)+'\n');
  await rm(dir,{recursive:true,force:true});
}
