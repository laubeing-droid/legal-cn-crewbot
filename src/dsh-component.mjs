// A single CrewBot service owns SQLite, subscriptions, permissions and the UI.
// The host adds model dispatch, DSH tools and authenticated owner routes.
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { startServer, validateBots } from './server.mjs';
import { nextModel } from './crew/model.mjs';
import { runApi } from './provider.mjs';

export const name = 'crewbot';
export const inject = ['tools', 'connection'];

const text = { type: 'string' };
const required = { ...text, required: true };
const delivery = {type:'boolean',required:true};
const output = properties => ({
  schema: { type:'object', additionalProperties:false, properties },
  render: (_, value) => [{type:'text', text: JSON.stringify(value)}],
});
const digest = input => createHash('sha256').update(input).digest('hex').slice(0, 32);
const scope = exec => 'dsh:' + digest(exec?.agent?.id ?? 'owner') + ':';
const json = (value, status=200) => Response.json(value,{status, headers:{'cache-control':'no-store'}});

// Only the authenticated owner of this DSH web profile can reach this page.
// The local credential is generated per plugin lifetime. Never put it in URLs,
// tool output, persistent DSH configuration or the process environment.
function landing(url, token) {
  const nonce = randomBytes(24).toString('base64url');
  return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>CrewBot · 我的团队</title>
    <style nonce="${nonce}">body{font:1rem/1.65 system-ui;color:#142451;background:#f4f6fc;margin:1rem}main{max-width:32rem;margin:8vh auto;background:white;border:1px solid #dbe2f5;border-radius:1rem;padding:1.5rem}input,a,button{font:inherit;padding:.65rem;border-radius:.6rem;max-width:100%;box-sizing:border-box;border:1px solid #7487bc}a,button{display:inline-block;cursor:pointer;text-decoration:none;background:#3654bf;color:white;margin-top:.5rem}</style>
    <main><h1>我的 CrewBot 团队</h1><p>在运行 DSH 的电脑上，复制本次访问口令，进入工作台。</p>
    <label>访问口令 <input type="password" readonly autocomplete="off" value="${token}"></label>
    <button type="button">复制口令</button>
    <p role="status">重启后口令更新。</p>
    <script nonce="${nonce}">
      document.querySelector('button').onclick=async()=>{
        const input=document.querySelector('input'), status=document.querySelector('[role=status]');
        try {await navigator.clipboard.writeText(input.value);status.textContent='已复制，请在工作台粘贴口令。';}
        catch {input.type='text';input.select();status.textContent='浏览器限制了复制。请按 Ctrl / Cmd + C 后再进入工作台。';input.onblur=()=>input.type='password';}
      };
    </script>
    <p><a href="${url}/" target="_blank" rel="noopener noreferrer">进入 CrewBot 工作台</a></p>
    <p>打开「工作」查看进度和审批。卸载插件会保留本机工作数据。</p></main></html>`, {
    headers:{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer',
      'content-security-policy':`default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`},
  });
}

export async function apply(ctx, config = {}, host = {}) {
  const dataDir = config.dataDir || process.env.CREWBOT_DSH_DATA ||
    join(process.env.DSH_HOME || homedir(), 'crewbot-dsh-data');
  const file = config.botsFile || process.env.PANGDUN_BOTS;
  const initial = config.bots ?? (file ? JSON.parse((await readFile(file,'utf8')).replace(/^\uFEFF/,'')) :
    [{id:'chief',name:'总管',role:'接收交办，核验结果，说明未完成的工作。',backend:'api',primary:true,tools:['read_file','create_file']}]);
  const bots = validateBots(initial, config.synthetic === true);
  const token = randomBytes(32).toString('base64url');
  async function run(input) {
    const { bot, items } = input;
    if (bot.backend === 'synthetic') {
      if (!config.synthetic) throw Error('未启用合成模式');
      return {text:'【合成验收，未调用真实模型】'+bot.name+'已收到交办。'};
    }
    if (bot.backend === 'api' && (bot.keyEnv || bot.baseUrl))
      return items ? nextModel(input) : runApi(input);
    if (!host.model) throw Error('此岗位需要 DSH 宿主模型。');
    return host.model(input);
  }
  const server = await startServer({dataDir, token, bots, run, crewModel:run, allowedOrigins:[], pushSealed:async()=>false});
  const {crew} = server;
  ctx.effect(() => server.close, 'crewbot: stop runtime');
  try {
    if (server.network) ctx.inject(['dshIm'], child=>child.effect(()=>server.network.attachIM(child.get('dshIm'))));
    const roster = async () => {
      const response = await fetch(server.url+'/api/bots',{headers:{Authorization:'Bearer '+token},redirect:'error'});
      if (!response.ok) throw Error('无法读取团队名册');
      return (await response.json()).bots;
    };
    const submit = async (args, exec) => {
      if (typeof args.goal!=='string' || !args.goal.trim()) throw Error('交办目标（goal）不能为空');
      const list = await roster();
      const botId = args.botId ?? args.bot_id ?? list.find(b=>b.primary)?.id ?? list[0].id;
      exec?.signal?.throwIfAborted();
      const requestId = scope(exec) + digest(args.requestId || exec?.callId || randomUUID());
      const job = crew.submit({botId, goal:args.goal, requestId, requireArtifact:args.requireArtifact});
      return {ticketId: job.id, state: job.state, requireArtifact:job.requireArtifact};
    };

    // Keep decisions from earlier policies, and let RC2 handle the approval
    // audit and fail-closed noninteractive policy for new delegations.
    ctx.on?.('tools/pre-execute', async (exec,next) => {
      const decision = await next();
      if (exec.name !== 'crewbot_assign' || decision.kind !== 'allow') return decision;
      return {kind:'ask',reason:'向 CrewBot 交办持久任务，可能调用模型并产生费用。'};
    }, {prepend:true});
    const register = tool => ctx.tools.register(host.defineTool ? host.defineTool(tool) : tool);
    register({
      name:'crewbot_assign', host:'independent',
      description:'将任务交给 CrewBot 岗位，并返回工单编号。交办后使用 crewbot_ticket_status 查看结果，勿重复提交。',
      parameters:{goal:required, botId:text, requestId:{...text, description:'同一会话内的重发须沿用原请求编号。'},
        requireArtifact:{type:'boolean',description:'要求交付文件时设为 true。须在本单成功新建或编辑并读回文件，只有文字回复不能完成。'}},
      output:output({ticketId:required,state:required,requireArtifact:delivery}),
      execute:submit,
      presentCall:()=>({card:'generic',title:'CrewBot 交办',kind:'action'}),
    });
    register({
      name:'crewbot_ticket_status', host:'independent',
      description:'查询本次 DSH 会话交办的 CrewBot 工单进度、阻塞原因和已完成的结果。verification 为 artifact_verified 才表示文件核验通过。',
      parameters:{ticketId:required},
      output:output({ticketId:required,state:required,requireArtifact:delivery,verification:required,blockReason:text,error:text,result:text}),
      isConcurrencySafe:()=>true,
      async execute({ticketId},exec) {
        const job = crew.get(ticketId);
        if (!job?.requestId.startsWith(scope(exec))) throw Error('找不到工单');
        return {ticketId:job.id, state:job.state, requireArtifact:job.requireArtifact, verification:job.verification.state,
          ...(job.blockReason && {blockReason:job.blockReason}),
          ...(job.error && {error:job.error}), ...(job.result && {result:job.result.slice(0,16000)})};
      },
      presentCall:()=>({card:'generic',title:'CrewBot 进度',kind:'read'}),
    });
    const route = (path,methods,handler) => ctx.effect(() => ctx.connection.fetch.register({
      path:'/api/crewbot/'+path, methods, requestBody:'buffered',
      async fetch(request) {
        try { return await handler(request); }
        catch (error) {
          const status = Number(error.status);
          return json({error:'请求失败，请核对岗位、工单编号和请求内容'}, status>=400&&status<500?status:400);
        }
      },
    }), 'crewbot: '+path);
    route('ui',['GET'],()=>landing(server.url,token));
    route('state',['GET'],async()=>json({ok:true,bots:(await roster()).map(({id,name,primary})=>({id,name,primary})),tickets:crew.recent()}));
    route('tickets',['GET','POST'],async request=>{
      if(request.method==='GET')return json({ok:true,tickets:crew.recent()});
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type')||'')) return json({error:'需要 JSON'},415);
      const raw=await request.text();
      if(Buffer.byteLength(raw)>65536)return json({error:'请求过大'},413);
      const body=JSON.parse(raw);
      return json({ok:true,...await submit({...body,goal:body.goal??body.text})},202);
    });
    // DSH fetch routes are exact. A ":id" suffix is not a path matcher.
    route('ticket',['GET'],request=>{
      const job=crew.get(new URL(request.url).searchParams.get('id'));
      return job?json({ok:true,...job}):json({error:'找不到工单'},404);
    });
    return server;
  } catch (error) {
    await server.close();
    throw error;
  }
}
