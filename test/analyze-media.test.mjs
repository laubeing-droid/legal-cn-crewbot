import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {inspectTree,protocolDoc} from '../src/crew/analyze-worker.mjs';
import {describeCall,useTool} from '../src/crew/workspace.mjs';
import {openRouter} from '../src/crew/router.mjs';

const u32le=v=>{const b=Buffer.alloc(4);b.writeUInt32LE(v>>>0,0);return b;};
const u32be=v=>{const b=Buffer.alloc(4);b.writeUInt32BE(v,0);return b;};
const pngFixture=(w,h,sigOnly=false)=>{
 const sig=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
 if(sigOnly)return sig;
 const ihdr=Buffer.alloc(21);
 ihdr.writeUInt32BE(13,0);ihdr.write('IHDR',4,'latin1');ihdr.writeUInt32BE(w,8);ihdr.writeUInt32BE(h,12);
 const iend=Buffer.alloc(12);iend.write('IEND',4,'latin1');
 return Buffer.concat([sig,ihdr,iend]);
};
const jpegFixture=(w,h)=>{
 const sof=Buffer.alloc(13);
 sof[0]=0xff;sof[1]=0xc0;sof.writeUInt16BE(11,2);sof[4]=8;sof.writeUInt16BE(h,5);sof.writeUInt16BE(w,7);sof[9]=1;sof[10]=0;sof[11]=0x11;sof[12]=0;
 return Buffer.concat([Buffer.from([0xff,0xd8]),sof,Buffer.from([0xff,0xd9])]);
};
const gifFixture=(w,h)=>Buffer.concat([Buffer.from('GIF89a','latin1'),
 Buffer.from([w&0xff,(w>>8)&0xff,h&0xff,(h>>8)&0xff,0xf0,0,0,0x3b])]);
const wavFixture=(rate,channels,bits,seconds)=>{
 const dataBytes=rate*channels*(bits>>3)*seconds;
 const fmt=Buffer.alloc(16);
 fmt.writeUInt16LE(1,0);fmt.writeUInt16LE(channels,2);fmt.writeUInt32LE(rate,4);
 fmt.writeUInt32LE(rate*channels*(bits>>3),8);fmt.writeUInt16LE(channels*(bits>>3),12);fmt.writeUInt16LE(bits,14);
 return Buffer.concat([Buffer.from('RIFF','latin1'),u32le(36+dataBytes),Buffer.from('WAVE','latin1'),
  Buffer.from('fmt ','latin1'),u32le(16),fmt,Buffer.from('data','latin1'),u32le(dataBytes),Buffer.alloc(dataBytes)]);
};
const mp4Fixture=(timescale,duration)=>{
 const ftyp=Buffer.concat([u32be(16),Buffer.from('ftypisom','latin1'),u32be(0x200)]);
 const mvhd=Buffer.alloc(108);
 mvhd.writeUInt32BE(108,0);mvhd.write('mvhd',4,'latin1');mvhd.writeUInt32BE(timescale,20);mvhd.writeUInt32BE(duration,24);
 const moov=Buffer.alloc(116);
 moov.writeUInt32BE(116,0);moov.write('moov',4,'latin1');mvhd.copy(moov,8);
 return Buffer.concat([ftyp,moov]);
};
const field=(media,name)=>media.fields.find(f=>f.name===name);

test('分析内核：合成媒体 fixture 按魔数识别并零依赖解析容器头',async t=>{
 const root=await mkdtemp(join(tmpdir(),'analyze-media-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(join(root,'sample.png'),pngFixture(2,3));
 await writeFile(join(root,'sample.jpg'),jpegFixture(16,8));
 await writeFile(join(root,'sample.gif'),gifFixture(4,5));
 await writeFile(join(root,'sample.wav'),wavFixture(8000,1,16,1));
 await writeFile(join(root,'sample.mp4'),mp4Fixture(1000,4500));
 const png=await inspectTree({root,path:'sample.png',action:'file'});
 assert.equal(png.typing.value,'PNG');assert.equal(png.typing.kind,'SEEN');
 assert.equal(field(png.media,'width').value,2);assert.equal(field(png.media,'width').kind,'SEEN');
 assert.equal(field(png.media,'height').value,3);
 const jpg=await inspectTree({root,path:'sample.jpg',action:'file'});
 assert.equal(jpg.typing.value,'JPEG');
 assert.equal(field(jpg.media,'width').value,16);assert.equal(field(jpg.media,'height').value,8);
 const gif=await inspectTree({root,path:'sample.gif',action:'file'});
 assert.equal(gif.typing.value,'GIF');
 assert.equal(field(gif.media,'width').value,4);assert.equal(field(gif.media,'height').value,5);
 const wav=await inspectTree({root,path:'sample.wav',action:'file'});
 assert.equal(wav.typing.value,'WAV');
 assert.equal(field(wav.media,'sampleRate').value,8000);assert.equal(field(wav.media,'sampleRate').kind,'SEEN');
 const dur=field(wav.media,'durationSeconds');
 assert.equal(dur.kind,'INFERRED');assert.ok(Math.abs(dur.value-1)<1e-9);
 const mp4=await inspectTree({root,path:'sample.mp4',action:'file'});
 assert.equal(mp4.typing.value,'MP4');
 assert.equal(field(mp4.media,'timescale').value,1000);
 const mdur=field(mp4.media,'durationSeconds');
 assert.equal(mdur.kind,'INFERRED');assert.ok(Math.abs(mdur.value-4.5)<1e-9);
 // 扩展名仅作提示：WAV 内容存成 .bin 仍按魔数识别
 await writeFile(join(root,'renamed.bin'),wavFixture(44100,2,16,2));
 const renamed=await inspectTree({root,path:'renamed.bin',action:'file'});
 assert.equal(renamed.typing.value,'WAV');
 assert.ok(Math.abs(field(renamed.media,'durationSeconds').value-2)<1e-9);
 // 类型识别成功但未内置解析器（PDF/ZIP/RAR）→ 字段 UNKNOWN，不冒充系统失败
 await writeFile(join(root,'doc.pdf'),Buffer.from('%PDF-1.4\n% 合成样本\n'));
 await writeFile(join(root,'arc.zip'),Buffer.concat([Buffer.from([0x50,0x4b,0x03,0x04,0x00]),u32le(0)]));
 await writeFile(join(root,'arc.rar'),Buffer.from([0x52,0x61,0x72,0x21,0x1a,0x07,0x01,0x00]));
 for(const [name,type] of [['doc.pdf','PDF'],['arc.zip','ZIP'],['arc.rar','RAR']]){
  const r=await inspectTree({root,path:name,action:'file'});
  assert.equal(r.typing.value,type);assert.equal(r.typing.kind,'SEEN');
  assert.equal(r.media.type,type);
  for(const f of r.media.fields)assert.equal(f.kind,'UNKNOWN',type+' 无内置解析器应 UNKNOWN');
 }
});

test('分析内核：损坏/伪造头部返回 UNKNOWN 且不抛错',async t=>{
 const root=await mkdtemp(join(tmpdir(),'analyze-media-bad-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(join(root,'trunc.png'),pngFixture(0,0,true)); // 只有 PNG 签名，IHDR 缺失
 await writeFile(join(root,'zero.png'),pngFixture(0,0)); // IHDR 宽高为 0（PNG 规定 ≥1）
 await writeFile(join(root,'fake.png'),Buffer.concat([pngFixture(0,0,true),Buffer.alloc(20,0xaa)])); // 签名后无 IHDR
 await writeFile(join(root,'webp.wav'),Buffer.concat([Buffer.from('RIFF','latin1'),u32le(9),Buffer.from('WEBP','latin1')])); // RIFF 非 WAVE 形式
 await writeFile(join(root,'broken.wav'),Buffer.concat([Buffer.from('RIFF','latin1'),u32le(20),Buffer.from('WAVE','latin1'),Buffer.from('fmt ','latin1'),u32le(4),Buffer.alloc(4)])); // fmt 块过短
 await writeFile(join(root,'nomoov.mp4'),Buffer.concat([u32be(16),Buffer.from('ftypisom','latin1'),u32be(0x200),u32be(8),Buffer.from('mdat','latin1')])); // 无 moov
 await writeFile(join(root,'garbage.wav'),Buffer.from([0x13,0xab,0x00,0xff,0x7e,0x01])); // 二进制垃圾
 await writeFile(join(root,'text.wav'),Buffer.from('这只是文本，不是音频。','utf8')); // 伪造扩展名
 await writeFile(join(root,'empty.xyz'),Buffer.alloc(0));
 const cases=[
  ['trunc.png',{type:'PNG',field:'width'}],['zero.png',{type:'PNG',field:'height'}],['fake.png',{type:'PNG',field:'width'}],
  ['broken.wav',{type:'WAV',field:'sampleRate'}],['nomoov.mp4',{type:'MP4',field:'durationSeconds'}],
  ['webp.wav',{type:null}],['garbage.wav',{type:null}],['text.wav',{type:null}],['empty.xyz',{type:null}],
 ];
 for(const [name,expect] of cases){
  const r=await inspectTree({root,path:name,action:'file'}); // 不抛错即通过
  if(expect.type===null){
   assert.equal(r.typing.kind,'UNKNOWN',name+' 类型应为 UNKNOWN');
   assert.equal(r.media,null,name+' 不应有媒体探测结果');
  }else{
   assert.equal(r.typing.kind,'SEEN',name+' 魔数应可识别');
   assert.equal(r.typing.value,expect.type);
   assert.equal(field(r.media,expect.field).kind,'UNKNOWN',name+' 的 '+expect.field+' 应 UNKNOWN');
  }
 }
 // 文本证据路径保持既有行为，同时补 typing/media 凭据
 await writeFile(join(root,'note.md'),'import x from "./y.mjs";\nexport function run(){}\n');
 const note=await inspectTree({root,path:'note.md',action:'file'});
 assert.equal(note.typing.kind,'UNKNOWN');assert.equal(note.media,null);
 assert.equal(note.lineCount,3,'两行内容＋行尾换行的空行');
 assert.equal(note.clues.filter(c=>c.kind==='SEEN').length,3,'import＋export＋function 三处 SEEN 线索');
 assert.equal(note.linked[0].kind,'INFERRED');assert.equal(note.linked[0].target,'y.mjs');
});

test('分析内核：inventory 逐文件魔数标型与 typing/media 汇总',async t=>{
 const root=await mkdtemp(join(tmpdir(),'analyze-media-inv-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFile(join(root,'a.png'),pngFixture(3,7));
 await writeFile(join(root,'b.md'),'# 文本文档\n');
 await writeFile(join(root,'c.wav'),wavFixture(8000,1,16,1));
 await mkdir(join(root,'sub'));
 await writeFile(join(root,'sub','d.mp4'),mp4Fixture(1000,2500));
 await writeFile(join(root,'e.png'),Buffer.from('not a png at all')); // 伪造：仍在列但 UNKNOWN
 await writeFile(join(root,'f.bin'),Buffer.from([0x00,0x01])); // 非受支持扩展名：不入清单
 const inv=await inspectTree({root,action:'inventory'});
 const by={};for(const f of inv.files)by[f.path]=f;
 assert.deepEqual(Object.keys(by).sort(),['a.png','b.md','c.wav','e.png','sub/d.mp4']);
 assert.equal(by['a.png'].type,'PNG');assert.equal(by['a.png'].typeKind,'SEEN');
 assert.equal(field(by['a.png'].media,'width').value,3);assert.equal(field(by['a.png'].media,'height').value,7);
 assert.equal(by['b.md'].type,'UNKNOWN');assert.equal(by['b.md'].typeKind,'UNKNOWN');
 assert.equal(by['c.wav'].type,'WAV');
 assert.equal(by['sub/d.mp4'].type,'MP4');
 assert.ok(Math.abs(field(by['sub/d.mp4'].media,'durationSeconds').value-2.5)<1e-9);
 assert.equal(by['e.png'].type,'UNKNOWN');assert.equal(by['e.png'].media,undefined,'未识别类型不做媒体探测');
 assert.equal(inv.typing.listed,5);assert.equal(inv.typing.typed,3);assert.equal(inv.typing.unknown,2);
 assert.equal(inv.media.probed,3);assert.equal(inv.media.unknownFields,0);
});

test('分析内核：协议资料模板产出且经审批闸写入 workspace',async t=>{
 const root=await mkdtemp(join(tmpdir(),'analyze-media-proto-'));
 const ws=await mkdtemp(join(tmpdir(),'analyze-media-ws-'));
 t.after(async()=>{await rm(root,{recursive:true,force:true});await rm(ws,{recursive:true,force:true});});
 await writeFile(join(root,'capture.wav'),wavFixture(8000,1,16,1));
 const analysis=await inspectTree({root,path:'capture.wav',action:'file'});
 const doc=protocolDoc({title:'WAV 容器捕获样本',analysis});
 assert.match(doc,/# 协议样本整理：WAV 容器捕获样本/);
 assert.match(doc,/证据口径：SEEN=样本原文字节直接可见；INFERRED=静态推断（注明依据）；UNKNOWN=/);
 assert.match(doc,/\| 文件类型 \| WAV \| SEEN \|/);
 assert.match(doc,/\| sampleRate \| 8000 \| SEEN \|/);
 assert.match(doc,/\| durationSeconds \| 1 \| INFERRED \|/);
 assert.match(doc,/\| 运行时行为与时间线 \| — \| UNKNOWN \|/);
 assert.match(doc,/## 帧布局（前 256 字节）/);
 assert.match(doc,/^00000000  52 49 46 46/m);
 assert.match(doc,/## 未决项（UNKNOWN）/);
 assert.match(doc,/^- 运行时行为与时间线：未运行样本；只读静态分析，不作行为断言$/m);
 // 审批闸：未批准拒绝；凭批准 hash 写入并读回一致（create_file 不建中间目录，先就位 protocol/）
 await mkdir(join(ws,'chief','protocol'),{recursive:true});
 const call={id:'p1',name:'create_file',args:{path:'protocol/wav-capture.md',content:doc}};
 await assert.rejects(useTool({root:ws,botId:'chief',call}),/尚未批准/);
 const ok=await useTool({root:ws,botId:'chief',call,approvedHash:describeCall(call).argHash});
 assert.equal(ok.created,true);
 assert.equal(await readFile(join(ws,'chief','protocol','wav-capture.md'),'utf8'),doc);
});

test('分析内核：router checkpoint 落 typing/media 凭据，coverage 口径不变',async t=>{
 const root=await mkdtemp(join(tmpdir(),'analyze-media-router-'));
 let router;
 t.after(async()=>{router?.close();await rm(root,{recursive:true,force:true});});
 const src=join(root,'src');
 await mkdir(src);
 await writeFile(join(src,'app.mjs'),'export function run(){}\n');
 await writeFile(join(src,'clip.wav'),wavFixture(8000,1,16,1));
 const open=()=>{router=openRouter({dbPath:join(root,'router.sqlite'),artifactRoot:join(root,'artifacts'),sources:{media:src}});};
 open();
 async function completed(id,n){
  for(let i=0;i<190;i++){const x=router.get(id).events[n];if(x?.state==='completed')return x;if(x?.state==='failed')assert.fail('worker failed: '+x.error);await wait(12);}
  assert.fail('worker did not deliver');
 }
 const task=router.initial({source:'media',title:'媒体凭据样例',action:'inventory',path:'',requestId:'media-1'});
 const first=await completed(task.id,0);
 assert.equal(first.checkpoint.seen,2);
 assert.equal(first.checkpoint.coverage,'bounded','coverage 口径不变');
 assert.deepEqual(first.checkpoint.typing,{listed:2,typed:1,unknown:1});
 assert.equal(first.checkpoint.media.probed,1);
 const tree=await router.artifact(task.id,first.id);
 assert.equal(tree.kind,'SEEN');
 router.onThread(task.thread,{kind:'follow_up',action:'file',path:'clip.wav',requestId:'media-2'});
 const next=await completed(task.id,1);
 assert.equal(next.checkpoint.media.type,'WAV');
 assert.equal(next.checkpoint.typing.kind,'SEEN');
 const art=await router.artifact(task.id,next.id);
 assert.equal(art.typing.value,'WAV');
 assert.equal(field(art.media,'durationSeconds').kind,'INFERRED');
 router.onThread(task.thread,{kind:'follow_up',action:'file',path:'app.mjs',requestId:'media-3'});
 const third=await completed(task.id,2);
 assert.equal(third.checkpoint.media,null,'文本步骤无媒体凭据');
 assert.equal(third.checkpoint.typing.kind,'UNKNOWN');
});
