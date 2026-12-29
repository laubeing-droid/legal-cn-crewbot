import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runApi } from '../src/provider.mjs';

const bot = {
  id: 'chief', name: '胖蹲', role: '核对任务',
  backend: 'api', model: 'synthetic-large', baseUrl: 'https://example.invalid/v1', keyEnv: 'FAKE_MODEL_KEY',
};
const env = { FAKE_MODEL_KEY: 'synthetic-test-key' };
const reply = (text = '合成回复') => new Response(JSON.stringify({ choices: [{ message: { content: text } }] }));
const evaluate = args => runApi({ bot, text: '核对回执', messages: [], env, ...args });
const hasCode = code => error => error.code === code && !error.message.includes(env.FAKE_MODEL_KEY);

test('loopback mock models real HTTP request with key from env and exact path; no repeated final user turn', async (t) => {
  let seen;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen = { path: req.url, method: req.method, headers: req.headers, body: JSON.parse(body) };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '核对完成' } }] }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/custom/v1/chat/completions/';
  const messages = [
    { role: 'system', text: '不得成为模型系统提示' },
    { role: 'assistant', botId: 'reviewer', text: '另一个岗位的结论' },
    { role: 'assistant', botId: 'chief', text: '我已记录' },
    { role: 'user', text: '核对回执' },
  ];
  assert.equal(await evaluate({ bot: { ...bot, baseUrl }, messages }), '核对完成');
  assert.equal(seen.method, 'POST');
  assert.equal(seen.path, '/custom/v1/chat/completions');
  assert.equal(seen.headers.authorization, 'Bearer synthetic-test-key');
  assert.equal(seen.body.model, 'synthetic-large');
  assert.equal(seen.body.stream, false);
  assert.deepEqual(seen.body.messages.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(seen.body.messages.filter(m => m.content === '核对回执').length, 1);
  assert.match(seen.body.messages[1].content, /另一个岗位的结论/);
  assert.equal(seen.body.messages.some(m => m.content.includes('不得成为模型系统提示')), false);
});

test('HTTPS uses only explicit configured endpoint with redirects disabled', async () => {
  let requestCount = 0;
  const fetchImpl = async (url, options) => {
    requestCount++;
    assert.equal(url.href, 'https://example.invalid/v1/chat/completions');
    assert.equal(options.redirect, 'manual');
    return new Response('sensitive provider details synthetic-test-key', { status: 307,
      headers: { Location: 'https://other.example.invalid/' } });
  };
  await assert.rejects(evaluate({ fetchImpl }), hasCode('redirect'));
  assert.equal(requestCount, 1);
});

test('missing key, malformed endpoint, and non-loopback HTTP fail before network', async () => {
  const fetchImpl = async () => assert.fail('should not make network request');
  for (const baseUrl of ['http://example.invalid/v1', 'https://u:p@example.invalid/v1', 'https://example.invalid/v1?k=x',
    'https://example.invalid/v1#x', 'ftp://127.0.0.1', 'not-a-url']) {
    await assert.rejects(evaluate({ bot: { ...bot, baseUrl }, fetchImpl }), hasCode('configuration'));
  }
  await assert.rejects(evaluate({ env: {}, fetchImpl }), hasCode('configuration'));
  await assert.rejects(evaluate({ text: 'a'.repeat(8001), fetchImpl }), hasCode('input'));
});

test('keyless explicit local provider works without sending Authorization', async () => {
  const fetchImpl = async (url, options) => {
    assert.equal(url.href, 'http://[::1]:9090/v1/chat/completions');
    assert.equal(options.headers.Authorization, undefined);
    return reply();
  };
  assert.equal(await evaluate({ bot: { ...bot, baseUrl: 'http://[::1]:9090/v1/', keyEnv: '' }, fetchImpl }), '合成回复');
});

test('no reply body leak, automatic retries or tool calls', async () => {
  for (const [status, code] of [[401, 'authorization'], [404, 'endpoint'], [429, 'rate_limit'], [500, 'upstream']]) {
    let requestCount = 0;
    const fetchImpl = async () => { requestCount++; return new Response(env.FAKE_MODEL_KEY, { status }); };
    await assert.rejects(evaluate({ fetchImpl }), hasCode(code));
    assert.equal(requestCount, 1);
  }
  await assert.rejects(evaluate({ fetchImpl: async () => new Response(JSON.stringify({
    choices: [{ finish_reason: 'tool_calls', message: { content: 'do not return', tool_calls: [{ id: 'x' }] } }],
  })) }), hasCode('unsupported_tool'));
  await assert.rejects(evaluate({ fetchImpl: async () => new Response('not-json') }), hasCode('reply_format'));
  await assert.rejects(evaluate({ fetchImpl: async () => reply('a'.repeat(32001)) }), hasCode('reply_size'));
  await assert.rejects(evaluate({ fetchImpl: async () => new Response('a'.repeat(280000)) }), hasCode('reply_size'));
  await assert.rejects(evaluate({ fetchImpl: async () => { throw new Error(env.FAKE_MODEL_KEY); } }), hasCode('network'));
});

test('explicit stop and timeout abort pending provider request', async () => {
  const controller = new AbortController();
  const fetchImpl = async (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  });
  const pending = evaluate({ fetchImpl, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, hasCode('cancelled'));

  const keepAlive = setInterval(() => {}, 100);
  try {
    await assert.rejects(evaluate({ fetchImpl, timeoutMs: 5 }), hasCode('timeout'));
  } finally { clearInterval(keepAlive); }
});

test('bounds older context without removing final input', async () => {
  const messages = Array.from({ length: 55 }, (_, i) => ({ role: 'user', text: i + ' ' + '甲'.repeat(7000) }));
  const fetchImpl = async (url, request) => {
    const list = JSON.parse(request.body).messages;
    assert.ok(list.length > 2 && list.length <= 6);
    assert.equal(list.at(-1).content, '核对回执');
    assert.match(list.at(-2).content, /^54 /);
    assert.ok(list.slice(1).reduce((n, x) => n + x.content.length, 0) <= 32000);
    return reply();
  };
  assert.equal(await evaluate({ fetchImpl, messages }), '合成回复');
});

test('PIT-9 早期纪要先占预算，长窗口仍保留最近对话与唯一当前输入', async () => {
  const messages = [{id:'summary:1',role:'user',text:'早期纪要'}];
  for(let i=0;i<60;i++) messages.push({role:'user',text:i+' '+ '长'.repeat(7000)});
  messages.push({role:'user',text:'核对回执'});
  await evaluate({messages,fetchImpl:async (_,req)=>{
    const list=JSON.parse(req.body).messages;
    assert.equal(list[1].content,'早期纪要');
    assert.match(list.at(-2).content,/^59 /);
    assert.equal(list.filter(x=>x.content==='核对回执').length,1);
    assert.ok(list.slice(1).reduce((n,x)=>n+x.content.length,0)<=32000);
    return reply();
  }});
});

test('聊天和交办在网络请求前拦截把主机口令或 DeepSeek 默认密钥转发给兼容地址',async()=>{
  const {nextModel}=await import('../src/crew/model.mjs');
  let calls=0;
  for(const keyEnv of ['DEEPSEEK_API_KEY','DeepSeek_API_KEY','PANGDUN_TOKEN','CREWBOT_MEMORY_KEY']){
    const options={bot:{...bot,keyEnv,baseUrl:'https://api.deepseek.com.invalid/v1'},
      env:{[keyEnv]:'fixture'},fetchImpl:()=>{calls++;return reply();}};
    await assert.rejects(evaluate(options),hasCode('configuration'));
    await assert.rejects(nextModel({...options,items:[{kind:'goal',text:'核对'}]}),hasCode('configuration'));
  }
  assert.equal(calls,0);
  assert.equal(await evaluate({bot:{...bot,keyEnv:'DEEPSEEK_API_KEY',baseUrl:'https://api.deepseek.com/v1'},
    env:{DEEPSEEK_API_KEY:'fixture'},fetchImpl:async()=>reply()}),'合成回复');
});
