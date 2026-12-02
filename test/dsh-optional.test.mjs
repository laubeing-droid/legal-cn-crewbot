import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as nap } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { runDsh } from '../src/dsh.mjs';
import { startServer } from '../src/server.mjs';

// 复钉 A15 现状：PANGDUN_DSH_ENABLE 未开（≠'1'）时，DSH 岗位一律拒绝
// （src/dsh.mjs paths() 第一道闸；src/crew/runtime.mjs availableBots 只收 api/synthetic，
// src/server.mjs validateBots 允许配置 dsh 但 dispatch 只有开了才会真正拉起），
// 而聊天/群聊/API 岗位/工单账不因此受影响。本文件进程内显式压掉该开关再复钉。
const priorFlag = process.env.PANGDUN_DSH_ENABLE;
process.env.PANGDUN_DSH_ENABLE = '0';
test.after(() => {
  if (priorFlag === undefined) delete process.env.PANGDUN_DSH_ENABLE;
  else process.env.PANGDUN_DSH_ENABLE = priorFlag;
});

test('runDsh 在未开启 PANGDUN_DSH_ENABLE 时直接拒绝，且不探任何目录', async () => {
  const bot = { id: 'analyst', name: '分析员', keyEnv: 'DSH_TEST_KEY' };
  await assert.rejects(runDsh({ bot, text: '合成任务', env: {} }), /未启用/);
  // 即使其他 DSH 环境变量齐全，只要开关不是 '1' 就拒。
  await assert.rejects(runDsh({
    bot, text: '合成任务',
    env: { PANGDUN_DSH_SANDBOX: 'C:\\合成', PANGDUN_DSH_PACKAGE: 'C:\\合成\\pkg', DSH_TEST_KEY: 'k' },
  }), /未启用/);
});

test('不开 DSH：聊天/群聊/API 照常，DSH 岗位聊天失败不回话、工单账拒绝且事件链不受影响', async t => {
  const data = await mkdtemp(join(tmpdir(), 'pangdun-dsh-optional-'));
  const token = 'dsh-optional-synthetic-token';
  const bots = [
    { id: 'chief', name: '胖蹲', role: '合成调度', backend: 'synthetic', primary: true },
    { id: 'dsh_helper', name: 'DSH 岗位', role: '可选 DSH', backend: 'dsh' },
  ];
  let server;
  // node:test 按注册顺序跑 after 钩子：先关服务（释放 SQLite 句柄）再删目录；
  // Windows 上句柄释放可能滞后半拍，删除前小步重试。
  t.after(async () => {
    await server?.close();
    for (let i = 0; ; i++) {
      try { return await rm(data, { recursive: true, force: true }); }
      catch (e) { if ((e.code !== 'EBUSY' && e.code !== 'ENOTEMPTY') || i >= 4) throw e; }
      await nap(50 * (i + 1));
    }
  });
  server = await startServer({
    dataDir: data, token, bots, synthetic: true,
    // 合成模型只回文本，不发起工具调用，避免工作流任务走进审批卡点。
    crewModel: async () => ({ text: '合成回执，不调用工具。' }),
  });
  const req = async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    const r = await fetch(server.url + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return [r.status, await r.json()];
  };
  // 轮询到任务落定（completed/failed/blocked）为止；工作流任务用 state，聊天任务用 status。
  const settle = async path => {
    let t;
    for (let i = 0; i < 200; i++) {
      await nap(25);
      t = (await req(path))[1];
      if (['completed', 'failed', 'blocked'].includes(t.status ?? t.state)) break;
    }
    return t;
  };

  // 配置面：dsh 岗位允许配置、照常出现在岗位清单（server.mjs validateBots 现状）。
  const [, state] = await req('/api/state');
  assert.ok(state.bots.some(b => b.id === 'dsh_helper' && b.backend === 'dsh'));

  // 工单账（crew）：DSH 岗位没有可用的工作流后端，提交即拒（runtime availableBots 过滤）。
  const [workDenied, workDeniedBody] = await req('/api/work', { botId: 'dsh_helper', goal: '合成工作', requestId: randomUUID() });
  assert.equal(workDenied, 400);
  assert.match(workDeniedBody.error, /尚未配置可用的工作流后端/);

  // 工单账照常：synthetic 岗位的工作流任务正常完成。
  const [workOk, work] = await req('/api/work', { botId: 'chief', goal: '合成工作', requestId: randomUUID() });
  assert.equal(workOk, 202);
  assert.equal((await settle('/api/work/' + work.id)).state, 'completed');
  const db = new DatabaseSync(join(data, 'pangdun.sqlite'), { readOnly: true });
  try {
    const events = db.prepare('SELECT event FROM crew_events WHERE task_id=? ORDER BY seq').all(work.id);
    assert.ok(events.some(e => e.event === 'bot.message'), '工单事件链应照常落账');
  } finally { db.close(); }

  // 私聊照常：chief 正常回话；dsh 岗位的私聊任务拒绝执行、落 failed 且无回执消息。
  const [chatOk, chat] = await req('/api/rooms/dm%3Achief/messages', { requestId: randomUUID(), text: '合成问好' });
  assert.equal(chatOk, 202);
  assert.equal((await settle('/api/tasks/' + chat.id)).status, 'completed');
  const [dshChat, dshTask] = await req('/api/rooms/dm%3Adsh_helper/messages', { requestId: randomUUID(), text: '交给 DSH' });
  assert.equal(dshChat, 202); // 受理照常
  assert.equal((await settle('/api/tasks/' + dshTask.id)).status, 'failed'); // 执行被拒，不产生回执

  // 群聊照常：群可以建（含 DSH 成员），点名 chief 正常完成。
  const [groupOk, group] = await req('/api/groups', { name: 'DSH 可选群', members: ['chief', 'dsh_helper'] });
  assert.equal(groupOk, 201);
  const [mentionOk, mention] = await req('/api/rooms/' + encodeURIComponent(group.id) + '/messages',
    { requestId: randomUUID(), text: '@chief 合成群问好' });
  assert.equal(mentionOk, 202);
  assert.equal(mention.botId, 'chief');
  assert.equal((await settle('/api/tasks/' + mention.id)).status, 'completed');
});
