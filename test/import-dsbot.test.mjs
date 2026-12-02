import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { detectSource } from '../scripts/import-dsbot.mjs';
import { openMemory } from '../src/crew/memory.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/import-dsbot.mjs', import.meta.url));

// 合成 DS Bot 数据目录：state.json（bots/rooms/agents/prefs/schedules）、群 ledger、
// 无 ledger 的回退群、记忆树（bot/team/group + journal）、会话日志。全部合成材料。
async function dsbotFixture(t, home) {
  const root = await mkdtemp(join(tmpdir(), 'pangdun-dsbot-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'dsbot-home');
  await mkdir(join(dir, 'bot', 'ledger'), { recursive: true });
  await mkdir(join(dir, 'bot', 'memory', 'bots', 'chief'), { recursive: true });
  await mkdir(join(dir, 'bot', 'memory', 'bots', 'Math_B'), { recursive: true });
  await mkdir(join(dir, 'bot', 'memory', 'groups', '群甲'), { recursive: true });
  await mkdir(join(dir, 'bot', 'memory', 'team'), { recursive: true });
  await mkdir(join(dir, 'sessions', 'proj', 'sessA'), { recursive: true });
  await writeFile(join(dir, 'bot', 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['chief'],
    bots: {
      chief: { id: 'chief', name: '首席律师', role: '协调与核对，没有证据的结论写待核', model: 'deepseek-chat' },
      Math_B: { id: 'Math_B', name: '计算员', instructions: '分开报告假设、推导与反例' },
    },
    rooms: {
      群甲: { id: '群甲', name: '案情讨论群', members: ['chief', 'Math_B'] },
      群乙: { id: '群乙', name: '备查群', members: ['chief'], lines: [{ seq: 1, time: 1760000100000, text: '备查群合成发言' }] },
    },
    agents: { a1: { note: '合成 agent，不映射' } },
    prefs: { theme: 'dark' },
    schedules: [
      { id: 's1', title: '每日进度汇总', kind: 'rrule', rrule: 'FREQ=DAILY;INTERVAL=1', bot: 'chief', prompt: '合成每日汇总' },
      { id: 's2', title: '怪任务', kind: 'cron', cron: '*/7 * * * *', bot: 'chief' },
    ],
  }));
  await writeFile(join(dir, 'bot', 'ledger', 'group-群甲.jsonl'), [
    JSON.stringify({ seq: 1, time: 1760000000000, text: '合成案情首问' }),
    JSON.stringify({ seq: 2, time: 1760000001000, botId: 'chief', text: '合成核对意见' }),
    JSON.stringify({ seq: 3, time: 1760000002000, botId: 'Math_B', text: '合成计算结果' }),
    JSON.stringify({ event: 'round', from: 'chief', to: 'Math_B', time: 1760000003000 }),
    '{"seq":5,time":broken',
    '',
  ].join('\n'));
  await writeFile(join(dir, 'bot', 'memory', 'bots', 'chief', 'MEMORY.md'),
    '# MEMORY\n- 当事人偏好邮件沟通 [source: part 1 #12; added: 2026-01-05]\n## Index\n- [[时限]]\n');
  await writeFile(join(dir, 'bot', 'memory', 'bots', 'Math_B', 'MEMORY.md'),
    '- 只接受有出处的计算 [source: part 2 #3]\n');
  await writeFile(join(dir, 'bot', 'memory', 'team', 'MEMORY.md'),
    '- 项目当前处于迁移验收阶段 [source: owner]\n');
  await writeFile(join(dir, 'bot', 'memory', 'groups', '群甲', 'MEMORY.md'),
    '- 群内共享的合成事实 [source: group review]\n');
  await writeFile(join(dir, 'bot', 'memory', 'journal.jsonl'),
    '{"op":"add","id":"m1"}\n{"op":"update","id":"m1"}\n');
  await writeFile(join(dir, 'sessions', 'proj', 'sessA', '1.jsonl'), '{"n":1}\n{"n":2}\n');
  return { root, dir };
}

async function targetFixture(t, rosterBot) {
  const root = await mkdtemp(join(tmpdir(), 'pangdun-dsbot-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (rosterBot) {
    await writeFile(join(root, 'crewbot-bots.json'), JSON.stringify({
      revision: 3, bots: [{ id: 'chief', name: '现有首席', role: '既有岗位配置', backend: 'api', primary: true }],
    }));
  }
  return root;
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('源位置探测按矩阵依次命中：DS_BOT_HOME → ~/.ds-bot → locations.json 的 dataDir → ~/.dsh', async t => {
  const home = await mkdtemp(join(tmpdir(), 'pangdun-dsbot-detect-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const make = async (rel) => {
    const dir = join(home, rel);
    await mkdir(join(dir, 'bot'), { recursive: true });
    await writeFile(join(dir, 'bot', 'state.json'), JSON.stringify({ bots: { chief: { id: 'chief', name: 'x' } } }));
    return dir;
  };
  const viaEnv = await make('env-home');
  const viaDotDsBot = await make('.ds-bot');
  const viaDsh = await make('.dsh');
  const viaLocations = await make('moved-data');
  await mkdir(join(home, 'appdata', 'DS Bot'), { recursive: true });
  await writeFile(join(home, 'appdata', 'DS Bot', 'locations.json'), JSON.stringify({ dataDir: viaLocations }));
  const noEnv = { APPDATA: join(home, 'appdata') };
  assert.equal((await detectSource({ env: { ...noEnv, DS_BOT_HOME: viaEnv }, home })).root, viaEnv);
  assert.equal((await detectSource({ env: noEnv, home })).root, viaDotDsBot);
  await rm(join(viaDotDsBot, 'bot', 'state.json'));
  assert.equal((await detectSource({ env: noEnv, home })).root, viaLocations);
  await rm(join(home, 'appdata', 'DS Bot', 'locations.json'));
  assert.equal((await detectSource({ env: noEnv, home })).root, viaDsh);
  await rm(join(viaDsh, 'bot', 'state.json'));
  await rm(join(viaLocations, 'bot', 'state.json'));
  assert.equal(await detectSource({ env: noEnv, home }), null);
  assert.equal((await detectSource({ env: { DS_BOT_HOME: home }, home })), null); // 无 bot/state.json 不算命中
});

test('DS Bot 导入：dry-run 报告 → 实导映射 → 冲突留人 → 重跑零覆盖', async t => {
  const source = await dsbotFixture(t);
  const target = await targetFixture(t, true);
  const key = randomBytes(32).toString('base64url');
  const report = join(source.root, 'report.json');

  // 第一跑：无密钥 dry-run —— 记忆全部进未导入清单且报告不落明文。
  const noKey = runCli(['--source', source.dir, '--data', target, '--report', report],
    { CREWBOT_MEMORY_KEY: '' });
  assert.equal(noKey.status, 0, noKey.stderr);
  const first = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(first.format, 'dsbot-import-report-v1');
  assert.equal(first.phase, 'dry-run');
  assert.equal(first.summary.memory, 0);
  assert.ok(first.notImported.some(x => x.type === 'memory' && /CREWBOT_MEMORY_KEY/.test(x.reason)));
  const reportText = await readFile(report, 'utf8');
  for (const secret of ['当事人偏好邮件沟通', '只接受有出处的计算', '项目当前处于迁移验收阶段', '群内共享的合成事实']) {
    assert.ok(!reportText.includes(secret), '报告不得落记忆明文：' + secret);
  }

  // 第二跑：带密钥 dry-run —— 记忆进计划；conflicts 给出类型/两边内容/建议。
  const withKey = runCli(['--source', source.dir, '--data', target, '--report', report],
    { CREWBOT_MEMORY_KEY: key });
  assert.equal(withKey.status, 0, withKey.stderr);
  const plan = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(plan.summary.bots, 1);                 // Math_B 清洗为 math_b；chief 冲突留人
  assert.equal(plan.summary.rooms, 2);
  assert.equal(plan.summary.messages, 4);             // 群甲 ledger 3 条有效 + 群乙回退 1 条
  assert.equal(plan.summary.memory, 3);               // chief 1 + math_b 1 + team 1；group 记忆不导入
  assert.equal(plan.summary.schedules, 1);
  assert.equal(plan.summary.notFound, 1);             // cron 形态识别不到
  assert.ok(plan.conflicts.some(c => c.type === 'bot_id' && c.key === 'chief' &&
    c.existing?.name === '现有首席' && c.incoming?.id === 'chief' && typeof c.suggestion === 'string'));
  for (const c of plan.conflicts) {
    assert.ok(['type', 'key', 'existing', 'incoming', 'suggestion'].every(k => k in c), '冲突条目缺字段');
  }
  assert.ok(plan.notImported.some(x => x.type === 'memory' && /群/.test(x.reason)));
  assert.deepEqual(plan.summary, { bots: 1, rooms: 2, messages: 4, memory: 3, schedules: 1, truncatedMessages: 0, conflicts: 1, notImported: 1, notFound: 1 });
  assert.equal(plan.summary.truncatedMessages, 0);
  assert.ok(plan.notes.some(n => n.includes('sessions/')));
  assert.equal(plan.source.via, null); // --source 显式给路径，不经过矩阵

  // 实导。
  const resolveRun = runCli(['--resolve', report], { CREWBOT_MEMORY_KEY: key });
  assert.equal(resolveRun.status, 0, resolveRun.stderr);
  const done = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(done.phase, 'resolved');
  assert.deepEqual(done.summary, { bots: 1, rooms: 2, messages: 4, memory: 3, schedules: 1, truncatedMessages: 0, conflicts: 1, notImported: 1, notFound: 1 });

  // 断言映射落点。
  const db = new DatabaseSync(join(target, 'pangdun.sqlite'), { readOnly: true });
  try {
    const rooms = db.prepare("SELECT id,name,members FROM rooms WHERE kind='group' ORDER BY name").all();
    assert.equal(rooms.length, 2);
    assert.deepEqual(rooms.map(r => r.name), ['备查群', '案情讨论群']);
    assert.ok(rooms.every(r => r.id.startsWith('group:dsbot-')));
    const group = rooms.find(r => r.name === '案情讨论群');
    assert.deepEqual(JSON.parse(group.members).sort(), ['chief', 'math_b']);
    const tickets = db.prepare("SELECT id,request_id,bot_id,goal,state,source FROM tickets WHERE kind='chat' AND source='dsbot' ORDER BY rowid").all();
    assert.equal(tickets.length, 4);
    assert.ok(tickets.every(x => x.state === 'completed' && x.request_id.startsWith('dsbot:')));
    assert.ok(tickets.some(x => x.goal === '合成案情首问'));
    assert.ok(tickets.some(x => x.goal === '合成计算结果' && x.bot_id === 'math_b'));
    const messages = db.prepare('SELECT id,room_id,bot_id,role,text,task_id FROM messages ORDER BY rowid').all();
    assert.equal(messages.length, 4);
    assert.equal(messages.filter(m => m.role === 'user').length, 2);
    assert.equal(messages.filter(m => m.role === 'assistant').length, 2);
    assert.ok(messages.every(m => m.id.startsWith('dsbot-')));
    assert.ok(messages.every(m => db.prepare('SELECT 1 FROM tickets WHERE id=?').get(m.task_id)));
    const routines = db.prepare('SELECT * FROM crew_routines').all();
    assert.equal(routines.length, 1);
    assert.equal(routines[0].bot, 'chief');
    assert.equal(routines[0].period, 1440 * 60000);
    assert.equal(routines[0].enabled, 0);
    assert.match(routines[0].receipt, /迁移/);
    const memoryCount = db.prepare('SELECT count(*) n FROM crew_memory').get().n;
    assert.equal(memoryCount, 3);
    assert.equal(db.prepare("SELECT count(*) n FROM crew_memory WHERE id LIKE 'dsmem-%'").get().n, 3);
  } finally { db.close(); }

  // 记忆封条可被胖蹲记忆库原样解开，且不授权发给模型。
  const memory = openMemory({ dbPath: join(target, 'pangdun.sqlite'), keyText: key });
  try {
    const chief = memory.list('chief');
    assert.deepEqual(chief.map(x => x.text).sort(), ['当事人偏好邮件沟通', '项目当前处于迁移验收阶段']);
    assert.ok(chief.every(x => x.sendToModel === false));
    assert.ok(chief.every(x => x.source.startsWith('DS Bot 迁移：')));
    assert.deepEqual(memory.list('math_b').map(x => x.text), ['只接受有出处的计算']);
  } finally { memory.close(); }

  // 岗位合并：冲突留人（现有 chief 原样），math_b 合入。
  const roster = JSON.parse(await readFile(join(target, 'crewbot-bots.json'), 'utf8'));
  assert.equal(roster.revision, 4);
  assert.equal(roster.bots.length, 2);
  assert.equal(roster.bots.find(b => b.id === 'chief').name, '现有首席');
  assert.equal(roster.bots.find(b => b.id === 'math_b').name, '计算员');

  // 重跑 dry-run+resolve：全部命中冲突，零覆盖。
  const again = runCli(['--source', source.dir, '--data', target, '--report', report],
    { CREWBOT_MEMORY_KEY: key });
  assert.equal(again.status, 0, again.stderr);
  const rerun = JSON.parse(await readFile(report, 'utf8'));
  assert.deepEqual(rerun.summary, { bots: 0, rooms: 0, messages: 0, memory: 0, schedules: 0, truncatedMessages: 0, conflicts: 8, notImported: 1, notFound: 1 });
  assert.ok(rerun.conflicts.every(c => ['bot_id', 'room', 'memory', 'schedule'].includes(c.type)));
  const resolveAgain = runCli(['--resolve', report], { CREWBOT_MEMORY_KEY: key });
  assert.equal(resolveAgain.status, 0, resolveAgain.stderr);
  const final = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(final.phase, 'resolved');
  assert.deepEqual(
    [final.summary.bots, final.summary.rooms, final.summary.messages, final.summary.memory, final.summary.schedules],
    [0, 0, 0, 0, 0]);
  const db2 = new DatabaseSync(join(target, 'pangdun.sqlite'), { readOnly: true });
  try {
    assert.equal(db2.prepare("SELECT count(*) n FROM tickets WHERE source='dsbot'").get().n, 4);
    assert.equal(db2.prepare('SELECT count(*) n FROM crew_memory').get().n, 3);
    assert.equal(db2.prepare('SELECT count(*) n FROM crew_routines').get().n, 1);
    assert.equal(db2.prepare("SELECT count(*) n FROM rooms WHERE id LIKE 'group:dsbot-%'").get().n, 2);
  } finally { db2.close(); }
  const rosterAfter = JSON.parse(await readFile(join(target, 'crewbot-bots.json'), 'utf8'));
  assert.equal(rosterAfter.revision, 4);
  assert.equal(rosterAfter.bots.length, 2);
});
