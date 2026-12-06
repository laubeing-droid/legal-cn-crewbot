// CrewBot 的 DSH 组件（Cordis 形态）：把工单引擎/审批/岗位挂进 DSH 宿主。
//
// 独立模式（node src/cli.mjs，自带 HTTP）不经过本文件——那是开发与测试形态；
// 插件模式由宿主（Juscite runtime / 任何 DSH 宿主）按 cordis.patch.yml 调 apply(ctx, config)。
//
// 注入面（对齐 juscite 插件惯例，参考 plugins/dsh-engine/workspace/index.js）：
//   tools      —— 模型可调工具注册（ctx.tools.register(defineTool(...))，EXACT-NAME 出线）
//   connection —— HTTP 面挂载（ctx.connection.fetch.register，same-origin 挂宿主 web server）
//
// 数据与安全边界：
//   - 工单/审批/记忆引擎自带 SQLite（node:sqlite），落 config.dataDir（缺省 $HOME/crewbot-dsh-data）；
//   - 岗位名单来自 config.bots（结构同 roster，经 validateBots 校验）；
//   - 模型通道：岗位 keyEnv/baseUrl 照旧（api 走 runApi 流式，dsh 走 runDsh，synthetic 走合成）；
//   - 工具白名单照旧按岗位 tools 勾选；审批闸/auto_run 语义与独立模式一致；
//   - 语音通话在插件模式暂缓（宿主 HTTP 缝无 WS upgrade；待宿主支持后立票，见
//     docs/internal/插件化方案-CrewBot到Juscite.md 决策点 4）。
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { openLedger } from './ledger.mjs';
import { openEvents } from './events.mjs';
import { createCore } from './core.mjs';
import { openCrew } from './crew/runtime.mjs';
import { nextModel } from './crew/model.mjs';
import { useTool } from './crew/workspace.mjs';
import { webFetch, webSearch } from './crew/webtools.mjs';
import { runCommand } from './crew/command.mjs';
import { webhookPost } from './crew/outbound.mjs';
import { mcpCall } from './crew/mcp.mjs';
import { browserAction } from './crew/browser.mjs';
import { validateBots } from './server.mjs';

/** 稳定 Cordis 插件名；与 cordis.patch.yml 的行 id 对应。 */
export const name = 'crewbot';

/** 本组件需要的宿主服务。 */
export const inject = ['tools', 'connection'];

export async function apply(ctx, config = {}) {
  const dataDir = config.dataDir || join(homedir(), 'crewbot-dsh-data');
  mkdirSync(join(dataDir, 'crewbot-workspaces'), { recursive: true, mode: 0o700 });
  const dbPath = await openLedger({ dataDir });
  const bus = openEvents({ dbPath });
  const emit = (topic, payload) => bus.emit(topic, payload);

  // 岗位：config.bots（宿主 patch/页面下发）或 config.botsFile（roster 文件路径），经 validateBots 校验。
  let clean = config.bots;
  if (!Array.isArray(clean) || clean.length === 0) {
    const botsFile = config.botsFile || process.env.PANGDUN_BOTS;
    if (!botsFile) throw Error('缺少岗位配置：请在组件 config.bots 提供岗位名单，或设 config.botsFile / PANGDUN_BOTS 指向 roster 文件');
    clean = validateBots(JSON.parse((await readFile(botsFile, 'utf8')).replace(/^\uFEFF/, '')), config.synthetic === true);
  }

  // 模型通道：与 server.mjs 的 dispatch 同口径——api→runApi 流式；dsh→runDsh；synthetic→合成文案。
  const dispatchModel = async (input) => {
    if (input.bot.backend === 'api') return runApi({ ...input,
      onPhase: (phase) => emit('task.phase', { taskId: input.taskId, roomId: input.roomId, botId: input.botId, phase }),
      onDelta: (delta) => emit('task.delta', { taskId: input.taskId, roomId: input.roomId, botId: input.botId, delta }) });
    if (input.bot.backend === 'dsh') {
      const { runDsh } = await import('./dsh.mjs');
      return runDsh(input);
    }
    await new Promise((ok) => setTimeout(ok, 600));
    return { text: '【合成验收，未调用真实模型】' + input.bot.name + '已收到交办。' };
  };

  // 工具面：文件类走 useTool；命令/外发/MCP/浏览器按岗位白名单由组件分发（与 server 同口径）。
  const dispatchTool = async (params) => {
    const { call } = params;
    const bot = clean.find((b) => b.id === params.botId);
    switch (call.name) {
      case 'read_file': case 'create_file': case 'edit_file': case 'delete_file': return useTool(params);
      case 'web_fetch': return webFetch(params);
      case 'web_search': return webSearch(params);
      case 'run_command': return runCommand({ ...params, bot });
      case 'webhook_post': return webhookPost({ ...params, bot });
      case 'mcp_call': return mcpCall({ ...params, bot });
      case 'browser_open': case 'browser_read': case 'browser_click': case 'browser_fill': case 'browser_submit': return browserAction({ ...params, bot });
      default: throw Error('此工具未开放');
    }
  };

  const core = createCore({ dbPath, bots: clean, emit, run: (input) => dispatchModel(input) });
  const crew = openCrew({ dbPath, root: join(dataDir, 'crewbot-workspaces'), bots: clean,
    model: (turn) => dispatchModel(turn), tool: dispatchTool, emit: bus.emit });

  // —— 模型可调工具出线（EXACT-NAME）：Juscite 的任何 Agent 对话里即可交办/查 CrewBot ——
  // defineTool 来自宿主生态（@deepseek-ai/dsh-tools）；独立/测试环境无宿主包时退化为普通对象注册。
  let defineTool = (tool) => tool;
  try { ({ defineTool } = await import('@deepseek-ai/dsh-tools')); } catch { /* 独立/测试环境：直接用对象 */ }

  ctx.tools.register(defineTool({
    name: 'crewbot_assign',
    description: '向 CrewBot 团队交办一个任务（自然语言目标）。走完整管线：理解、执行、回执；需要审批的动作照走审批闸。',
    parameters: {
      goal: { type: 'string', required: true, description: '任务目标（自然语言）。' },
      botId: { type: 'string', description: '接活的岗位 id，缺省默认接话岗位。' },
      requestId: { type: 'string', description: '幂等编号：同编号同内容重发不重复执行。' },
    },
    output: { schema: { type: 'object', additionalProperties: false, properties: {
      ticketId: { type: 'string', required: true }, state: { type: 'string', required: true } } } },
    async execute(args) {
      const goal = String(args.goal ?? '');
      if (!goal.trim()) throw Error('交办目标（goal）不能为空');
      const botId = args.bot_id ?? args.botId ?? clean.find((b) => b.primary === true)?.id ?? clean[0]?.id;
      const j = crew.submit({ botId, goal, requestId: args.requestId || ('dsh-' + randomUUID()) });
      return { ticketId: j.id, state: j.state };
    },
    presentCall: () => ({ card: 'generic', title: 'CrewBot 交办', kind: 'action' }),
  }));

  ctx.tools.register(defineTool({
    name: 'crewbot_ticket_status',
    description: '查询 CrewBot 工单的当前状态与最近错误。用户问「那个任务怎么样了」时使用。',
    parameters: { ticketId: { type: 'string', required: true, description: '工单编号。' } },
    output: { schema: { type: 'object', additionalProperties: false, properties: {
      ticketId: { type: 'string', required: true }, state: { type: 'string', required: true },
      blockReason: { type: 'string' }, error: { type: 'string' } } } },
    async execute(args) {
      const r = crew.get(String(args.ticketId));
      if (!r) throw Error('找不到工单：' + args.ticketId);
      return { ticketId: r.id, state: r.state, blockReason: r.block_reason ?? null, error: r.error ?? null };
    },
    presentCall: () => ({ card: 'generic', title: 'CrewBot 进度', kind: 'read' }),
  }));

  // —— HTTP 面挂宿主（same-origin）：/api/crewbot/* ——
  const json = (value, status = 200) => new Response(JSON.stringify(value), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

  const apiRoute = (path, methods, handler) => ctx.effect(() => ctx.connection.fetch.register({
    path: `/api/crewbot${path}`, methods, fetch: async (request) => {
      try { return await handler(request); }
      catch (error) { const status = Number(error?.status) || 400; return json({ error: error instanceof Error ? error.message : String(error) }, status); }
    },
  }), `crewbot: /api/crewbot${path}`);

  apiRoute('/state', ['GET'], async () => json({
    ok: true, bots: clean, tickets: crew.recent(),
  }));
  apiRoute('/tickets', ['GET', 'POST'], async (request) => {
    if (request.method === 'GET') return json({ ok: true, tickets: crew.recent() });
    const body = await request.json();
    const j = crew.submit({ botId: body.botId ?? clean.find((b) => b.primary === true)?.id, goal: String(body.goal ?? body.text ?? ''), requestId: body.requestId || ('crewbot-' + randomUUID()) });
    return json({ ok: true, ticketId: j.id, state: j.state }, 202);
  });
  apiRoute('/ticket/:id', ['GET'], async (request, params) => {
    const r = crew.get(decodeURIComponent(params.id));
    return r ? json({ ok: true, ...r }) : json({ error: '找不到工单' }, 404);
  });

  // 收口：引擎/事件总线/账本各有连接，全关（宿主卸载或 close 时调用）。
  return { core, crew, close: async () => {
    crew?.close?.(); bus?.close?.(); await core?.close?.();
  } };
}
