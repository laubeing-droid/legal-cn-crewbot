import {localVoice} from './local.mjs';
import {startServer} from '../../src/server.mjs';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {once} from 'node:events';

const dir=process.env.CREWBOT_LOCAL_VOICE,remote=process.argv[2]==='--doubao';
const baseUrl=process.env.CREWBOT_TEST_MODEL_URL??'http://127.0.0.1:19891/v1';
assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(baseUrl).hostname));
let pcm;
if(remote){
  assert.ok(!dir&&process.env.DOUBAO_VOICE_ACCESS_KEY&&process.env.DOUBAO_VOICE_APP_ID,'请取消本地覆盖并配置豆包凭据');
  pcm=await readFile(process.argv[3]);
  assert.ok(pcm.length<16000*2*30&&pcm.length%2===0);
}else{
  assert.ok(dir,'请设置 CREWBOT_LOCAL_VOICE');
  const v=localVoice(dir);
  try{
    const wav=await v.tts({text:'安排任务，今天的工作是检查设备，请写一份日报。'});
    const rate=wav.readUInt32LE(24);
    pcm=Buffer.from(Int16Array.from({length:Math.floor((wav.length-44)*8000/rate)},
      (_,i)=>wav.readInt16LE(44+2*Math.floor(i*rate/16000))).buffer);
  }finally{v.dispose();}
}
const dataDir=await mkdtemp(join(tmpdir(),'voice-check-')),token=randomUUID();
const bot={id:'writer',backend:'api',primary:true,name:'记录员',role:'仅用一句话给出简短的中文日报示例。不要调用工具。',
  protocol:'chat',model:process.env.CREWBOT_TEST_MODEL??'Qwen3-0.6B',baseUrl,maxOutputTokens:256,
  voice:{provider:'doubao-realtime'}};
let server,ws;
try{
  server=await startServer({dataDir,bots:[bot],token});
  async function api(path,body){
    const response=await fetch(server.url+path,{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.ok(response.ok,'HTTP '+response.status);return response.json();
  }
  const input={room:'dm:writer',bot:'writer'};
  const grant=await api('/api/voice/access',input);
  ws=new WebSocket(server.url.replace('http','ws')+'/api/voice?'+new URLSearchParams({...input,...grant}));
  ws.binaryType='arraybuffer';
  const events=[],audio=[];
  ws.onmessage=({data})=>{
    if(typeof data==='string')events.push(JSON.parse(data));
    else audio.push(Buffer.from(data));
  };
  async function wait(name){
    for(let i=0;i<1800;i++){
      assert.ok(!events.find(x=>x.event==='error'),'语音服务失败，请检查配置');
      const event=events.find(e=>e.event===name);
      if(event)return event;
      await sleep(50);
    }
    throw Error('未收到 '+name);
  }
  await once(ws,'open');ws.send('{"event":"start"}');await wait('started');
  const frames=Buffer.concat([Buffer.alloc(9600),pcm,Buffer.alloc(32000)]);
  for(let off=0;off<frames.length;off+=640){
    ws.send(frames.subarray(off,off+640));await sleep(20);
  }
  const ack=await wait('ack');
  if(!remote)console.log('本机识别',events.find(x=>x.event==='transcript'&&x.final)?.text);
  assert.equal(ack.kind,'work');
  const reply=await wait('reply');
  assert.equal(reply.ticketId,ack.ticketId);
  const task=await api('/api/work/'+ack.ticketId);
  assert.equal(task.state,'completed');
  assert.equal(task.result.slice(0,300),reply.text);
  if(!remote)for(let i=0;i<500&&audio.length<2;i++)await sleep(50);
  ws.send('{"event":"stop"}');
  const note=await wait('summary');
  assert.ok(note.text);
  if(!remote||process.env.DEEPSEEK_TTS_KEY)await wait('summary_audio_done');
  for(const wav of audio)assert.equal(wav.toString('ascii',0,4),'RIFF');
  if(!remote)assert.ok(audio.length>=2);
  console.log({ticketId:task.id,goal:remote?'已识别':task.goal,reply:remote?'已核对':reply.text,
    noteLength:note.text.length,wavBytes:audio.map(x=>x.length),interrupted:events.some(x=>x.event==='interrupted')});
}finally{ws?.close();await server?.close();await rm(dataDir,{force:true,recursive:true});}
