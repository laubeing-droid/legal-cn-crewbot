// HTTP 冒烟（W5 验收工具）：自足脚本——隔离临时目录、port 0、合成模式，不联网、不依赖真实密钥。
// 链路：起服→未带口令 401／带口令 200→/api/bots 增改岗位（工具勾选与 notify）→建群→
// 发消息（@点名／@所有人）→交办工作任务→审批卡数据齐全→批准→产物下载（Content-Disposition
// 与内容一致）→SSE 收到对应事件（seq 单调）→outbox 四步对账→追问 follow_up 链→例程 API 建/停→
// /api/metrics 非空→快照脚本干跑。逐项断言、末尾打印结果表；任一项失败 exit 1。
// 运行：`node test/http-smoke.mjs`。文件名不含 .test.mjs，不在 scripts.test 的显式 glob
// （test/**/*.test.mjs）门禁内，仅由本波与验收时显式运行。
// 注：scripts/crewbot-snapshot.mjs 的 CLI 只认 backup|restore＋--confirm-server-stopped，
// 没有 --dry-run 旗标；此步以「运行中实例拒绝备份（零写入）＋干净停机后备份到冒烟自建
// 临时目录」落实干跑语义（快照不触碰源实例，产物只落在脚本自己的临时目录里）。
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { startServer } from '../src/server.mjs';
import { LEDGER_FILE } from '../src/ledger.mjs';

const TOKEN = 'smoke-owner-token-0123456789abcdef'; // 控制口令：≥16 位非空白
const BOOT_BOTS = [
  { id: 'chief', name: '胖蹲', role: '总调度', backend: 'synthetic', primary: true, tools: ['read_file', 'create_file'], notify: true },
];

const ok = (cond, label) => { if (!cond) throw new Error(label); };
const hex64 = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const until = async (fn, label, ms = 20000) => {
  const expiry = Date.now() + ms;
  for (;;) {
    const hit = await fn();
    if (hit) return hit;
    if (Date.now() > expiry) throw new Error('超时未观察到：' + label);
    await sleep(40);
  }
};

const checks = [];
let failed = 0;
async function step(name, fn) {
  console.log('▶ ' + name);
  const started = Date.now();
  try {
    await fn();
    checks.push({ name, ok: true, ms: Date.now() - started, detail: '' });
  } catch (e) {
    failed += 1;
    checks.push({ name, ok: false, ms: Date.now() - started, detail: String(e?.message ?? e).slice(0, 300) });
  }
}

async function main() {
  let server = null, stream = null, dataDir = null, snapRoot = null;
  const ctx = {};
  const base = () => server.url;
  const api = async (path, { body, token = TOKEN, method } = {}) => {
    const res = await fetch(new URL(path, base()), {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
      redirect: 'manual',
    });
    const raw = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch {}
    return { status: res.status, headers: res.headers, raw, body: parsed };
  };
  const waitForState = async (id, state, label) => until(
    async () => (await api('/api/work/' + encodeURIComponent(id))).body?.state === state, label);
  // SSE 客户端：解析 id/event/data 帧与注释行（`: seq N`、`: ping`）。
  const connectStream = () => {
    const controller = new AbortController();
    const frames = [], comments = [];
    const ready = (async () => {
      const res = await fetch(new URL('/api/events', base()), {
        headers: { authorization: 'Bearer ' + TOKEN },
        signal: controller.signal,
      });
      if (!res.ok) return res;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const handle = block => {
        let frame = null;
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) { comments.push(line.slice(1).trim()); continue; }
          const m = /^(\w+):(.*)$/.exec(line);
          if (!m) continue;
          frame ??= {};
          frame[m[1]] = m[2];
        }
        if (frame && frame.event !== undefined) {
          frames.push({ seq: Number(frame.id), topic: frame.event, payload: JSON.parse(frame.data) });
        }
      };
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let index;
            while ((index = buffer.indexOf('\n\n')) >= 0) { handle(buffer.slice(0, index)); buffer = buffer.slice(index + 2); }
          }
          if (buffer) handle(buffer);
        } catch (e) { if (!controller.signal.aborted) throw e; }
      })();
      return res;
    })();
    const waitFor = (predicate, label, ms = 20000) => until(() => frames.find(predicate), label, ms);
    return { ready, frames, comments, waitFor, close: () => controller.abort() };
  };

  try {
    await step('起服：隔离目录＋port 0＋合成模式', async () => {
      dataDir = await mkdtemp(join(tmpdir(), 'crewbot-smoke-data-'));
      snapRoot = await mkdtemp(join(tmpdir(), 'crewbot-smoke-snap-'));
      server = await startServer({ dataDir, token: TOKEN, host: '127.0.0.1', port: 0, synthetic: true, bots: BOOT_BOTS });
      ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(server.url), '应监听环回随机端口，实际 ' + server.url);
    });

    await step('鉴权：未带口令 401／错误口令 401／带口令 200', async () => {
      const anon = await api('/api/state', { token: null });
      ok(anon.status === 401, '匿名应 401，实际 ' + anon.status);
      ok(typeof anon.body?.error === 'string', '401 应带错误说明');
      assert.equal((await api('/api/state', { token: 'wrong-token-aaaaaaaaaaaaaaaa' })).status, 401, '错误口令应 401');
      const good = await api('/api/state');
      ok(good.status === 200, '带口令应 200，实际 ' + good.status);
      ok(Array.isArray(good.body?.bots) && good.body.bots.some(b => b.id === 'chief'), 'state 应下发岗位表');
    });

    await step('SSE 流连接：Bearer 鉴权、连接即推最新 seq', async () => {
      assert.equal((await fetch(new URL('/api/events', base()))).status, 401, '无口令不得连接 SSE');
      stream = connectStream();
      const res = await stream.ready;
      ok(res.status === 200, '带口令 SSE 应 200，实际 ' + res.status);
      assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
      await until(() => stream.comments.some(c => /^seq \d+$/.test(c)), '连接即推 `: seq N` 注释行');
    });

    await step('/api/bots 增改岗位（工具勾选与 notify）', async () => {
      const before = await api('/api/bots');
      ok(before.status === 200 && Number.isInteger(before.body.revision), 'GET /api/bots 应回版本号');
      const r0 = before.body.revision;
      const added = await api('/api/bots', { body: { revision: r0, bot: { id: 'auditor', name: '复核员', role: '合成复核', backend: 'synthetic', tools: ['read_file'], notify: true } } });
      ok(added.status === 200 && added.body.revision === r0 + 1, '新增岗位应回 revision+1');
      ok(added.body.bots.some(b => b.id === 'auditor' && b.notify === true), '新增岗位应带 notify 勾选');
      assert.deepEqual(added.body.bots.find(b => b.id === 'auditor')?.tools, ['read_file'], '新增岗位工具勾选');
      const edited = await api('/api/bots', { body: { revision: added.body.revision, bot: { id: 'auditor', tools: ['read_file', 'create_file'], notify: false } } });
      ok(edited.status === 200 && edited.body.revision === r0 + 2, '修改岗位应再回 revision+1');
      const auditor = edited.body.bots.find(b => b.id === 'auditor');
      ok(auditor.name === '复核员' && auditor.notify === false, '修改后 notify 应更新');
      assert.deepEqual(auditor.tools, ['read_file', 'create_file'], '修改后工具勾选应更新');
    });

    await step('建群', async () => {
      const group = await api('/api/groups', { body: { name: '冒烟验收群', members: ['chief', 'auditor'] } });
      ok(group.status === 201, '建群应 201，实际 ' + group.status);
      ok(group.body.kind === 'group' && group.body.id, '应回群会话');
      assert.deepEqual([...group.body.members].sort(), ['auditor', 'chief'], '群成员应为两位');
      ctx.groupId = group.body.id;
    });

    await step('发消息：@点名 只点一位；@所有人 点名全员', async () => {
      const send = async text => api('/api/rooms/' + encodeURIComponent(ctx.groupId) + '/messages', { body: { text, requestId: randomUUID() } });
      const named = await send('@复核员 先报个到');
      ok(named.status === 202, '@点名应 202，实际 ' + named.status);
      // 单位点名走单工单路径：202 直接回任务（群发 submitMany 才回 tasks 数组）。
      assert.equal(named.body.id && named.body.botId, 'auditor', '@点名应点中复核员');
      ctx.namedTaskId = named.body.id;
      ctx.namedOutboxId = named.body.outboxId;
      ok(ctx.namedOutboxId, '@点名应带发送账 outboxId');
      await stream.waitFor(x => x.topic === 'task.state' && x.payload.state === 'completed' && x.payload.taskId === ctx.namedTaskId, '@点名任务完成');
      const all = await send('@所有人 各自报数');
      ok(all.status === 202, '@所有人应 202，实际 ' + all.status);
      assert.deepEqual(all.body.tasks.map(t => t.botId), ['chief', 'auditor'], '@所有人应点名全员');
      ctx.allOutboxId = all.body.tasks[0].outboxId;
      for (const t of all.body.tasks) {
        await stream.waitFor(x => x.topic === 'task.state' && x.payload.state === 'completed' && x.payload.taskId === t.id, '@所有人任务完成 ' + t.botId);
      }
    });

    await step('交办工作任务', async () => {
      const job = await api('/api/work', { body: { botId: 'chief', goal: '写一份合成验收交付文件', requestId: randomUUID() } });
      ok(job.status === 202, '交办应 202，实际 ' + job.status);
      ok(job.body.id, '应回工单编号');
      ctx.workId = job.body.id;
      await stream.waitFor(x => x.topic === 'approval.required' && x.payload.taskId === ctx.workId, 'approval.required 事件');
    });

    await step('审批卡数据齐全', async () => {
      await waitForState(ctx.workId, 'awaiting_approval', '任务停在待审');
      const card = (await api('/api/work/' + encodeURIComponent(ctx.workId))).body.approval;
      ok(card, '待审任务应带审批卡');
      ok(card.approvalId && hex64(card.argHash), '审批卡应有审批编号与 64 位输入散列');
      ok(card.call?.name === 'create_file', '合成模型应请求 create_file');
      ok(typeof card.call?.args?.path === 'string' && card.call.args.path.length > 0, '审批卡应带写入路径');
      ok(typeof card.call?.args?.content === 'string' && card.call.args.content.length > 0, '审批卡应带写入内容');
      ok(card.effect === 'local_write' && card.decision === 'require_approval' && card.redo === 'verify_first', '动作归类应为待审本机写入');
      ok(typeof card.reason === 'string' && card.reason.length > 0, '审批卡应带审批原因');
      ctx.card = card;
    });

    await step('批准并完成', async () => {
      const approved = await api('/api/work/' + encodeURIComponent(ctx.workId) + '/approval', {
        body: { approvalId: ctx.card.approvalId, argHash: ctx.card.argHash, allow: true },
      });
      ok(approved.status === 200, '批准应 200，实际 ' + approved.status);
      await stream.waitFor(x => x.topic === 'approval.decided' && x.payload.approvalId === ctx.card.approvalId && x.payload.allow === true, 'approval.decided 事件');
      await waitForState(ctx.workId, 'completed', '批准后任务完成');
      const done = (await api('/api/work/' + encodeURIComponent(ctx.workId))).body;
      ok(done.verification?.state === 'artifact_verified', '写后读回核实才算交付');
      ctx.artifact = done.verification?.verifiedArtifacts?.[0];
      ok(ctx.artifact && ctx.artifact.path === ctx.card.call.args.path, '核实产物应与审批路径一致');
    });

    await step('产物下载：Content-Disposition 与内容一致', async () => {
      const dl = await fetch(new URL('/api/work/' + encodeURIComponent(ctx.workId) + '/artifacts/' + encodeURIComponent(ctx.artifact.path), base()), {
        headers: { authorization: 'Bearer ' + TOKEN },
        signal: AbortSignal.timeout(10000),
      });
      ok(dl.status === 200, '产物下载应 200，实际 ' + dl.status);
      assert.match(dl.headers.get('content-type') ?? '', /application\/octet-stream/);
      const dispo = dl.headers.get('content-disposition') ?? '';
      const name = ctx.artifact.path.split('/').at(-1);
      ok(dispo.includes('attachment'), '应为附件下载');
      ok(dispo.includes('filename="' + name + '"') && dispo.includes("filename*=UTF-8''" + encodeURIComponent(name)), 'Content-Disposition 文件名应与产物一致：' + dispo);
      const buf = Buffer.from(await dl.arrayBuffer());
      ok(buf.byteLength === ctx.artifact.bytes, '产物字节数应与核实账一致');
      assert.equal(sha256(buf), ctx.artifact.sha256, '产物内容散列应与核实账一致');
    });

    await step('SSE 收到对应事件且 seq 单调', async () => {
      const topics = new Set(stream.frames.map(f => f.topic));
      for (const topic of ['task.state', 'task.phase', 'message.created', 'outbox.updated', 'approval.required', 'approval.decided']) {
        ok(topics.has(topic), '此流缺事件 topic：' + topic);
      }
      ok(stream.frames.length >= 10, '事件量应非零，实际 ' + stream.frames.length);
      let prev = 0;
      for (const frame of stream.frames) {
        ok(frame.seq > prev, 'seq 必须单调递增（' + prev + '→' + frame.seq + '）');
        prev = frame.seq;
      }
    });

    await step('outbox 四步对账：queued→sent→acked→read，游标补缺', async () => {
      const listPath = '/api/outbox?room=' + encodeURIComponent(ctx.groupId);
      await stream.waitFor(x => x.topic === 'outbox.updated' && x.payload.id === ctx.namedOutboxId && x.payload.state === 'queued', '发送账 queued 事件');
      const rows = (await api(listPath)).body.rows;
      const anchor = rows.find(r => r.id === ctx.namedOutboxId);
      ok(anchor?.state === 'sent', '202 已回即置 sent，实际 ' + anchor?.state);
      ok(rows.some(r => r.fromBot === 'auditor'), '助手回执同样落发送账');
      const acked = await api('/api/outbox/' + encodeURIComponent(ctx.namedOutboxId), { body: { acked: true } });
      ok(acked.status === 200 && acked.body.state === 'acked', '回执 acked 应生效');
      await stream.waitFor(x => x.topic === 'outbox.updated' && x.payload.id === ctx.namedOutboxId && x.payload.state === 'acked', 'outbox acked 事件');
      const read = await api('/api/outbox/' + encodeURIComponent(ctx.namedOutboxId), { body: { read: true } });
      ok(read.status === 200 && read.body.state === 'read', '回执 read 应生效');
      await stream.waitFor(x => x.topic === 'outbox.updated' && x.payload.id === ctx.namedOutboxId && x.payload.state === 'read', 'outbox read 事件');
      const downgrade = await api('/api/outbox/' + encodeURIComponent(ctx.namedOutboxId), { body: { acked: true } });
      assert.equal(downgrade.body.state, 'read', '已读不得降级为已签收');
      const tail = await api(listPath + '&since=' + rows.at(-1).seq);
      assert.deepEqual(tail.body.rows, [], '游标之后无新行（断线补缺对账）');
    });

    await step('追问 follow_up 链', async () => {
      const state = await api('/api/state');
      const dm = state.body.rooms.find(r => r.kind === 'dm' && r.members[0] === 'chief')?.id;
      ok(dm, '应存在胖蹲私聊');
      const ask = async text => api('/api/rooms/' + encodeURIComponent(dm) + '/messages', { body: { text, botId: 'chief', requestId: randomUUID() } });
      const m1 = await ask('第一问：请记录要点');
      ok(m1.status === 202, '首问应 202，实际 ' + m1.status);
      await stream.waitFor(x => x.topic === 'task.state' && x.payload.state === 'completed' && x.payload.taskId === m1.body.id, '首问完成');
      const m2 = await ask('追问：请补充细节');
      ok(m2.status === 202, '追问应 202，实际 ' + m2.status);
      await stream.waitFor(x => x.topic === 'task.state' && x.payload.state === 'completed' && x.payload.taskId === m2.body.id, '追问完成');
      const db = new DatabaseSync(join(dataDir, LEDGER_FILE), { readOnly: true, timeout: 5000 });
      try {
        const link = db.prepare("SELECT to_id FROM ticket_links WHERE from_id=? AND relation='followup'").get(m2.body.id);
        ok(link?.to_id === m1.body.id, '追问工单应链到同房上一张已完成工单');
      } finally { db.close(); }
      const room = await api('/api/rooms/' + encodeURIComponent(dm));
      const reply = room.body.messages.find(x => x.taskId === m1.body.id && x.role === 'assistant');
      ok(reply?.text?.includes('合成验收，未调用真实模型'), '私聊应收到合成模式回执');
    });

    await step('例程 API 建/停', async () => {
      const made = await api('/api/routines', { body: { requestId: 'smoke-routine:' + randomUUID(), botId: 'chief', title: '冒烟例程', goal: '合成例行差事', intervalMinutes: 15 } });
      ok(made.status === 201, '建例程应 201，实际 ' + made.status);
      ok(made.body.id && made.body.enabled === false && made.body.intervalMinutes === 15, '新建例程默认暂停');
      const on = await api('/api/routines/' + made.body.id + '/enabled', { body: { enabled: true, confirmed: true } });
      ok(on.status === 200 && on.body.enabled === true, '开启例程应生效');
      const off = await api('/api/routines/' + made.body.id + '/enabled', { body: { enabled: false } });
      ok(off.status === 200 && off.body.enabled === false, '停例程应生效');
      const list = await api('/api/routines');
      ok(list.body.routines.some(r => r.id === made.body.id), '例程清单应含新建例程');
    });

    await step('/api/metrics 非空', async () => {
      const metrics = await api('/api/metrics');
      ok(metrics.status === 200, 'metrics 应 200，实际 ' + metrics.status);
      ok(Array.isArray(metrics.body?.bots) && metrics.body.bots.length >= 1, 'metrics.bots 应非空');
      ok(metrics.body.bots.some(b => (b.elapsedMs?.toolResults ?? 0) >= 1), '已批工具调用应有 tool.result 计数');
      ok(metrics.body.chat?.total >= 4 && (metrics.body.chat?.byState?.completed ?? 0) >= 4, '聊天工单账应非空且含已完成');
    });

    await step('快照脚本干跑：运行中拒绝零写入；停机后备份到冒烟临时目录', async () => {
      const cli = fileURLToPath(new URL('../scripts/crewbot-snapshot.mjs', import.meta.url));
      const refusedDest = join(snapRoot, 'refused-while-live');
      const refused = spawnSync(process.execPath, [cli, 'backup', dataDir, refusedDest, '--confirm-server-stopped'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
      ok(refused.status !== 0, '运行中实例的快照应被拒绝，实际退出码 ' + refused.status);
      ok(!existsSync(refusedDest), '被拒快照不得创建目标目录（零写入干跑）');
      stream.close();
      stream = null;
      await server.close();
      server = null;
      const dest = join(snapRoot, 'backup-after-stop');
      const backup = spawnSync(process.execPath, [cli, 'backup', dataDir, dest, '--confirm-server-stopped'], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
      ok(backup.status === 0, '干净停机后备份应成功，stderr：' + (backup.stderr ?? '').slice(-300));
      const printed = JSON.parse((backup.stdout ?? '').trim().split('\n').at(-1));
      ok(printed.verifiedEntries > 0, '备份应核验到实例条目');
      const manifest = JSON.parse(await readFile(join(dest, 'CREWBOT-SNAPSHOT.json'), 'utf8'));
      assert.equal(manifest.format, 'crewbot-instance-v1', '快照清单格式');
      const paths = manifest.files.map(f => f.path);
      ok(paths.includes(LEDGER_FILE), '快照应含账本 ' + LEDGER_FILE);
      ok(paths.includes('crewbot-bots.json'), '快照应含岗位盘点');
      ok(paths.some(p => p.startsWith('crewbot-workspaces/')), '快照应含岗位工作区子树');
      ok(paths.includes('crewbot-workspaces/chief/' + ctx.artifact.path), '快照应含已批产物文件');
    });
  } finally {
    try { stream?.close(); } catch {}
    try { if (server) await server.close(); } catch {}
    for (const dir of [dataDir, snapRoot]) {
      try { if (dir) await rm(dir, { recursive: true, force: true }); } catch {}
    }
  }

  console.table(checks.map((c, i) => ({ '#': i + 1, 检查项: c.name, 结果: c.ok ? 'PASS' : 'FAIL', 耗时ms: c.ms, 说明: c.detail })));
  const passed = checks.length - failed;
  console.log('HTTP 冒烟：' + passed + '/' + checks.length + ' 通过' + (failed ? '；失败 ' + failed + ' 项' : ''));
  if (failed) process.exitCode = 1;
}

await main();
