import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIONS, classify, isWriteAction, STANDING_ELIGIBLE } from '../src/crew/actions.mjs';
import { describeCall, toolDefinitions } from '../src/crew/workspace.mjs';

const call = (name, args, id = 'qa-' + name) => ({ id, name, args });

test('注册表逐工具归类：每个登记项都有 effect/redo，且与裁决2逐项归类一致', () => {
  const expected = {
    read_file: { effect: 'read', redo: 'rerunnable' },
    web_fetch: { effect: 'read', redo: 'rerunnable' },
    web_search: { effect: 'read', redo: 'rerunnable' },
    browser_open: { effect: 'read', redo: 'rerunnable' },
    browser_read: { effect: 'read', redo: 'rerunnable' },
    create_file: { effect: 'local_write', redo: 'verify_first' },
    edit_file: { effect: 'local_write', redo: 'verify_first' },
    delete_file: { effect: 'destructive', redo: 'never_auto' },
    run_command: { effect: 'command', redo: 'never_auto' },
    mcp_call: { effect: 'outbound', redo: 'never_auto' },
    webhook_post: { effect: 'outbound', redo: 'never_auto' },
    browser_click: { effect: 'command', redo: 'never_auto' },
    browser_fill: { effect: 'command', redo: 'never_auto' },
    browser_submit: { effect: 'command', redo: 'never_auto' },
  };
  assert.deepEqual(Object.keys(ACTIONS).sort(), Object.keys(expected).sort(), '登记表与逐项归类表必须一一对应');
  for (const [name, want] of Object.entries(expected)) {
    const got = classify(name);
    assert.ok(got, name + ' 必须登记');
    assert.equal(got.effect, want.effect, name + ' effect');
    assert.equal(got.redo, want.redo, name + ' redo');
    assert.equal(typeof got.idempotent, 'boolean', name + ' idempotent 必须显式声明');
  }
  // 常设授权照 Grok 逻辑按动作落地（学习记录 §1④）：文件写入按工作区常设，run_command 绑定具体命令原文；
  // 一次性动作类（outbound/destructive/网页提交）仍一律拒绝常设（裁决3/硬口径）。
  assert.deepEqual([...STANDING_ELIGIBLE].sort(), ['create_file', 'edit_file', 'run_command']);
  for (const name of ['delete_file', 'mcp_call', 'webhook_post', 'browser_click', 'browser_submit']) {
    assert.ok(!STANDING_ELIGIBLE.has(name), name + ' 不得常设授权');
  }
});

test('isWrite 不再按工具名硬编码：一律查注册表效果类别', () => {
  for (const [name, got] of Object.entries(ACTIONS)) {
    assert.equal(isWriteAction(name), got.effect !== 'read', name + ' 的写入判定来自 effect');
  }
  assert.equal(isWriteAction('totally-unknown-tool'), true, '未登记工具按最保守处理（走审批与冻结路径）');
});

test('describeCall 与注册表同源分派：read 放行，其余逐次审批；参数校验按工具', () => {
  const allow = describeCall(call('read_file', { path: 'a.txt' }));
  assert.equal(allow.decision, 'allow');
  for (const [name, args] of [
    ['create_file', { path: 'a.txt', content: 'x' }],
    ['edit_file', { path: 'a.txt', content: 'y' }],
    ['delete_file', { path: 'a.txt' }],
    ['web_fetch', { url: 'https://example.test/x' }],
    ['web_search', { query: 'q' }],
    ['run_command', { command: 'echo hi' }],
    ['mcp_call', { server: 'srv', tool: 'tool1' }],
    ['webhook_post', { url: 'https://example.test/hook', body: '{}' }],
    ['browser_open', { url: 'https://example.test/' }],
    ['browser_click', { selector: '#go' }],
  ]) {
    const policy = describeCall(call(name, args));
    assert.equal(policy.decision, classify(name).effect === 'read' ? 'allow' : 'require_approval', name + ' 审批决策与注册表同源');
    assert.equal(policy.effect, classify(name).effect, name + ' effect 透传');
    assert.equal(policy.redo, classify(name).redo, name + ' redo 透传');
    assert.match(policy.argHash, /^[a-f0-9]{64}$/);
  }
  // 同参数同工具 argHash 稳定（防同参重放钉子的基础）。
  assert.equal(describeCall(call('create_file', { path: 'a.txt', content: 'x' }, 'x1')).argHash,
    describeCall(call('create_file', { path: 'a.txt', content: 'x' }, 'x2')).argHash);
  // 未登记与非法参数一律拒绝。
  assert.throws(() => describeCall(call('make_me_sandwich', {})));
  assert.throws(() => describeCall(call('read_file', { path: 'a.txt', extra: 1 })));
  assert.throws(() => describeCall(call('web_fetch', { url: 'ftp://x' })));
  assert.throws(() => describeCall(call('create_file', { path: 'a.txt', content: 'x'.repeat(70000) })));
});

test('工具清单（模型可见 schema）与注册表一一对应', () => {
  assert.deepEqual(toolDefinitions.map(t => t.name).sort(), Object.keys(ACTIONS).sort());
});
