import {lstat,realpath,readdir,open} from 'node:fs/promises';
import {constants as F} from 'node:fs';
import {join,relative,resolve,sep,extname} from 'node:path';
import {sha256} from './workspace.mjs';

const EXT=new Set(['.ts','.tsx','.js','.jsx','.mjs','.cjs','.json','.py','.rs','.md','.toml','.yaml','.yml']);
// W6-E 魔数嗅探：扩展名仅作提示，判定一律以头部字节为准；识别不出按 UNKNOWN 报告，不冒充系统失败。
const BINS=new Set(['.png','.jpg','.jpeg','.gif','.pdf','.zip','.mp4','.m4v','.mov','.m4a','.wav','.rar','.webp','.mp3','.docx','.xlsx','.jar']);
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
async function headBytes(file,n){
 const f=await open(file,F.O_RDONLY|(F.O_NOFOLLOW||0)|(F.O_NONBLOCK||0));
 try{
  const b=Buffer.alloc(n);let total=0;
  while(total<n){const {bytesRead}=await f.read(b,total,n-total,total);if(!bytesRead)break;total+=bytesRead;}
  return b.subarray(0,total);
 }finally{await f.close();}
}
const hexOf=(b,a,z)=>[...b.subarray(a,Math.min(z,b.length))].map(x=>x.toString(16).padStart(2,'0')).join(' ');
function sniff(b,hint){
 const note=hint?'（扩展名 '+hint+' 仅作提示）':'';
 const tag=(s,a,z)=>b.length>=z&&b.toString('latin1',a,z)===s;
 const by=(...v)=>v.every((x,i)=>b[i]===x);
 if(by(0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a))return{value:'PNG',kind:'SEEN',basis:'头部魔数 '+hexOf(b,0,8)};
 if(by(0xff,0xd8,0xff))return{value:'JPEG',kind:'SEEN',basis:'头部魔数 '+hexOf(b,0,3)};
 if(tag('GIF87a',0,6)||tag('GIF89a',0,6))return{value:'GIF',kind:'SEEN',basis:'头部魔数 '+b.toString('latin1',0,6)};
 if(tag('%PDF-',0,5))return{value:'PDF',kind:'SEEN',basis:'头部魔数 %PDF-'};
 if(by(0x50,0x4b)&&(b[2]===3||b[2]===5||b[2]===7)&&(b[3]===4||b[3]===6||b[3]===8))return{value:'ZIP',kind:'SEEN',basis:'头部魔数 '+hexOf(b,0,4)+'（PK 家族按 ZIP 容器报告）'};
 if(tag('RIFF',0,4)&&tag('WAVE',8,12))return{value:'WAV',kind:'SEEN',basis:'RIFF 头 + WAVE 形式标识'};
 if(tag('RIFF',0,4))return{value:'UNKNOWN',kind:'UNKNOWN',basis:'RIFF 容器但非 WAVE 形式，未内置该形式解析'+note};
 if(tag('ftyp',4,8))return{value:'MP4',kind:'SEEN',basis:'ISO-BMFF ftyp 盒，品牌 '+(b.length>=12?b.toString('latin1',8,12):'缺失')};
 if(tag('Rar!',0,4)&&b.length>=7&&b[4]===0x1a&&b[5]===0x07)return{value:'RAR',kind:'SEEN',basis:'头部魔数 '+hexOf(b,0,7)};
 if(!b.length)return{value:'UNKNOWN',kind:'UNKNOWN',basis:'文件为空，无头部字节可辨'};
 return{value:'UNKNOWN',kind:'UNKNOWN',basis:'未识别出已知魔数'+note};
}
const fSeen=(name,value,basis)=>({name,value,kind:'SEEN',basis});
const fInferred=(name,value,basis)=>({name,value,kind:'INFERRED',basis});
const fUnknown=(name,basis)=>({name,value:null,kind:'UNKNOWN',basis});
function probePNG(b){
 if(b.length<24)return[fUnknown('width','IHDR 越出扫描窗口'),fUnknown('height','IHDR 越出扫描窗口')];
 if(b.toString('latin1',12,16)!=='IHDR')return[fUnknown('width','IHDR 盒不在固定偏移 0x000c'),fUnknown('height','IHDR 盒不在固定偏移 0x000c')];
 const w=b.readUInt32BE(16),h=b.readUInt32BE(20);
 return[w>0?fSeen('width',w,'IHDR 固定偏移 0x0010，大端 uint32'):fUnknown('width','IHDR 宽度非法（PNG 规定 ≥1）'),
  h>0?fSeen('height',h,'IHDR 固定偏移 0x0014，大端 uint32'):fUnknown('height','IHDR 高度非法（PNG 规定 ≥1）')];
}
function probeJPEG(b){
 let o=2,stop='SOS 前未找到 SOF 标记（窗口 '+b.length+' 字节）';
 while(o+4<=b.length){
  if(b[o]!==0xff)return[fUnknown('width','标记流错位 @0x'+o.toString(16)),fUnknown('height','标记流错位 @0x'+o.toString(16))];
  const m=b[o+1];
  if(m===0xff){o+=1;continue;}
  if(m===0xd8||m===0x01||(m>=0xd0&&m<=0xd9)){o+=2;continue;}
  const len=b.readUInt16BE(o+2);
  if(len<2)return[fUnknown('width','段长度非法 @0x'+o.toString(16)),fUnknown('height','段长度非法 @0x'+o.toString(16))];
  if(m>=0xc0&&m<=0xcf&&m!==0xc4&&m!==0xc8&&m!==0xcc){
   if(o+2+len>b.length)return[fUnknown('width','SOF 段越出扫描窗口'),fUnknown('height','SOF 段越出扫描窗口')];
   const h=b.readUInt16BE(o+5),w=b.readUInt16BE(o+7);
   return[w>0?fSeen('width',w,'SOF 段偏移 +7，大端 uint16'):fUnknown('width','SOF 宽度非法（须 ≥1）'),
    h>0?fSeen('height',h,'SOF 段偏移 +5，大端 uint16'):fUnknown('height','SOF 高度非法（须 ≥1）')];
  }
  if(m===0xda)break;
  o+=2+len;
 }
 return[fUnknown('width',stop),fUnknown('height',stop)];
}
function probeGIF(b){
 if(b.length<10)return[fUnknown('width','逻辑屏幕描述符越出扫描窗口'),fUnknown('height','逻辑屏幕描述符越出扫描窗口')];
 const w=b.readUInt16LE(6),h=b.readUInt16LE(8);
 return[w>0?fSeen('width',w,'逻辑屏幕描述符偏移 6，小端 uint16'):fUnknown('width','宽度非法（须 ≥1）'),
  h>0?fSeen('height',h,'逻辑屏幕描述符偏移 8，小端 uint16'):fUnknown('height','高度非法（须 ≥1）')];
}
function probeWAV(b){
 let fmt=null,dataSize=null,o=12;
 while(o+8<=b.length){
  const id=b.toString('latin1',o,o+4),size=b.readUInt32LE(o+4);
  if(id==='data')dataSize=(size===0||size===0xffffffff)?null:size;
  else if(id==='fmt '&&size>=16&&o+24<=b.length)fmt={channels:b.readUInt16LE(o+10),sampleRate:b.readUInt32LE(o+12),blockAlign:b.readUInt16LE(o+20),bits:b.readUInt16LE(o+22)};
  if(size===0xffffffff)break;
  o+=8+size+(size&1);
 }
 if(!fmt)return[fUnknown('sampleRate','扫描窗口内未找到合法 fmt 块'),fUnknown('channels','扫描窗口内未找到合法 fmt 块'),fUnknown('bitsPerSample','扫描窗口内未找到合法 fmt 块'),fUnknown('durationSeconds','缺 fmt 块，无法推算时长')];
 const fields=[fmt.sampleRate>0?fSeen('sampleRate',fmt.sampleRate,'fmt 体偏移 +4，小端 uint32'):fUnknown('sampleRate','fmt 采样率非法（须 ≥1）'),
  fmt.channels>0?fSeen('channels',fmt.channels,'fmt 体偏移 +2，小端 uint16'):fUnknown('channels','fmt 声道数非法（须 ≥1）'),
  fmt.bits>0?fSeen('bitsPerSample',fmt.bits,'fmt 体偏移 +14，小端 uint16'):fUnknown('bitsPerSample','fmt 位深非法（须 ≥1）')];
 let align=fmt.blockAlign;
 if(!align&&fmt.channels>0&&fmt.bits>0)align=fmt.channels*fmt.bits/8;
 const rate=fmt.sampleRate*align;
 if(!rate||dataSize===null){fields.push(fUnknown('durationSeconds',dataSize===null?'data 块长度为 0 或流式未标长，时长未知':'采样率×块对齐为 0，无法推算时长'));return fields;}
 const basis='data 块字节数 ÷（采样率×块对齐）'+(align!==fmt.blockAlign?'，块对齐按 声道×位深÷8 推断':'');
 fields.push(fInferred('durationSeconds',dataSize/rate,basis));
 return fields;
}
function probeMP4(b){
 let o=0,moov=-1,moovEnd=0;
 while(o+8<=b.length){
  let size=b.readUInt32BE(o);
  const type=b.toString('latin1',o+4,o+8);
  if(size===1){ // 64 位 largesize
   if(o+16>b.length)break;
   const big=b.readBigUInt64BE(o+8);
   if(big<8n||big>9007199254740991n)break;
   size=Number(big);
  }
  if(size<8)break;
  if(type==='moov'){moov=o;moovEnd=Math.min(o+size,b.length);break;}
  if(size===0)break; // 延伸至文件尾；moov 必须在其前
  o+=size;
 }
 if(moov<0)return[fUnknown('durationSeconds','扫描窗口（'+b.length+' 字节）内未找到 moov 盒')];
 let c=moov+8,ver=null,ts=null,dur=null;
 while(c+8<=moovEnd){
  const size=b.readUInt32BE(c),type=b.toString('latin1',c+4,c+8);
  if(type==='mvhd'){
   ver=b[c+8];
   if(ver===0&&c+28<=moovEnd){ts=b.readUInt32BE(c+20);dur=b.readUInt32BE(c+24);}
   else if(ver===1&&c+40<=moovEnd){ts=b.readUInt32BE(c+28);dur=Number(b.readBigUInt64BE(c+32));}
   break;
  }
  if(size<8)break;
  c+=size;
 }
 if(ts===null)return[fUnknown('durationSeconds','moov 内未找到可解析的 mvhd 盒')];
 const fields=[ts>0?fSeen('timescale',ts,'mvhd v'+ver+' 固定偏移（v0 +0x14 / v1 +0x1c），大端 uint32'):fUnknown('timescale','mvhd timescale 非法（须 ≥1）'),
  dur>0?fSeen('duration',dur,'mvhd 固定偏移（v0 +0x18 / v1 +0x20），大端'):fUnknown('duration','mvhd duration 非法')];
 fields.push(ts>0&&dur>0?fInferred('durationSeconds',dur/ts,'mvhd.duration ÷ mvhd.timescale（静态推断）'):fUnknown('durationSeconds','timescale 或 duration 非法，无法推算时长'));
 return fields;
}
const PROBES={PNG:probePNG,JPEG:probeJPEG,GIF:probeGIF,WAV:probeWAV,MP4:probeMP4};
function probeMedia(type,b){
 const probe=PROBES[type];
 if(!probe)return{type,fields:[fUnknown('structure','未内置 '+type+' 容器解析器；缺失按 UNKNOWN 报告，不冒充系统失败')],limits:['未运行样本；该类型无内置解析器。']};
 return{type,fields:probe(b),limits:['未运行样本；只静态解析容器头，扫描窗口 '+b.length+' 字节，越出部分按 UNKNOWN 报告。']};
}
async function inventory(root,start){
 const names=[]; const dirs=[start];let dropped=0,skippedDirectories=0,typed=0,untyped=0,probed=0,unknownFields=0;
 while(dirs.length&&names.length<350){
  const d=dirs.shift();
  const children=(await readdir(d,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name));
  for(const item of children){
   if(item.name.startsWith('.')||SKIP.has(item.name)||item.isSymbolicLink())continue;
   const p=join(d,item.name);
   if(item.isDirectory()){if(dirs.length<180)dirs.push(p);else skippedDirectories++;}
   else if(item.isFile()&&(EXT.has(extname(p).toLowerCase())||BINS.has(extname(p).toLowerCase()))){
     if(names.length<350){
      const hint=extname(p).toLowerCase();
      let head=null,reason='头部不可读';
      try{head=await headBytes(p,65536);}catch(e){reason='头部不可读（'+(e.code??e.message)+'）';}
      const id=head?sniff(head,hint):{value:'UNKNOWN',kind:'UNKNOWN',basis:reason};
      if(id.kind==='SEEN')typed++;else untyped++;
      const entry={path:relative(root,p).split(sep).join('/'),bytes:(await lstat(p)).size,type:id.value,typeKind:id.kind,basis:id.basis};
      if(id.kind==='SEEN'){
       const media=probeMedia(id.value,head);
       entry.media={type:media.type,fields:media.fields};
       probed++;unknownFields+=media.fields.filter(x=>x.kind==='UNKNOWN').length;
      }
      names.push(entry);
     } else dropped++;
   }
  }
 }
 return {files:names,pathCountLowerBound:names.length+dropped,complete:!dirs.length&&!dropped&&!skippedDirectories,skippedDirectories,cap:350,
  typing:{listed:names.length,typed,unknown:untyped},
  media:{probed,unknownFields},
  limits:['类型判定以头部魔数为准，扩展名仅作提示；未识别类型按 UNKNOWN 报告，不报系统失败。','媒体探测只读容器头（64 KiB 窗口），越出窗口的字段按 UNKNOWN 报告。']};
}
async function evidence(root,file){
 const hint=extname(file).toLowerCase();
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
  const all=Buffer.concat(chunks);
  const hash=sha256(all);
  const path=relative(root,file).split(sep).join('/');
  const id=sniff(all,hint);
  if(id.kind==='SEEN'){
   return {path,sha256:hash,bytes:all.length,
    typing:{value:id.value,kind:'SEEN',basis:id.basis},
    media:probeMedia(id.value,all),
    headHex:all.subarray(0,256).toString('hex'),
    limits:['未运行样本；只静态解析容器头。','未内置的容器解析器一律 UNKNOWN，不冒充系统失败。']};
  }
  let text=null;
  try{text=new TextDecoder('utf-8',{fatal:true}).decode(all);}catch{text=null;} // 读取边界防御：非 UTF-8 降级 UNKNOWN 而非系统失败
  if(text===null)return {path,sha256:hash,bytes:all.length,
   typing:{value:'UNKNOWN',kind:'UNKNOWN',basis:id.basis},media:null,
   limits:['无已知魔数且非 UTF-8 文本，无法解析；按 UNKNOWN 报告，不冒充系统失败。']};
  if(!EXT.has(hint))return {path,sha256:hash,bytes:all.length,
   typing:{value:'UNKNOWN',kind:'UNKNOWN',basis:id.basis},media:null,
   limits:['无已知魔数，扩展名也不在受支持的文本格式内；按 UNKNOWN 报告，不冒充系统失败。']};
  const lines=text.split(/\r?\n/);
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
  return {path,sha256:hash,bytes:all.length,lineCount:lines.length,
   typing:{value:'UNKNOWN',kind:'UNKNOWN',basis:'无已知魔数；按受支持文本扩展名 '+hint+' 解析'},media:null,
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
function hexdump(hexStr){
 const b=Buffer.from(hexStr,'hex');const lines=[];
 for(let o=0;o<b.length;o+=16){
  const s=b.subarray(o,o+16);
  const h=[...s].map(x=>x.toString(16).padStart(2,'0')).join(' ').padEnd(47,' ');
  const a=[...s].map(x=>x>=0x20&&x<=0x7e?String.fromCharCode(x):'.').join('');
  lines.push(o.toString(16).padStart(8,'0')+'  '+h+'  |'+a+'|');
 }
 return lines.join('\n');
}
// W6-E 离线协议资料整理：把 file 动作产物按固定模板文本化（字段表/帧布局），逐条标 SEEN/INFERRED/UNKNOWN。
export function protocolDoc({title,analysis}){
 if(!analysis||typeof analysis.path!=='string'||typeof analysis.sha256!=='string'||!analysis.typing)throw Error('协议模板只接受 file 动作的分析产物');
 const rows=[['文件类型',String(analysis.typing.value),analysis.typing.kind,analysis.typing.basis]];
 for(const f of analysis.media?.fields??[])rows.push([f.name,f.value===null?'UNKNOWN':String(f.value),f.kind,f.basis]);
 rows.push(['运行时行为与时间线','—','UNKNOWN','未运行样本；只读静态分析，不作行为断言']);
 const pend=rows.filter(r=>r[2]==='UNKNOWN');
 const head=analysis.headHex?hexdump(analysis.headHex):null;
 return ['# 协议样本整理：'+(title||analysis.path),'',
  '- 样本：'+analysis.path,
  '- 大小：'+analysis.bytes+' 字节；sha256：'+analysis.sha256,
  '- 证据口径：SEEN=样本原文字节直接可见；INFERRED=静态推断（注明依据）；UNKNOWN=未运行样本、越出扫描窗口或未内置解析器。',
  '- 性质：离线协议资料整理，全程只读，未运行样本。','',
  '## 字段表','',
  '| 字段 | 值 | 证据 | 依据 |','| --- | --- | --- | --- |',
  ...rows.map(r=>'| '+r.join(' | ')+' |'),'',
  ...(head?['## 帧布局（前 '+(analysis.headHex.length/2)+' 字节）','','```',head,'```','']:[]),
  '## 未决项（UNKNOWN）','',
  ...pend.map(r=>'- '+r[0]+'：'+r[3]),
 ].join('\n')+'\n';
}
if(process.argv[2]==='--stdin'){
 try{
  let raw='';
  for await(const chunk of process.stdin){raw+=chunk;if(raw.length>8192)throw Error('analysis input too large');}
  console.log(JSON.stringify(await inspectTree(JSON.parse(raw))));
 }catch{console.error('只读 Worker 未能确认路径、格式或内容；无运行文件。');process.exitCode=1;}
}
