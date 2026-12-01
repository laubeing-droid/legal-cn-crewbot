import {constants as F} from 'node:fs';
import {mkdir,lstat,realpath,open,link,unlink} from 'node:fs/promises';
import {join,dirname,resolve,sep} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';

export const sha256=v=>createHash('sha256').update(v).digest('hex');
const MAX=65536;
export const toolDefinitions=[
 {name:'read_file',description:'读取当前 Bot 工作区已有的 UTF-8 文件',parameters:{type:'object',properties:{path:{type:'string'}},required:['path'],additionalProperties:false}},
 {name:'create_file',description:'在当前 Bot 工作区新建 UTF-8 文件。必须经本人审批，永不覆盖。',parameters:{type:'object',properties:{path:{type:'string'},content:{type:'string'}},required:['path','content'],additionalProperties:false}},
];
function relativePath(v){
 if(typeof v!=='string'||v.length>240||v.includes('\\'))throw Error('路径必须是工作区内的相对路径');
 const parts=v.split('/');
 if(parts.length>6||parts.some(p=>!p||p.length>64||!/^[-\p{L}\p{N}_][-\p{L}\p{N}_. ]*$/u.test(p)||/[ .]$/.test(p)||/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p)))throw Error('路径包含不允许的段');
 return parts;
}
export function describeCall(call){
 if(!call||typeof call.id!=='string'||!/^[a-zA-Z0-9_.:-]{1,200}$/.test(call.id))throw Error('缺少合法调用编号');
 if(!['read_file','create_file'].includes(call.name))throw Error('此工具未开放');
 const args=call.args;
 if(!args||typeof args!=='object'||Array.isArray(args))throw Error('工具参数无效');
 relativePath(args.path);
 const keys=Object.keys(args);
 if(call.name==='create_file'){
  if(keys.length!==2||typeof args.content!=='string'||Buffer.byteLength(args.content)>MAX)throw Error('写入内容或参数无效');
  return {decision:'require_approval',reason:'创建文件会改变工作区，须由当前用户确认实际路径和内容。',argHash:sha256(JSON.stringify({path:args.path,content:args.content}))};
 }
 if(keys.length!==1)throw Error('读取仅允许 path 参数');
 return {decision:'allow',reason:'仅读当前 Bot 工作区内的普通文件。',argHash:sha256(JSON.stringify({path:args.path}))};
}
async function ensureDirectory(name){
 try{await mkdir(name,{mode:0o700});}catch(e){if(e.code!=='EEXIST')throw e;}
 const s=await lstat(name);
 if(!s.isDirectory()||s.isSymbolicLink())throw Error('工作区经过了非普通目录');
}
async function rooted(root,botId,file){
 if(typeof botId!=='string'||!/^[a-z][a-z0-9_-]{0,39}$/.test(botId))throw Error('Bot 无效');
 root=await realpath(root);
 const home=join(root,botId);
 await ensureDirectory(home);
 if(resolve(await realpath(home))!==resolve(home))throw Error('工作区不可重定向');
 const parts=relativePath(file);
 let parent=home;
 for(const seg of parts.slice(0,-1)){
  parent=join(parent,seg);
  const s=await lstat(parent);
  if(!s.isDirectory()||s.isSymbolicLink()||resolve(await realpath(parent))!==resolve(parent))throw Error('路径不在普通工作区目录内');
 }
 const full=join(parent,parts.at(-1));
 if(!full.startsWith(home+sep))throw Error('范围外路径');
 return full;
}
async function readBounded(f){
 const before=await lstat(f);
 if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>MAX)throw Error('只允许读取 64 KiB 内、非链接的普通文件');
 const fd=await open(f,F.O_RDONLY|(F.O_NOFOLLOW??0)|(F.O_NONBLOCK??0));
 try {
   const opened=await fd.stat();
   if(!opened.isFile()||opened.dev!==before.dev||opened.ino!==before.ino||opened.nlink!==1)throw Error('文件已变化，未读取');
   const b=Buffer.alloc(MAX+1);
   let total=0;
   while(total<=MAX){
      const {bytesRead}=await fd.read(b,total,b.length-total,total);
      if(!bytesRead)break;
      total+=bytesRead;
      if(total>MAX)throw Error('文件过大，未读取');
   }
   return new TextDecoder('utf-8',{fatal:true}).decode(b.subarray(0,total));
 }finally{await fd.close();}
}
export async function useTool({root,botId,call,approvedHash}){
 const p=describeCall(call);
 if(p.decision==='require_approval'&&approvedHash!==p.argHash)throw Error('尚未批准这份输入');
 const f=await rooted(root,botId,call.args.path);
 if(call.name==='read_file'){
  const content=await readBounded(f);
  return {path:call.args.path,content,bytes:Buffer.byteLength(content),sha256:sha256(content)};
 }
 const {content}=call.args;
 const temp=join(dirname(f),'.crewbot-'+randomUUID());
 const handle=await open(temp,'wx',0o600);
 try {
  await handle.writeFile(content,'utf8');
  await handle.sync();
  await handle.close();
  try{await link(temp,f);}
  catch(e){if(e.code==='EEXIST')throw Error('目标已经存在，未覆盖；请查实上一次执行结果');throw e;}
  return {path:call.args.path,created:true,bytes:Buffer.byteLength(content),sha256:sha256(content)};
 }finally{
  await handle.close().catch(()=>{});
  await unlink(temp).catch(()=>{});
 }
}
