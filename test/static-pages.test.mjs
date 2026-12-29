import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.mjs';

const ownerToken = 'static-pages-local-owner-token-0123456789abcdef';
const PAGES = ['/', '/work', '/bots', '/team', '/routines', '/overview', '/network'];
const PAGE_SCRIPTS = ['app.js', 'work.js', 'bots.js', 'team.js', 'shared.js', 'routines.js', 'overview.js'];
const ALL_SCRIPTS = [...PAGE_SCRIPTS, 'network.js', 'devices.js'];
const REGISTERED_ASSETS = ['/style.css', ...ALL_SCRIPTS.map(name => '/' + name)];
const pub = name => new URL('../public/' + name, import.meta.url);
const source = async name => readFile(pub(name), 'utf8');

test('静态页面：起服后各页面与已登记静态资源 200', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'pangdun-static-'));
  const server = await startServer({
    dataDir, token: ownerToken, host: '127.0.0.1', port: 0,
    bots: [{ id: 'chief', name: '胖蹲', backend: 'api' }],
    run: async () => '合成回执',
  });
  t.after(async () => { await server.close(); await rm(dataDir, { recursive: true, force: true }); });
  for (const path of [...PAGES, ...REGISTERED_ASSETS]) {
    const response = await fetch(new URL(path, server.url), { headers: { authorization: 'Bearer ' + ownerToken }, signal: AbortSignal.timeout(2500) });
    assert.equal(response.status, 200, path + ' 应可访问');
  }
  for (const path of PAGES) {
    const html = await (await fetch(new URL(path, server.url))).text();
    assert.match(html, /lang="zh-CN"/, path + ' 标记中文');
    assert.match(html, /src="\/shared\.js"/, path + ' 载入共享导航和命令查找');
    assert.match(html, /name="viewport"/, path + ' 适配窄屏');
  }
});

test('静态页面：页面引用的全部 JS 通过 node --check', async () => {
  for (const name of ALL_SCRIPTS) {
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--check', fileURLToPath(pub(name))], { stdio: 'pipe', windowsHide: true });
      let err = '';
      child.stderr.on('data', part => { err += part; });
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(name + ' 语法检查失败：' + err)));
    });
  }
});

test('静态页面：不再用 setInterval 全量轮询，登录态照 Grok 口径持久、退出登录清除', async () => {
  for (const name of PAGE_SCRIPTS) {
    const code = await source(name);
    assert.doesNotMatch(code, /setInterval/, name + ' 不得再用 setInterval 轮询（SSE + visibilitychange 驱动）');
    assert.doesNotMatch(code, /sessionStorage[^\n]{0,40}pangdun-token/i, name + ' 口令不再走会话级存储（关标签即丢，不照 Grok 登录态）');
  }
  const app = await source('app.js');
  assert.match(app, /localStorage\.getItem\("pangdun-token"\)/, '登录态从 localStorage 恢复（Grok 保持登录口径）');
  assert.match(app, /localStorage\.setItem\("pangdun-token"/, '登录后登录态持久到 localStorage');
  assert.match(app, /localStorage\.removeItem\("pangdun-token"/, '退出登录清除本机登录态');
  assert.match(app, /pangdun-drafts/, '草稿按会话持久化到 localStorage');
  assert.match(app, /pangdun-pending/, '待确认发送记录（含 requestId）持久化到 localStorage');
  const shared = await source('shared.js');
  assert.match(shared, /localStorage\.getItem\("pangdun-token"\)/, 'shared 令牌读取走 localStorage');
  assert.match(shared, /pangdun-lastseq/, 'SSE 断点序号落 localStorage 以便补缺');
});

test('静态页面：聊天页关键 DOM 钩子存在', async () => {
  const index = await source('index.html');
  for (const id of ['new-chat-panel', 'new-chat-bot', 'new-chat-open', 'new-group', 'mention-all', 'presence', 'streams', 'messages', 'tasks', 'recipient', 'draft', 'composer', 'group-dialog']) {
    assert.match(index, new RegExp('id="' + id + '"'), 'index.html 缺少钩子 #' + id);
  }
  assert.match(index, /\/shared\.js/, '聊天页须先载入共享脚本');
});

test('静态页面：审批卡共享片段三按钮齐备、拒绝带原因、「始终允许」走岗位自动运行开关', async () => {
  const shared = await source('shared.js');
  assert.match(shared, /允许一次/);
  assert.match(shared, /始终允许（自动运行）/);
  assert.match(shared, /拒绝/);
  assert.match(shared, /approval-reason/, '拒绝须展开原因输入框');
  assert.match(shared, /allow:\s*false.*reason|reason/, '拒绝原因须随审批 POST 落账');
  assert.match(shared, /bot\.auto_run/, '「始终允许」= 岗位级自动运行总开关（旧按动作常设已移除）');
  assert.match(shared, /没答复就不会执行/, '卡上明示「没答复不执行」');
  const work = await source('work.js');
  assert.match(work, /Crew\.approvalCard/, '工作台复用共享卡面片段');
  const app = await source('app.js');
  assert.match(app, /Crew\.approvalCard/, '聊天流复用共享卡面片段');
});

test('静态页面：SSE 客户端与轮询移除的落点', async () => {
  const shared = await source('shared.js');
  assert.match(shared, /\/api\/events/, 'SSE 契约端点');
  assert.match(shared, /since=/, '重连按 since 补缺');
  assert.match(shared, /Authorization/, '契约 /api/events 与其他 /api 面一样只认 Authorization 头');
  assert.match(shared, /TextDecoder/, 'fetch 流式读取 SSE 帧格式');
  assert.match(shared, /pangdun-lastseq/, 'seq 落 localStorage');
  const app = await source('app.js');
  for (const topic of ['task.delta', 'task.state', 'task.phase', 'outbox.updated']) {
    assert.match(app, new RegExp(topic), '聊天流消费 ' + topic);
  }
  assert.match(app, /endpoints\.outbox\(/, '会话展开按 outbox 逐条上报 read');
  assert.match(shared, /api\/outbox\//, 'outbox 回执端点登记在共享层');
  assert.match(app, /auto_run:\s*true/, '聊天流「始终允许」打开岗位自动运行开关');
  for (const [name, marker] of [['app.js', /connectLive|connectEvents/], ['work.js', /listen|connectEvents/], ['team.js', /connectEvents/]]) {
    assert.match(await source(name), marker, name + ' 应改为 SSE 驱动');
  }
  const work = await source('work.js');
  assert.doesNotMatch(work, /2500\)?;\s*$|, ?2500\)/, 'work.js 2.5s 轮询已删');
  const team = await source('team.js');
  assert.doesNotMatch(team, /2400\)/, 'team.js 2.4s 轮询已删');
});

test('静态页面：岗位管理页签、记忆历史、语音与工具', async () => {
  const bots = await source('bots.html');
  for (const hook of ['data-tab="tools"', 'data-tab="skills"', 'data-tab="memory"', 'data-tab="routines"', 'id="tool-registry"', 'id="skill-list"', 'id="memory-form"', 'id="memory-list"', 'id="routine-form"', 'id="routine-list"', 'id="bot-notify"']) {
    assert.match(bots, new RegExp(hook.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), 'bots.html 缺少 ' + hook);
  }
  const code = await source('bots.js');
  assert.match(bots, /id="bot-voice" type="checkbox"/);
  assert.match(bots, /DOUBAO_VOICE_APP_ID 和 DOUBAO_VOICE_ACCESS_KEY/);
  assert.match(code, /existing\?\.voice\|\|\{provider:'doubao-realtime'\}\):null/);
  assert.match(code, /'\/history'/);
  assert.match(code, /'\/correct'/);
  assert.match(code, /version:entry\.version/);
  assert.match(code, /'computer_use'/);
  assert.match(code, /'create_routine'/);
  assert.match(code, /\/api\/memory\//, '记忆分页接既有记忆 API');
  assert.match(code, /\/api\/routines/, '自动化分页接既有例程 API');
  assert.match(code, /\/enabled/, '例程启停');
  assert.match(code, /bot\.notify/, '「有更新就通知」开关写 notify 字段');
  assert.match(code, /read_file[\s\S]*browser_submit/, '工具注册表覆盖全枚举');
});
