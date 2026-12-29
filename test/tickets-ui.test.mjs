import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 工单管理面前端落点（Grok §1.2③42/48/67/87/33）：ui-fixture / static-pages 风格的
// 静态断言——只做源码 match，不动那两个测试文件，也不依赖真实浏览器。
const source = async name => readFile(new URL('../public/' + name, import.meta.url), 'utf8');
const nodeCheck = name => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--check', fileURLToPath(new URL('../public/' + name, import.meta.url))], { stdio: 'pipe', windowsHide: true });
  let err = '';
  child.stderr.on('data', part => { err += part; });
  child.on('exit', code => code === 0 ? resolve() : reject(new Error(name + ' 语法检查失败：' + err)));
});

test('前端脚本通过 node --check', async () => {
  for (const name of ['app.js', 'work.js']) await nodeCheck(name);
});

test('app.js：回复 / 在线程中回复、引用块、草稿扩展随发送提交', async () => {
  const app = await source('app.js');
  // 每条消息两个轻量动作（下拉），选择即写引用。
  assert.match(app, /makeOption\("thread","在线程中回复"\)/, '「在线程中回复」动作存在');
  assert.match(app, /makeOption\("reply","回复"\)/, '「回复」动作存在');
  assert.match(app, /setReply\(roomId,\{replyToId: m\.id, replyQuote: m\.text, isFork: mode === "thread"\}\)/, '选中动作即记录引用与分叉标记');
  // 被引消息以引用块渲染在回复上方。
  assert.match(app, /blockquote","quote-block"/, '被引消息渲染为引用块');
  // 草稿（pangdun-drafts）条目扩展 replyToId/replyQuote/isFork/taskId 并持久化。
  assert.match(app, /replyToId: value\.replyToId/, '草稿恢复带 replyToId');
  assert.match(app, /value\.isFork === true/, '草稿恢复带 isFork');
  assert.match(app, /value\.taskId/, '草稿恢复带 taskId');
  assert.match(app, /replyQuote: String\(prev\.replyQuote \?\? ""\)/, '快照保留引用原文');
  // 随发送提交。
  assert.match(app, /entry\.replyToId \? \{replyToId: entry\.replyToId, isFork: entry\.isFork === true\}/, '发送体带 replyToId/isFork');
  assert.match(app, /取消引用/, '引用条可取消');
});

test('app.js：附件先暂存后提交（+附件按钮、stage、消息下载链接）', async () => {
  const app = await source('app.js');
  assert.match(app, /"\+ 附件"/, '输入框旁有「+附件」按钮');
  assert.match(app, /ATTACHMENT_MAX = 20 \* 1024 \* 1024/, '前端 20MiB 上限');
  assert.match(app, /超过 20MiB 上限，未上传/, '超限明示不上传');
  assert.match(app, /\/api\/attachments\/stage/, '选中即逐个 stage');
  assert.match(app, /dataBase64: bytesToBase64\(/, '正文以 base64 随 stage 提交');
  assert.match(app, /attachments: entry\.attachments\.map\(\(a\)=>a\.stagedId\)/, '发送时随 chat 提交 stagedId 列表');
  assert.match(app, /已暂存 · |上传中 · /, '暂存进度显示在草稿上方');
  assert.match(app, /"\/api\/attachments\/" \+ encodeURIComponent\(tid\)/, '消息附件渲染为下载链接');
  assert.match(app, /link\.setAttribute\("download"/, '附件链接带下载名');
  assert.match(app, /一条消息最多带 /, '附件个数上限明示');
});

test('app.js：no_ack 标记、turn_lost 标记、通知去重上限 256、建群留空', async () => {
  const app = await source('app.js');
  // no_ack：纯标签替换，账目结构不动（unsent 状态键与重发逻辑保留）。
  assert.match(app, /no_ack · 已发出，未获确认/, '「已发出，未获确认」改标 no_ack');
  assert.doesNotMatch(app, /未送达 · 可能已发出/, '旧文案已替换');
  assert.match(app, /e\.state === "unsent" \? \(e\.rejected \? "发送失败" : "no_ack/, '仅替换无确认分支；发送失败分支保留');
  // turn_lost：中断且有 pending 写入 → 标记（数据源只用 state 与 block_reason）。
  assert.match(app, /turn_lost · 本轮中断，结果待查/, 'turn_lost 文案');
  assert.match(app, /\["stopping","stopped","interrupted"\]\.includes\(s\)/, '只在中断态判定');
  assert.match(app, /task\.blockReason === "mutation_uncertain"/, 'blockReason 判定');
  assert.match(app, /steps\.at\(-1\)\?\.state === "running"/, '步进账尾部 running 判定');
  // 通知去重：key=taskId+kind，上限 256，超出淘汰最旧。
  assert.match(app, /notifyOnce\(payload\.taskId \+ "\|task\.completed"\)/, '通知去重 key=taskId+kind');
  assert.match(app, /notifySeen\.size > 256/, '去重上限 256');
  assert.match(app, /notifySeen\.keys\(\)\.next\(\)\.value/, '超出淘汰最旧');
  // 建群允许名称留空（首条消息起名）。
  assert.match(app, /group-name"\)\.required = false/, '群名输入不再强制');
  assert.match(app, /name: name \|\| "未命名群聊"/, '空名以缺省名建群');
  assert.match(app, /请至少选择两个机器人；群名可留空，由首条消息起名/, '建群提示更新');
});

test('work.js：工单卡置顶/标签/归档控件与展示、排序下拉、已归档灰化、turn_lost', async () => {
  const work = await source('work.js');
  // 控件与端点。
  assert.match(work, /ticketSet\(ticket,"pin",\{\}\)/, '置顶切换控件');
  assert.match(work, /ticketSet\(ticket,"tags",\{tags:/, '标签设置控件');
  assert.match(work, /ticketSet\(ticket,"archive",\{archived:false\}\)/, '取消归档控件');
  assert.match(work, /ticketSet\(ticket,"archive",\{\}\)/, '归档控件');
  assert.match(work, /\/api\/tickets\/"\+encodeURIComponent\(ticket\.id\)\+"\/"/, '控件走工单管理路由');
  // 展示：置顶徽标、标签 chips、已归档徽标与灰化。
  assert.match(work, /make\("span","置顶","work-badge ticket-pinned"\)/, '置顶图标/徽标');
  assert.match(work, /make\("span","已归档","work-badge ticket-archived-badge"\)/, '已归档徽标');
  assert.match(work, /make\("button",tag,"tag-chip"\)/, '标签 chips');
  assert.match(work, /点按移除标签/, 'chips 可移除');
  assert.match(work, /dataset\.archived=String\(ticket\.archived\)/, '已归档灰化');
  assert.match(await source('style.css'), /\.work-card\[data-archived=true\]\{background:#f1f3f7/, '已归档灰底，文字保持对比度');
  assert.match(work, /api\("\/api\/tickets\?archived="\+view\)/, '列表读回归档与标签状态');
  // 排序下拉：最近/已置顶/状态。
  assert.match(work, /\["recent","最近"\],\["pinned","已置顶"\],\["state","状态"\]/, '排序下拉三选项');
  assert.match(work, /aria-label","工单排序"/, '排序下拉可访问');
  assert.match(work, /ticketStateOrder\.indexOf\(a\.state\)-ticketStateOrder\.indexOf\(b\.state\)/, '状态排序按六态序');
  // 标签上限与归档确认。
  assert.match(work, /标签最多 8 个。/, '标签个数上限提示');
  assert.match(work, /归档后工单默认不再出现在列表里/, '归档前确认');
  // turn_lost 标记。
  assert.match(work, /turn_lost · 本轮中断，结果待查/, 'turn_lost 文案');
  assert.match(work, /task\.blockReason === "mutation_uncertain"/, 'blockReason 判定');
  // 兼容渲染：服务端未接线（字段缺失）时按未置顶/无标签/未归档处理。
  assert.match(work, /ticket\.pinned===true\|\|ticket\.pinned===1/, '字段缺失兼容');
});
