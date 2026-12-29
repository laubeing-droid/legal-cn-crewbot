import test from 'node:test';
import assert from 'node:assert/strict';
import {nextModel, parseModelUsage, CREW_MODEL_DRIVER_VERSION} from '../src/crew/model.mjs';

const bot = {id:'chief',name:'胖蹲',role:'验收',backend:'api',model:'fixture-v2',
  baseUrl:'https://model.invalid/v1',keyEnv:'TEST_KEY',tools:['read_file']};
const env = {TEST_KEY:'fake-credential'};
const goal = {kind:'goal',text:'核对合成件'};
const call = {kind:'call',call:{id:'call_1',name:'read_file',args:{path:'demo.txt'}}};
const result = {kind:'result',callId:'call_1', output:{content:'只是一条合成回执。'}};
const stored = {status:'completed',id:'resp_1',model:'fixture-v2-2026-12-01',
  output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'已核对'}]}],
  usage:{input_tokens:12,output_tokens:5,total_tokens:17,input_tokens_details:{cached_tokens:4},
    output_tokens_details:{reasoning_tokens:3}}};
const run = o => nextModel({bot,env,items:[goal],...o});
const responseCall = {type:'function_call',name:'read_file',call_id:'call_1',arguments:'{"path":"demo.txt"}'};
const chatCall = {id:'call_1',type:'function',function:{name:'read_file',arguments:'{"path":"demo.txt"}'}};
const expectCode = code => e => e.code === code && !e.message.includes(env.TEST_KEY);

test('reads CRLF SSE only from completed response and accounts provider-reported usage', async () => {
  const line = s => 'data: ' + JSON.stringify(s) + '\r\n\r\n';
  const actual = await run({bot:{...bot,stream:true,maxOutputTokens:512},fetchImpl:async(url, req)=>{
    assert.equal(url.href,'https://model.invalid/v1/responses');
    assert.equal(req.redirect,'manual');
    assert.equal(req.headers.Authorization,'Bearer fake-credential');
    assert.equal(req.headers.Accept,'text/event-stream');
    const body=JSON.parse(req.body);
    assert.equal(body.store,false);
    assert.equal(body.max_output_tokens,512);
    assert.deepEqual(body.tools.map(x=>x.name),['read_file']);
    return new Response(': keepalive\r\n\r\n' +
      line({type:'response.output_text.delta',delta:'不得作为最终结果'}) +
      line({type:'response.completed',response:stored}) + 'data: [DONE]\r\n\r\n');
  }});
  assert.equal(actual.text,'已核对');
  assert.equal(actual.responseId,null);
  assert.deepEqual(actual.usage,{input:12,output:5,total:17,cachedInput:4,reasoningOutput:3,
    status:'reported',protocol:'responses',outputLimit:512,source:'provider_reported',providerModel:'fixture-v2-2026-12-01'});
  assert.match(CREW_MODEL_DRIVER_VERSION,/^\d+\.\d+\.\d+$/);
});

test('Responses opt-in remote continuation sends only the latest matched result and repeats instructions', async () => {
  const actual = await run({bot:{...bot,store:true},items:[goal, call, result],previousResponseId:'resp_42',
    fetchImpl:async(url,req)=>{
      const body=JSON.parse(req.body);
      assert.equal(body.previous_response_id,'resp_42');
      assert.equal(body.store,true);
      assert.match(body.instructions,/获准工具/u);
      assert.deepEqual(body.input,[{type:'function_call_output',call_id:'call_1',output:JSON.stringify(result.output)}]);
      return Response.json(stored);
    }});
  assert.equal(actual.responseId,'resp_1');
  await assert.rejects(run({bot:{...bot,store:true},items:[goal,call,result],
    fetchImpl:()=>assert.fail('no replay without response ID')}),expectCode('continuation'));
});

test('stateless Responses replays fully matched function pairs; rejects mismatched or unfinished replay', async () => {
  await run({items:[goal,call,result],previousResponseId:'resp_unsafe',fetchImpl:async(url,req)=>{
    const body=JSON.parse(req.body);
    assert.equal(body.previous_response_id,undefined);
    assert.equal(body.store,false);
    assert.deepEqual(body.input,[{role:'user',content:goal.text},responseCall,
      {type:'function_call_output',call_id:'call_1',output:JSON.stringify(result.output)}]);
    return Response.json(stored);
  }});
  for(const items of [[goal,call],[goal,call,{...result,callId:'other'}],[goal,call,result,call,result]]){
    await assert.rejects(run({items,fetchImpl:()=>assert.fail('no request for invalid pairs')}),expectCode('input'));
  }
});

test('Chat replays assistant tool/message pairs, supported budget field and DeepSeek cache counters', async () => {
  const actual = await run({bot:{...bot,protocol:'chat',chatTokenField:'max_completion_tokens',maxOutputTokens:2048},
    items:[goal,call,result],fetchImpl:async(url,req)=>{
      const body=JSON.parse(req.body);
      assert.equal(url.pathname,'/v1/chat/completions');
      assert.equal(body.max_completion_tokens,2048);
      assert.equal(body.max_tokens,undefined);
      assert.deepEqual(body.messages.at(-2),{role:'assistant',content:null,tool_calls:[chatCall]});
      assert.deepEqual(body.messages.at(-1),{role:'tool',tool_call_id:'call_1',content:JSON.stringify(result.output)});
      assert.deepEqual(body.tools.map(t=>t.function.name),['read_file']);
      return Response.json({choices:[{finish_reason:'stop',message:{content:'done',server_tool_calls:[]}}],
         usage:{prompt_tokens:11,completion_tokens:7,total_tokens:18,prompt_cache_hit_tokens:9}});
    }});
  assert.equal(actual.text,'done');
  assert.equal(actual.usage.cachedInput,9);
  assert.equal(actual.usage.reasoningOutput,null);
  assert.equal(actual.usage.status,'reported');
});

test('DeepSeek Chat tool mode opts out of reasoning; zero tools means no grant and no extra fields', async () => {
  for(const tools of [bot.tools, []]) {
    await run({bot:{...bot,protocol:'chat',baseUrl:'https://api.deepseek.com/v1',tools},
      fetchImpl:async(url,req)=>{
        const body=JSON.parse(req.body);
        if(tools.length) assert.deepEqual(body.thinking,{type:'disabled'});
        else {
          assert.equal(body.thinking,undefined);
          assert.equal(body.tools,undefined);
          assert.equal(body.parallel_tool_calls,undefined);
        }
        assert.equal(body.max_tokens,4096);
        return Response.json({choices:[{finish_reason:'stop',message:{content:'done'}}]});
      }});
  }
});

test('refuses unknown tools, reasoning replay loss and multiple tools before execution even if paid', async () => {
  const checked = (code) => e => expectCode(code)(e) && e.usage.total === 17;
  await assert.rejects(run({bot:{...bot,tools:[]},fetchImpl:async()=>Response.json({...stored,output:[responseCall]})}),
    checked('tool_denied'));
  await assert.rejects(run({fetchImpl:async()=>Response.json({...stored,output:[responseCall,responseCall]})}),
    checked('multiple_tools'));
  await assert.rejects(run({fetchImpl:async()=>Response.json({...stored,output:[
    {type:'reasoning',encrypted_content:env.TEST_KEY},responseCall]})}),checked('continuation'));
  await assert.rejects(run({bot:{...bot,store:true},fetchImpl:async()=>Response.json({...stored,id:null,output:[responseCall]})}),
    checked('continuation'));
  const allowed = await run({bot:{...bot,store:true},fetchImpl:async()=>Response.json({...stored,output:[
    {type:'reasoning',encrypted_content:env.TEST_KEY},responseCall]})});
  assert.deepEqual(allowed.call,call.call);
  assert.equal(allowed.responseId,'resp_1');
  assert.doesNotMatch(JSON.stringify(allowed),/fake-credential/);
  await assert.rejects(run({bot:{...bot,protocol:'chat'},fetchImpl:async()=>Response.json({
    choices:[{finish_reason:'tool_calls',message:{reasoning_content:env.TEST_KEY,tool_calls:[chatCall]}}],
  })}),expectCode('continuation'));
});

test('malformed, missing and inconsistent accounting stays visibly unknown instead of fabricated zeros', () => {
  for(const mode of ['responses','chat']){
    const usage = parseModelUsage({},mode);
    assert.deepEqual([usage.input,usage.output,usage.total,usage.status],[null,null,null,'unavailable']);
  }
  const partial=parseModelUsage({usage:{prompt_tokens:'5',completion_tokens:0,total_tokens:-2}},'chat');
  assert.deepEqual([partial.input,partial.output,partial.total,partial.status],[null,0,null,'partial']);
  const inconsistent=parseModelUsage({usage:{...stored.usage,total_tokens:1024}},'responses');
  assert.equal(inconsistent.status,'inconsistent');
  assert.equal(inconsistent.total,1024);
});

test('incomplete stream keeps known usage, while partial deltas, malformed responses and redirects fail closed', async () => {
  const streaming = {...bot,stream:true};
  await assert.rejects(run({bot:streaming,fetchImpl:async()=>new Response(
    'data: '+JSON.stringify({type:'response.incomplete',response:{...stored,status:'incomplete'}})+'\n\n')}),
    e=>e.code==='incomplete'&&e.usage.total===17);
  await assert.rejects(run({bot:streaming,fetchImpl:async()=>new Response(
    'data: {"type":"response.output_text.delta","delta":"unsupported partial data"}\n\n')}),
    expectCode('incomplete'));
  await assert.rejects(run({bot:streaming,fetchImpl:async()=>new Response(
    'data: invalid '+env.TEST_KEY+'\n\n')}),expectCode('reply_format'));
  let requests=0;
  await assert.rejects(run({fetchImpl:async()=>{requests++;return new Response(env.TEST_KEY,{status:307})}}),expectCode('redirect'));
  assert.equal(requests,1);
});

test('bounds response; abort and timeout are redacted and never retried', async () => {
  await assert.rejects(run({fetchImpl:async()=>new Response('x'.repeat(520*1024))}),expectCode('reply_size'));
  let requests=0;
  const fetchImpl=async(url,req)=>{requests++;return new Promise((resolve,reject)=>{
    req.signal.addEventListener('abort',()=>reject(Error(env.TEST_KEY)),{once:true});
  });};
  const cancel=new AbortController();
  const request=run({fetchImpl,signal:cancel.signal});
  cancel.abort();
  await assert.rejects(request,expectCode('cancelled'));
  const keepAlive=setInterval(()=>{},50);
  try { await assert.rejects(run({fetchImpl,timeoutMs:5}),expectCode('timeout')); }
  finally { clearInterval(keepAlive); }
  assert.equal(requests,2);
});

test('DeepSeek stateless Responses tool mode disables thinking and rejects reported overruns', async () => {
  await assert.rejects(run({bot:{...bot,baseUrl:'https://api.deepseek.com/v1',maxOutputTokens:64},
    fetchImpl:async(url,req)=>{
      const body=JSON.parse(req.body);
      assert.equal(body.store,false);
      assert.deepEqual(body.reasoning,{effort:'none'});
      return Response.json({...stored,usage:{input_tokens:12,output_tokens:65,total_tokens:77}});
    }}),e=>e.code==='output_budget'&&e.usage.output===65&&e.usage.outputLimit===64);
});

test('桌面读取和保存剔除无用字符串，不改写输入或替任意额外字段放行', async ()=>{
  const {describeCall}=await import('../src/crew/workspace.mjs');
  const request=async args=>{
    const output=[{...responseCall,name:'computer_use',arguments:JSON.stringify(args)}];
    const result=await run({bot:{...bot,tools:['computer_use']},fetchImpl:async()=>Response.json({...stored,output})});
    return result.call;
  };
  for(const action of ['read','save']){
    const call=await request({action,value:'unused'});
    assert.deepEqual(call.args,{action});
    assert.equal(describeCall(call).decision,'require_approval');
    const extra=await request({action,value:'unused',extra:'not allowed'});
    assert.throws(()=>describeCall(extra),/不匹配/);
    const wrong=await request({action,value:{text:'not a string'}});
    assert.throws(()=>describeCall(wrong),/不匹配/);
  }
  for(const action of ['type','program']){
    const raw={action,value:'original'};
    const call=await request(raw);
    assert.deepEqual(call.args,raw);
    assert.equal(describeCall(call).decision,'require_approval');
  }
});
