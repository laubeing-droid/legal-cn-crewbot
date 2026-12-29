import {fork} from 'node:child_process';
import {createVad} from '../../public/vad.js';

// 一个实例共用一个有上限的队列。音频不写盘，不将宿主凭据转给推理进程。
export function localVoice(root) {
  let worker,seq=0,closed=false;
  const pending=new Map();
  const failure=()=>new Error('本机语音服务不可用，请检查依赖、模型目录和可用内存');
  function reset(child){
    if(worker!==child)return;
    worker=null;
    child.kill();
    for(const item of pending.values()){clearTimeout(item.timer);item.reject(failure());}
    pending.clear();
  }
  function request(data){
    if(closed||pending.size>=8)return Promise.reject(failure());
    if(!worker){
      const env={CREWBOT_LOCAL_VOICE:root};
      for(const k of ['SystemRoot','WINDIR','PATH','TEMP','TMP'])if(process.env[k])env[k]=process.env[k];
      const child=worker=fork(new URL('worker.mjs',import.meta.url),[],{
        serialization:'advanced',stdio:['ignore','ignore','ignore','ipc'],execArgv:[],windowsHide:true,env
      });
      child.once('error',()=>reset(child));
      child.once('exit',()=>reset(child));
      child.on('message',({id,result,error})=>{
        const item=pending.get(id);
        if(!item)return;
        pending.delete(id);clearTimeout(item.timer);
        if(error)item.reject(failure());else item.resolve(result);
      });
    }
    return new Promise((resolve,reject)=>{
      const id=++seq,child=worker;
      const timer=setTimeout(()=>reset(child),60000);
      pending.set(id,{resolve,reject,timer});
      child.send({id,...data},e=>{if(e)reset(child);});
    });
  }
  function openProvider({onEvent}){
    const detector=createVad({minVoicedMs:150});
    let stopped=false,recognizing=0;
    queueMicrotask(()=>{if(!stopped)onEvent('started',{});});
    return {
      get pending(){return recognizing>0||detector.speaking;},
      sendAudio(frame){
        if(stopped)return;
        if(frame.length%2||frame.length>32000)throw Error('需要 16 kHz 单声道 PCM');
        const pcm=new Int16Array(frame.buffer.slice(frame.byteOffset,frame.byteOffset+frame.length));
        for(const event of detector.push(pcm)){
          if(event.type==='speech-start')onEvent('interrupted',{});
          if(event.type==='utterance'){
            recognizing++;
            request({pcm:event.pcm}).then(text=>{
              if(text&&!stopped)onEvent('transcript.completed',{text,cut:event.cut});
            },e=>{if(!stopped)onEvent('error',{message:e.message});}).finally(()=>recognizing--);
          }
        }
      },
      stop(){stopped=true;detector.reset();}
    };
  }
  return {openProvider,tts:({text})=>request({text}),dispose(){closed=true;if(worker)reset(worker);}};
}
