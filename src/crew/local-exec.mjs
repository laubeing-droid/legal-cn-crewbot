import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as F } from 'node:fs';
import { lstat, open, opendir, readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const BWRAP = '/usr/bin/bwrap';
const LIMIT_FILE = 256 * 1024;
const LIMIT_RESULT = 48 * 1024;
const LIMIT_SCAN = 512;
const LIMIT_LIST = 120;
const LIMIT_LINES = 200;
const EXTENSIONS = new Set('txt md json jsonl csv tsv yaml yml toml xml html css js mjs cjs ts tsx jsx py rs go java sh ps1 sql ini log'.split(' '));
const SECRET = /(?:^|[._ -])(?:env|secrets?|credentials?|tokens?|passwords?|passwd|api[._ -]?key|id_rsa|id_ed25519|private[._ -]?key)(?:$|[._ -])/iu;
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu;
const ACTIONS = new Set(['list','stat','sha256','read_text']);
const DIR_FLAGS = F.O_RDONLY | (F.O_NOFOLLOW ?? 0) | (F.O_DIRECTORY ?? 0) | (F.O_NONBLOCK ?? 0);
const FILE_FLAGS = F.O_RDONLY | (F.O_NOFOLLOW ?? 0) | (F.O_NONBLOCK ?? 0);

export class LocalToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LocalToolError';
    this.code = code;
  }
}
const err = {
  BAD_INPUT: '参数不属于已开放的只读操作。',
  BAD_ROOT: '缺少可信、非重定向的指定工作目录。',
  UNSUPPORTED: '本机没有已支持的只读隔离运行器，操作未执行。',
  BOUNDARY: '隔离未通过自检，操作未执行。',
  PATH_REJECTED: '目标不是工作区内可读的普通路径。',
  TOO_LARGE: '文件或结果超过只读工具上限。',
  NOT_UTF8: '该文件不是有效的 UTF-8 文本。',
  INTERRUPTED: '只读任务已中止。',
  TIMEOUT: '只读任务超时并已停止。',
};
const error = (code) => new LocalToolError(code, err[code]);
const pathField = { type: 'string', maxLength: 240 };
const integerLine = { type: 'integer', minimum: 1, maximum: LIMIT_FILE + 1 };
const schema = (properties, required = ['path']) => ({ type: 'object', properties, required, additionalProperties: false });

export const localToolDefinitions = [
  { name: 'list', description: '列出工作区一层中的普通目录和可读文本', parameters: schema({path:pathField},[]) },
  { name: 'stat', description: '查看普通文本大小', parameters: schema({path:pathField}) },
  { name: 'sha256', description: '计算工作区内普通文本的 SHA-256', parameters: schema({path:pathField}) },
  { name: 'read_text', description: '读取工作区 UTF-8 文本的有限页段', parameters: schema({path:pathField,startLine:integerLine,endLine:integerLine}) },
];

function allowedSegment(part) {
  return part.length <= 64 && /^[-\p{L}\p{N}_][-\p{L}\p{N}_. ]*$/u.test(part) &&
    !/[ .]$/u.test(part) && !RESERVED.test(part) && !SECRET.test(part) &&
    !['node_modules','vendor'].includes(part.toLowerCase());
}

function validate(action, args) {
  if (!ACTIONS.has(action) || !args || typeof args !== 'object' || Array.isArray(args)) throw error('BAD_INPUT');
  const keys = Object.keys(args);
  const allowable = action === 'read_text' ? ['path','startLine','endLine'] : ['path'];
  if (keys.some((key) => !allowable.includes(key))) throw error('BAD_INPUT');
  const input = Object.hasOwn(args,'path') ? args.path : action === 'list' ? '' : null;
  if (typeof input !== 'string' || input.length > 240) throw error('BAD_INPUT');
  const parts = !input && action === 'list' ? [] : input.split('/');
  if (parts.length > 12 || parts.some((part) => !allowedSegment(part))) throw error('PATH_REJECTED');
  if (action === 'read_text') {
    const startLine = Object.hasOwn(args,'startLine') ? args.startLine : 1;
    const endLine = Object.hasOwn(args,'endLine') ? args.endLine : startLine + LIMIT_LINES - 1;
    if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 ||
        endLine < startLine || endLine > LIMIT_FILE + 1 || endLine - startLine >= LIMIT_LINES) throw error('BAD_INPUT');
    return { action, args:{path:input,startLine,endLine}, parts };
  }
  return { action, args:{path:input}, parts };
}

function eligibleFile(file) {
  const i = file.lastIndexOf('.');
  return i > 0 && EXTENSIONS.has(file.slice(i + 1).toLowerCase());
}

// Linux x86_64 sock_filter, exact AUDIT_ARCH_X86_64; mismatch and x32
// are denied. Child gets only stdio pipes and a mounted directory, never
// a socket. Block all networking syscalls, io_uring, and FD import/mutation
// mechanisms that could obtain external kernel objects.
function socketDenyFilter() {
  const denied = [
    41,42,43,44,45,46,47,48,49,50,53,54, // allow passive introspection of inherited stdio
    101,248,249,250,288,299,307,321, // ptrace, keyring, accept4, mmsg, bpf
    425,426,427,438, // io_uring and pidfd_getfd
  ];
  const HARD_FAIL = 0x80000000;
  const EPERM = 0x00050001;
  const ALLOW = 0x7fff0000;
  const insns = [
    [0x20,0,0,4],                   // A = seccomp_data.arch
    [0x15,1,0,0xc000003e],          // accept only x86_64 architecture
    [0x06,0,0,HARD_FAIL],
    [0x20,0,0,0],                   // A = seccomp_data.nr
    [0x45,0,1,0x40000000],          // deny x32 calling convention
    [0x06,0,0,EPERM],
  ];
  for (const syscall of denied) insns.push([0x15,0,1,syscall],[0x06,0,0,EPERM]);
  insns.push([0x06,0,0,ALLOW]);
  const raw = Buffer.alloc(insns.length * 8);
  for (const [i,[code,jt,jf,k]] of insns.entries()) {
    raw.writeUInt16LE(code,i*8); raw[i*8+2]=jt; raw[i*8+3]=jf; raw.writeUInt32LE(k,i*8+4);
  }
  return raw;
}

async function trustRoot(root) {
  if (typeof root !== 'string' || !isAbsolute(root) || resolve(root) === parse(root).root) throw error('BAD_ROOT');
  try {
    const checked = resolve(root);
    if (await realpath(checked) !== checked || !(await lstat(checked)).isDirectory()) throw error('BAD_ROOT');
    const handle = await open(checked, DIR_FLAGS);
    if (!(await handle.stat()).isDirectory()) {
      await handle.close();
      throw error('BAD_ROOT');
    }
    return handle;
  } catch { throw error('BAD_ROOT'); }
}

// In the interval between fork and --die-with-parent setup, a bwrap
// helper can outlive the wrapper and hold all the stdio pipes open.
// Only address an owned, detached group while the leader is still alive.
export function stopIsolated(child, signal='SIGKILL') {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === 'linux' && child.spawnfile === BWRAP) {
    try { process.kill(-child.pid, signal); return; }
    catch (e) { if (e.code === 'ESRCH') return; }
  }
  child.kill(signal);
}

function invoke(handle, task, signal, timeoutMs) {
  return new Promise((resolveCall, reject) => {
    if (signal?.aborted) return reject(error('INTERRUPTED'));
    const flags = [
      '--unshare-user','--unshare-pid','--unshare-ipc','--unshare-uts',
      '--die-with-parent','--new-session','--cap-drop','ALL','--seccomp','3',
      '--ro-bind','/usr','/usr','--ro-bind-try','/lib','/lib','--ro-bind-try','/lib64','/lib64',
      '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--ro-bind-fd','4','/work',
      '--ro-bind',process.execPath,'/runtime/node',
      '--ro-bind',SELF,'/runtime/worker.mjs','--chdir','/work',
      '/runtime/node','/runtime/worker.mjs','--crew-local-worker',
    ];
    const child = spawn(BWRAP,flags,{detached:true,env:{LANG:'C.UTF-8',HOME:'/nonexistent'},shell:false,stdio:['pipe','pipe','pipe','pipe',handle.fd]});
    let cause;
    let bytes=0;
    const chunks=[];
    function terminate(code) {
      if (cause) return;
      cause=error(code);
      stopIsolated(child);
    }
    const onAbort=()=>terminate('INTERRUPTED');
    signal?.addEventListener('abort',onAbort,{once:true});
    if (signal?.aborted) onAbort();
    const timer=setTimeout(()=>terminate('TIMEOUT'),timeoutMs).unref();
    child.stdout.on('data',(buffer)=>{
      if (cause) return;
      bytes+=buffer.length;
      if (bytes>LIMIT_RESULT+1024) return terminate('TOO_LARGE');
      chunks.push(buffer);
    });
    child.stderr.resume(); // Never print mount paths or child-controlled diagnostics.
    child.stdin.on('error',()=>{});
    child.stdio[3].on('error',()=>{});
    child.on('error',()=>{cause??=error('BOUNDARY');});
    child.on('close',(code)=>{
      clearTimeout(timer);
      signal?.removeEventListener('abort',onAbort);
      if (cause) return reject(cause);
      if (code!==0) return reject(error('BOUNDARY'));
      try {
        const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (result.ok === true && Object.hasOwn(result,'value')) return resolveCall(result.value);
        if (result.ok === false && Object.hasOwn(err,result.code)) return reject(error(result.code));
      } catch {}
      return reject(error('BOUNDARY'));
    });
    child.stdio[3].end(socketDenyFilter());
    child.stdin.end(JSON.stringify(task));
  });
}

async function run({ root, action, args={}, signal, timeoutMs=5000 }, probe=false) {
  const normalized = probe ? {action:'__isolation_probe',args:{}} : validate(action,args);
  if (process.platform!=='linux' || process.arch!=='x64') throw error('UNSUPPORTED');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>20_000) throw error('BAD_INPUT');
  if (signal?.aborted) throw error('INTERRUPTED');
  try { if (!(await stat(BWRAP)).isFile()) throw Error(); }
  catch { throw error('UNSUPPORTED'); }
  const handle=await trustRoot(root);
  try { return await invoke(handle,{action:normalized.action,args:normalized.args},signal,timeoutMs); }
  finally { await handle.close(); }
}

/** Root must come from trusted application settings, not a chat/model proposal. */
export async function runLocalTool(input) { return run(input); }

/** Operator diagnostic; not a model-facing action. */
export async function checkLocalIsolation(input) { return run(input,true); }

const fdPath = (handle, name='') => '/proc/self/fd/' + handle.fd + (name ? '/' + name : '');

async function descend(parts, isDir) {
  let current=await open('/work',DIR_FLAGS);
  try {
    for (const [index,part] of parts.entries()) {
      const name = fdPath(current,part);
      const wantDirectory = isDir || index < parts.length-1;
      let observed;
      if (!wantDirectory) {
        observed=await lstat(name);
        if (!observed.isFile() || observed.nlink!==1) throw error('PATH_REJECTED');
      }
      const next=await open(name,wantDirectory ? DIR_FLAGS : FILE_FLAGS);
      try {
        if (observed) {
          const actual=await next.stat();
          if (!actual.isFile() || actual.nlink!==1 || actual.dev!==observed.dev || actual.ino!==observed.ino) {
            throw error('PATH_REJECTED');
          }
        }
        await current.close();
        current=next;
      } catch (e) {
        await next.close().catch(()=>{});
        throw e;
      }
    }
    return current;
  } catch(err) {
    await current.close().catch(()=>{});
    throw err;
  }
}

async function list(parts, relativePath) {
  const handle=await descend(parts,true);
  try {
    const dir=await opendir(fdPath(handle));
    const entries=[];
    let scanned=0, truncated=false;
    for await (const entry of dir) {
      scanned++;
      if (scanned>LIMIT_SCAN || entries.length>=LIMIT_LIST) {
        truncated=true;
        break;
      }
      if (!allowedSegment(entry.name)) continue;
      if (entry.isDirectory()) entries.push({name:entry.name,kind:'directory'});
      if (entry.isFile() && eligibleFile(entry.name)) {
        // lstat is FD-relative and no links are followed.
        const st=await lstat(fdPath(handle,entry.name)).catch(()=>null);
        if (st?.isFile() && st.nlink===1) entries.push({name:entry.name,kind:'file',bytes:st.size});
      }
    }
    entries.sort((a,b)=>a.name.localeCompare(b.name,'und'));
    return {path:relativePath,entries,truncated};
  } finally { await handle.close(); }
}

async function file({action,args,parts}) {
  if (!eligibleFile(parts.at(-1))) throw error('PATH_REJECTED');
  const handle=await descend(parts,false);
  try {
    const st=await handle.stat();
    if (!st.isFile() || st.nlink!==1) throw error('PATH_REJECTED');
    if (st.size>LIMIT_FILE) throw error('TOO_LARGE');
    if (action==='stat') return {path:args.path,kind:'file',bytes:st.size};
    const buffer=Buffer.alloc(LIMIT_FILE+1);
    let total=0;
    while(total<buffer.length) {
      const {bytesRead}=await handle.read(buffer,total,buffer.length-total,total);
      if (!bytesRead) break;
      total+=bytesRead;
    }
    if (total>LIMIT_FILE) throw error('TOO_LARGE');
    const after=await handle.stat();
    if (after.nlink!==1 || after.size!==total || after.size!==st.size || after.mtimeMs!==st.mtimeMs ||
        after.ctimeMs!==st.ctimeMs) throw error('PATH_REJECTED');
    const raw=buffer.subarray(0,total);
    let text;
    try { text=new TextDecoder('utf-8',{fatal:true}).decode(raw); }
    catch { throw error('NOT_UTF8'); }
    if (text.includes('\0')) throw error('NOT_UTF8');
    const sha256=createHash('sha256').update(raw).digest('hex');
    if (action==='sha256') return {path:args.path,bytes:total,sha256};
    const lines=text.split(/\r?\n/u);
    let selected=lines.slice(args.startLine-1,args.endLine).join('\n'), truncated=false;
    const maxText=LIMIT_RESULT/2;
    if (Buffer.byteLength(selected)>maxText || JSON.stringify(selected).length>maxText) {
      selected=selected.slice(0,Math.floor(maxText/6));
      if (/[\uD800-\uDBFF]$/u.test(selected)) selected=selected.slice(0,-1);
      truncated=true;
    }
    return {path:args.path,bytes:total,sha256,totalLines:lines.length,fromLine:Math.min(lines.length+1,args.startLine),
      throughLine:Math.min(lines.length,args.endLine),text:selected,truncated};
  } finally { await handle.close(); }
}

async function isolated() {
  const { createSocket }=await import('node:dgram');
  const socketDenied=await new Promise((resolveDenied)=>{
    const socket=createSocket('udp4');
    socket.once('error', e=>{
      try { socket.close(); } catch {}
      resolveDenied(e?.code==='EPERM');
    });
    socket.once('listening',()=>{socket.close();resolveDenied(false);});
    // No outbound packet even if the isolation has failed. A denied bind
    // distinguishes kernel enforcement from DNS or an unavailable peer.
    socket.bind(0,'127.0.0.1');
  });
  const mounts=await readFile('/proc/self/mountinfo','utf8');
  const records=mounts.split('\n').map(line=>line.split(' '));
  const workspace=records.find(fields=>fields[4]==='/work');
  const nested=records.some(fields=>fields[4]?.startsWith('/work/'));
  return {socketDenied,readOnlyMount:!nested && workspace?.[5]?.split(',').includes('ro')===true};

}

async function worker() {
  try {
    let data='';
    process.stdin.setEncoding('utf8');
    for await(const chunk of process.stdin) {
      data+=chunk;
      if (data.length>8192) throw error('BAD_INPUT');
    }
    const {action,args}=JSON.parse(data);
    if (action==='__isolation_probe') {
      const result=await isolated();
      if (!result.socketDenied || !result.readOnlyMount) throw error('BOUNDARY');
      console.log(JSON.stringify({ok:true,value:result}));
      return;
    }
    // In-process proof for each execution: not just acceptance of CLI flags.
    const proof=await isolated();
    if (!proof.socketDenied || !proof.readOnlyMount) throw error('BOUNDARY');
    const normalized=validate(action,args);
    const result=action==='list' ? await list(normalized.parts,args.path) : await file(normalized);
    const envelope=JSON.stringify({ok:true,value:result});
    if (Buffer.byteLength(envelope)>LIMIT_RESULT) throw error('TOO_LARGE');
    console.log(envelope);
  } catch(e) {
    console.log(JSON.stringify({ok:false,code:e instanceof LocalToolError ? e.code : 'PATH_REJECTED'}));
  }
}

if(process.argv[1] && resolve(process.argv[1])===SELF && process.argv[2]==='--crew-local-worker') await worker();
