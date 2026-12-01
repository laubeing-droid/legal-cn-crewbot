import {lstat,realpath,readdir,open} from 'node:fs/promises';
import {constants as F} from 'node:fs';
import {join,relative,resolve,sep,extname} from 'node:path';
import {sha256} from './workspace.mjs';

const EXT=new Set(['.ts','.tsx','.js','.jsx','.mjs','.cjs','.json','.py','.rs','.md','.toml','.yaml','.yml']);
const SKIP=new Set(['.git','node_modules','target','.env','vendor']);
const maxFile=8*1024*1024;
const rootInside=(root,p)=>p===root||p.startsWith(root+sep);
async function secure(root,source){
 const parts=source===undefined||source===''?[]:source.split('/');
 if(parts.length>24||parts.some(x=>!x||x==='.'||x==='..'||x.includes('\\')||x.includes(':')||x.startsWith('.')||SKIP.has(x)))throw Error('path not admitted');
 let p=root;
 for(const x of parts){
  p=join(p,x);
  const s=await lstat(p);
  if(s.isSymbolicLink()||!rootInside(root,await realpath(p)))throw Error('path redirected');
 }
 return p;
}
async function inventory(root,start){
 const names=[]; const dirs=[start];let dropped=0,skippedDirectories=0;
 while(dirs.length&&names.length<350){
  const d=dirs.shift();
  const children=(await readdir(d,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name));
  for(const item of children){
   if(item.name.startsWith('.')||SKIP.has(item.name)||item.isSymbolicLink())continue;
   const p=join(d,item.name);
   if(item.isDirectory()){if(dirs.length<180)dirs.push(p);else skippedDirectories++;}
   else if(item.isFile()&&EXT.has(extname(p).toLowerCase())){
     if(names.length<350)names.push({path:relative(root,p).split(sep).join('/'),bytes:(await lstat(p)).size});
     else dropped++;
   }
  }
 }
 return {files:names,pathCountLowerBound:names.length+dropped,complete:!dirs.length&&!dropped&&!skippedDirectories,skippedDirectories,cap:350};
}
async function evidence(root,file){
 if(!EXT.has(extname(file).toLowerCase()))throw Error('no supported text file');
 const pre=await lstat(file);
 if(!pre.isFile()||pre.isSymbolicLink()||pre.nlink!==1||pre.size>maxFile)throw Error('not a supported source file');
 const f=await open(file,F.O_RDONLY|(F.O_NOFOLLOW||0)|(F.O_NONBLOCK||0));
 try{
  const actual=await f.stat();
  if(actual.dev!==pre.dev||actual.ino!==pre.ino||!actual.isFile()||actual.nlink!==1)throw Error('file changed');
  const chunks=[];let bytes=0;
  const buffer=Buffer.alloc(64*1024);
  for(;;){
   const {bytesRead}=await f.read(buffer,0,buffer.length,bytes);
   if(!bytesRead)break;
   bytes+=bytesRead;if(bytes>maxFile)throw Error('file grew too large');chunks.push(Buffer.from(buffer.subarray(0,bytesRead)));
  }
  const hash=sha256(Buffer.concat(chunks));
  const lines=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)).split(/\r?\n/);
  const clues=[];
  const pattern=/\b(?:import|export|require\s*\(|function\s+[\w$]+|class\s+[\w$]+|ipcMain\.(?:handle|on)|ipcRenderer\.(?:send|invoke)|new\s+BrowserWindow|child_process)\b/g;
  const linked=[];
  function getLinks(txt){const p=/(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|\bimport\s*)['"]((?:\.{1,2}\/)[^'"]{1,160})['"]/g;return txt.matchAll(p);}
  for(let n=0;n<lines.length&&clues.length<50;n++){
   const line=lines[n];
   pattern.lastIndex=0;
   for(const m of line.slice(0,65536).matchAll(pattern)){
    clues.push({kind:'SEEN',line:n+1,column:m.index+1,symbol:m[0].trim()});
    if(clues.length>=50)break;
   }
  }
  for(let i=0;i<Math.min(lines.length,200000)&&linked.length<40;i++){
   for(const m of getLinks(lines[i].slice(0,65536))){
    const p=resolve(file,'..',m[1]);
    if(!rootInside(root,p))continue;
    linked.push({kind:'INFERRED',line:i+1,target:relative(root,p).split(sep).join('/'),basis:'static relative import candidate; not runtime proof'});
    if(linked.length>=40)break;
   }
  }
  return {path:relative(root,file).split(sep).join('/'),sha256:hash,bytes,lineCount:lines.length,
   clues,linked,limits:['No runtime execution.','Lexical hints can include comments and strings; a bundled source can hide symbols and edges.','Dynamic calls and incomplete maps remain UNKNOWN.']};
 }finally{await f.close();}
}
export async function inspectTree({root,path='',action}){
 const s=await lstat(root);
 if(!s.isDirectory()||s.isSymbolicLink()||resolve(await realpath(root))!==resolve(root))throw Error('bad approved root');
 const target=await secure(root,path);
 if(action==='inventory')return {kind:'SEEN',...await inventory(root,target)};
 if(action==='file')return await evidence(root,target);
 throw Error('unknown analysis action');
}
if(process.argv[2]==='--stdin'){
 try{
  let raw='';
  for await(const chunk of process.stdin){raw+=chunk;if(raw.length>8192)throw Error('analysis input too large');}
  console.log(JSON.stringify(await inspectTree(JSON.parse(raw))));
 }catch{console.error('只读 Worker 未能确认路径、格式或内容；无运行文件。');process.exitCode=1;}
}
