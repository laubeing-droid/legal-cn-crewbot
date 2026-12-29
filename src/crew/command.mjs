import { stopIsolated } from './local-exec.mjs';
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

// Linux 复用 local-exec 的 bwrap 沙箱；Windows 没有等价沙箱，
// 因此 run_command 在两个平台都归类 command=never_auto：
// 只能逐次审批、有超时与输出上限、环境变量脱密钥后传入。
export const BWRAP = '/usr/bin/bwrap';
const LIMIT_OUT = 64 * 1024;
const TIMEOUT = 20_000;
const TEMPLATE_LIMIT = 20;

export function commandTemplates(bot) {
  const list = bot?.commands;
  if (!Array.isArray(list) || list.length > TEMPLATE_LIMIT || list.some(t => typeof t !== 'string' || !t.trim() || t.length > 200)) {
    throw Error('此 Bot 未配置有效的命令模板白名单，命令未执行。');
  }
  return list;
}

function resolveTemplate(templates, command) {
  const hit = templates.find(t => {
    if (!t.includes('{arg}')) return t === command;
    const [head, tail] = t.split('{arg}');
    return command.length >= head.length + tail.length && command.startsWith(head) && command.endsWith(tail) &&
      !command.slice(head.length, command.length - tail.length).includes('{arg}');
  });
  if (!hit) throw Error('命令不在本 Bot 的模板白名单内，未执行。');
  if (hit.includes('{arg}')) {
    const [head, tail] = hit.split('{arg}');
    const argument = command.slice(head.length, command.length - tail.length);
    // 替换值带引号交给 argv 切分器：含空格的参数保持一个整体。
    return hit.replace('{arg}', JSON.stringify(argument));
  }
  return hit;
}

// 脱密钥：只传 PATH/HOME/LANG 与不含敏感词的环境变量。
function sanitizedEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || value.length > 4096) continue;
    if (/key|secret|token|passwd|password|credential/i.test(key)) continue;
    if (['PATH', 'HOME', 'LANG', 'TMPDIR', 'TEMP', 'TMP'].includes(key)) out[key] = value;
  }
  out.LANG ??= 'C.UTF-8';
  return out;
}

export async function runCommand({ bot, call, env = process.env, timeoutMs = TIMEOUT } = {}) {
  const raw = commandTemplates(bot);
  const rendered = resolveTemplate(raw, call.args.command);
  const parts = rendered.match(/(?:[^\s"]+|"[^"]*")+/g).map(s => s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);
  const [file, ...args] = parts;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(file) || isAbsolute(file)) {
    throw Error('命令必须是白名单模板里的可执行名，未执行。');
  }
  const safe = sanitizedEnv(env);
  if (process.platform === 'linux') {
    if (!(await stat(BWRAP).catch(() => null))?.isFile()) throw Error('缺少 bwrap，未执行本机命令。');
    // 只挂载系统运行库和当前 Node。禁止从请求者的 PATH 或仓库加载同名程序。
    const cmd = file === 'node' ? '/runtime/node' : '/usr/bin/' + file;
    const flags = ['--unshare-user','--unshare-net','--unshare-pid','--unshare-uts','--unshare-ipc',
      '--die-with-parent','--new-session','--cap-drop','ALL','--ro-bind','/usr','/usr',
      '--ro-bind-try','/lib','/lib','--ro-bind-try','/lib64','/lib64',
      '--ro-bind',process.execPath,'/runtime/node','--proc','/proc','--dev','/dev','--tmpfs','/tmp','--chdir','/tmp'];
    return execute(BWRAP, [...flags,'--',cmd,...args], timeoutMs,
      {PATH:'/runtime:/usr/bin',HOME:'/tmp',LANG:safe.LANG});
  }
  return execute(file, args, timeoutMs, safe);
}

function execute(file, args, timeoutMs, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: file === BWRAP, shell: false, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; let errChunks = []; let bytes = 0; let settled = false;
    const timer = setTimeout(() => { stopIsolated(child); }, timeoutMs).unref();
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    child.stdout.on('data', b => { bytes += b.length; if (bytes <= LIMIT_OUT) chunks.push(b); else stopIsolated(child); });
    child.stderr.on('data', b => { bytes += b.length; if (bytes <= LIMIT_OUT) errChunks.push(b); else stopIsolated(child); });
    child.on('error', e => finish(Object.assign(new Error('命令未能启动：' + e.code), { code: 'COMMAND_SPAWN' })));
    child.on('close', code => {
      const out = Buffer.concat(chunks).toString('utf8').slice(0, LIMIT_OUT);
      const err = Buffer.concat(errChunks).toString('utf8').slice(0, LIMIT_OUT);
      finish(undefined, { command: args.join(' '), exitCode: code, truncated: bytes > LIMIT_OUT, stdout: out, stderr: err });
    });
  });
}
