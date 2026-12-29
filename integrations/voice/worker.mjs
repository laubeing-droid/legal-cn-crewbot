// 在专用进程内顺序执行本机推理。原生库装载或模型文件损坏不能中断主机账本。
import sherpa from 'sherpa-onnx-node';
import { join } from 'node:path';
import { accessSync } from 'node:fs';

const root=process.env.CREWBOT_LOCAL_VOICE;
const file=(dir,name)=>{const path=join(root,dir,name);accessSync(path);return path;};
const asr=name=>file('sherpa-onnx-paraformer-zh-small-2024-03-09',name);
const tts=name=>file('vits-melo-tts-zh_en',name);
let recognizer,speaker;
function transcribe(pcm){
  recognizer??=new sherpa.OfflineRecognizer({
    featConfig:{sampleRate:16000,featureDim:80},
    modelConfig:{paraformer:{model:asr('model.int8.onnx')},tokens:asr('tokens.txt'),numThreads:2,provider:'cpu'}
  });
  const stream=recognizer.createStream();
  stream.acceptWaveform({samples:Float32Array.from(pcm,x=>x/32768),sampleRate:16000});
  recognizer.decode(stream);
  return recognizer.getResult(stream).text.trim();
}
function speak(text){
  speaker??=new sherpa.OfflineTts({
    model:{vits:{model:tts('model.onnx'),tokens:tts('tokens.txt'),lexicon:tts('lexicon.txt'),dictDir:tts('dict')},
      numThreads:2,provider:'cpu'},
    ruleFsts:['date.fst','number.fst','phone.fst'].map(tts).join(','),maxNumSentences:1
  });
  const {sampleRate,samples}=speaker.generate({text:text.slice(0,300),sid:0,speed:1.1});
  const wav=Buffer.alloc(44+2*samples.length);
  wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(sampleRate,24);
  wav.writeUInt32LE(2*sampleRate,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);
  wav.write('data',36);wav.writeUInt32LE(wav.length-44,40);
  for(let i=0;i<samples.length;i++)wav.writeInt16LE(Math.round(Math.min(1,Math.max(-1,samples[i]))*32767),44+2*i);
  return wav;
}
process.on('message',({id,pcm,text})=>{
  try{process.send({id,result:pcm?transcribe(pcm):speak(text)});}
  catch{process.send({id,error:true});}
});
