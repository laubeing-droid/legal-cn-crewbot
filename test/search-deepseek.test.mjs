import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { nextModel } from '../src/crew/model.mjs';
import { webSearch } from '../src/crew/webtools.mjs';
import { toolDefinitions } from '../src/crew/workspace.mjs';

// 全部走本地伪装端点 / 注入 fetchImpl，绝不打真端点；密钥只用合成值。
const chatCompletion = JSON.stringify({
  id: 'chatcmpl-mock-1', object: 'chat.completion', model: 'deepseek-flash',
  choices: [{
    index: 0, finish_reason: 'stop',
    message: {
      role: 'assistant',
      content: '根据检索：DeepSeek 官方文档确认了服务端搜索块的位置。',
      server_tool_calls: [{
        index: 1, calls: [{
          index: 0, id: 'srvtoolu_mock_1', type: 'deepseek_web_search', kind: 'search',
          action: { type: 'search', queries: ['合成检索'] }, status: 'completed',
          sources: [
            { type: 'url', url: 'https://x.test/a', title: '合成结果一', snippet: '合成摘要一', site_name: '合成站一' },
            { type: 'url', url: 'https://x.test/b', title: '合成结果二', snippet: '合成摘要二', site_name: '合成站二' },
          ],
        }],
      }],
    },
  }],
  usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, server_tool_use: { web_search_requests: 1 } },
});

const responsesCompletion = JSON.stringify({
  id: 'resp_mock_1', status: 'completed',
  output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'responses 模式合成回复' }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
});

test('web_search 独立工具：CREWBOT_SEARCH_PROVIDER=deepseek 时走本地伪装端点并映射 sources', async t => {
  let auth = null, body = null, hits = 0;
  const mock = createServer((req, res) => {
    hits++;
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      auth = req.headers.authorization;
      body = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(chatCompletion);
    });
  });
  mock.listen(0, '127.0.0.1');
  t.after(async () => { mock.closeAllConnections(); await new Promise(r => mock.close(r)); });
  await new Promise(r => mock.once('listening', r));
  const endpoint = 'http://127.0.0.1:' + mock.address().port + '/chat/completions';
  const got = await webSearch({
    call: { id: 'w1', name: 'web_search', args: { query: '合成检索' } },
    env: { CREWBOT_SEARCH_PROVIDER: 'deepseek', CREWBOT_DEEPSEEK_KEY: 'sk-synthetic-key' },
    deepseekEndpoint: endpoint,
  });
  assert.equal(hits, 1, '恰好打一次伪装端点');
  assert.equal(auth, 'Bearer sk-synthetic-key', '密钥走 Bearer 请求头');
  assert.deepEqual(body.tools, [{ type: 'deepseek_web_search' }], '请求体声明 DeepSeek 服务端搜索工具');
  assert.equal(body.messages[0].role, 'user');
  assert.equal(body.messages[0].content, '搜索并返回结果：合成检索');
  assert.equal(body.stream, false, '非流式请求');
  assert.equal(got.query, '合成检索');
  assert.deepEqual(got.results, [
    { title: '合成结果一', url: 'https://x.test/a', snippet: '合成摘要一' },
    { title: '合成结果二', url: 'https://x.test/b', snippet: '合成摘要二' },
  ], 'server_tool_calls.sources 映射为既有 {results:[{title,url,snippet}]} 形状');
});

test('web_search 独立工具：缺 key、缺 provider、全缺时诚实报错，不冒充成功', async t => {
  await assert.rejects(
    webSearch({ call: { id: 'w2', name: 'web_search', args: { query: 'q' } }, env: { CREWBOT_SEARCH_PROVIDER: 'deepseek' } }),
    /CREWBOT_DEEPSEEK_KEY/, 'provider=deepseek 但缺 key → 指名缺 CREWBOT_DEEPSEEK_KEY');
  await assert.rejects(
    webSearch({ call: { id: 'w3', name: 'web_search', args: { query: 'q' } }, env: { CREWBOT_DEEPSEEK_KEY: 'sk-synthetic-key' } }),
    /CREWBOT_SEARCH_URL/, '有 key 但没选 provider → 仍指名缺 CREWBOT_SEARCH_URL');
  await assert.rejects(
    webSearch({ call: { id: 'w4', name: 'web_search', args: { query: 'q' } }, env: {} }),
    /未配置任何搜索后端/, '全缺 → 明说未配置任何搜索后端');
});

const plainChat = JSON.stringify({
  id: 'chatcmpl-mock-2', object: 'chat.completion', model: 'deepseek-flash',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '无服务端工具的合成回复。' } }],
  usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
});

test('nextModel Bot 原生搜索：webSearch+官方 deepseek 域名时注入服务端搜索工具并透传 server_tool_calls', async t => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body), auth: opts.headers?.Authorization });
    // 按调用序号供给响应体：3/4 号场景未声明服务端搜索，须给不带 server_tool_calls 的干净响应。
    const n = calls.length;
    const payload = (n === 3 || n === 4) ? plainChat : n === 5 ? responsesCompletion : chatCompletion;
    return new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const env = { CREWBOT_DEEPSEEK_KEY: 'sk-synthetic-key' };
  const items = [{ kind: 'goal', text: '合成任务：查一下最新动态。' }];
  const base = { id: 'lau', name: 'Lau', protocol: 'chat', model: 'deepseek-flash',
    keyEnv: 'CREWBOT_DEEPSEEK_KEY', tools: [], maxOutputTokens: 1024 };

  // 1. chat + webSearch:true + 官方 API 域名 → 注入 deepseek_web_search / deepseek_read_url
  const r1 = await nextModel({ bot: { ...base, baseUrl: 'https://api.deepseek.com', webSearch: true }, items, env, fetchImpl: fakeFetch });
  assert.equal(calls[0].url, 'https://api.deepseek.com/chat/completions');
  assert.deepEqual(calls[0].body.tools, [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }]);
  assert.equal(calls[0].auth, 'Bearer sk-synthetic-key', 'keyEnv 既有密钥通道不变');
  assert.equal(r1.text, '根据检索：DeepSeek 官方文档确认了服务端搜索块的位置。', '正文透传，server_tool_calls 不拦');
  assert.equal(r1.call, undefined, '服务端已代跑，不产生本端待执行调用');

  // 2. chat + webSearch:true + 岗位函数工具 → 与 DeepSeek 服务端工具合并在同一 tools 数组
  await nextModel({ bot: { ...base, baseUrl: 'https://api.deepseek.com', webSearch: true, tools: ['web_search'] }, items, env, fetchImpl: fakeFetch });
  assert.deepEqual(calls[1].body.tools, [
    { type: 'function', function: toolDefinitions.find(t => t.name === 'web_search') },
    { type: 'deepseek_web_search' }, { type: 'deepseek_read_url' },
  ]);
  assert.equal(calls[1].body.parallel_tool_calls, false);
  assert.deepEqual(calls[1].body.thinking, { type: 'disabled' }, '既有 thinking 约束保持');

  // 3. chat + 未开 webSearch + 官方域名 → 不注入
  await nextModel({ bot: { ...base, baseUrl: 'https://api.deepseek.com' }, items, env, fetchImpl: fakeFetch });
  assert.equal(calls[2].body.tools, undefined, '未开 webSearch 不注入服务端工具');

  // 4. chat + webSearch:true + 非 deepseek 端点 → 不注入
  await nextModel({ bot: { ...base, baseUrl: 'http://localhost:1', webSearch: true }, items, env, fetchImpl: fakeFetch });
  assert.equal(calls[3].body.tools, undefined, '非官方域名不注入');

  // 5. responses 协议 + webSearch:true + 官方域名 → 不注入（本任务只覆盖 chat/completions）
  const r5 = await nextModel({ bot: { ...base, protocol: 'responses', baseUrl: 'https://api.deepseek.com', webSearch: true }, items, env, fetchImpl: fakeFetch });
  assert.equal(calls[4].url, 'https://api.deepseek.com/responses');
  assert.equal(calls[4].body.tools, undefined, 'responses 协议不注入');
  assert.equal(r5.text, 'responses 模式合成回复');

  // 6. 负例：未开 webSearch 时响应带 server_tool_calls 仍按不支持拒绝（闸门不松动）
  await assert.rejects(
    nextModel({ bot: { ...base, baseUrl: 'https://api.deepseek.com' }, items, env, fetchImpl: fakeFetch }),
    /未支持的工具调用/, '未声明服务端搜索时 server_tool_calls 依旧拒绝');
});
