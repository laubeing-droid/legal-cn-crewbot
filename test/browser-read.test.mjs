import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { browserExecutable, browserAction, closeBrowser, extractReadable } from '../src/crew/browser.mjs';

test('extractReadable：去 head/script/style/noscript/template、解码实体、块级分行、折叠空白', () => {
  const html = `<!DOCTYPE html><html><head><title>合成标题</title><meta name="a" content="元数据不该出现"><style>.a{color:red}</style></head>
<body><h1>主标题</h1><script>var s = "</div>脚本内容不是正文";</script><p>第一段 &amp; &lt;转义&gt; &#x4e2d;&#x6587; &quot;引号&quot;</p>
<div>第二<br>段</div><noscript>无脚本提示</noscript><template><span>模板内容</span></template><svg>图形文本</svg><span>行内收尾</span></body></html>`;
  const text = extractReadable(html);
  assert.doesNotMatch(text, /合成标题|元数据不该出现|color:red|脚本内容|无脚本提示|模板内容|图形文本/);
  assert.match(text, /主标题/);
  assert.match(text, /第一段 & <转义> 中文 "引号"/);
  assert.match(text, /第二\n段/);
  assert.match(text, /行内收尾/);
  // 空输入不抛异常，返回空串。
  assert.equal(extractReadable(''), '');
  assert.equal(extractReadable(null), '');
});

const haveBrowser = (() => { try { return browserExecutable({}, process.env); } catch { return null; } })();

test('browser_read 真浏览器冒烟：本地页面 open+read 返回可读正文与元信息（无浏览器则如实跳过）', async t => {
  if (!haveBrowser) { t.skip('本机未找到可用浏览器，真浏览器冒烟如实跳过，不假绿'); return; }
  const mock = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><head><title>合成阅读页</title></head><body>' +
      '<h1>正文标题</h1><script>var injected = "脚本变量不是正文";</script>' +
      '<p>这是可见正文段落。</p></body></html>');
  });
  mock.listen(0, '127.0.0.1');
  t.after(async () => { await closeBrowser().catch(() => {}); mock.closeAllConnections(); await new Promise(r => mock.close(r)); });
  await new Promise(r => mock.once('listening', r));
  const url = 'http://127.0.0.1:' + mock.address().port + '/';
  const bot = { id: 'smoke' };
  const opened = await browserAction({ bot, call: { id: 'b1', name: 'browser_open', args: { url } } });
  assert.equal(opened.action, 'open');
  assert.equal(opened.title, '合成阅读页');
  const read = await browserAction({ bot, call: { id: 'b2', name: 'browser_read', args: {} } });
  assert.equal(read.action, 'read', '既有字段 action 保持');
  assert.equal(read.title, '合成阅读页', '新增 title 字段');
  assert.match(read.text, /正文标题/);
  assert.match(read.text, /这是可见正文段落/);
  assert.doesNotMatch(read.text, /脚本变量|injected/, 'script 内容不进正文');
  assert.equal(read.finalUrl, url, '新增 finalUrl 字段');
  assert.equal(read.status, 200, '新增 status 字段');
  assert.equal(read.truncated, false);
  assert.equal(read.bytes, Buffer.byteLength(read.text));
});

test('browser_read 真浏览器：超 8000 字符正文截断并注明「已截断」；导航失败诚实报错', async t => {
  if (!haveBrowser) { t.skip('本机未找到可用浏览器，真浏览器冒烟如实跳过，不假绿'); return; }
  const mock = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!DOCTYPE html><html><head><title>长文页</title></head><body><p>开头标记-甲' +
      '字'.repeat(9000) + '</p></body></html>');
  });
  mock.listen(0, '127.0.0.1');
  t.after(async () => { await closeBrowser().catch(() => {}); mock.closeAllConnections(); await new Promise(r => mock.close(r)); });
  await new Promise(r => mock.once('listening', r));
  const url = 'http://127.0.0.1:' + mock.address().port + '/';
  const bot = { id: 'smoke' };
  await browserAction({ bot, call: { id: 'b3', name: 'browser_open', args: { url } } });
  const read = await browserAction({ bot, call: { id: 'b4', name: 'browser_read', args: {} } });
  assert.equal(read.truncated, true, '超长正文如实标记截断');
  assert.match(read.text, /开头标记-甲/);
  assert.ok(read.text.endsWith('…（已截断）'), '截断处在文末注明「已截断」');
  // 诚实导航错误：discard 端口必拒绝，不冒充打开成功。
  await assert.rejects(
    browserAction({ bot, call: { id: 'b5', name: 'browser_open', args: { url: 'http://127.0.0.1:9/' } } }),
    /页面导航失败/, '导航失败返回明确错误');
  await closeBrowser().catch(() => {});
});
