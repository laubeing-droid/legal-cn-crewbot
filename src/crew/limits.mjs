export function createConcurrencyGate(limit){
 if(!Number.isSafeInteger(limit)||limit<1||limit>8)throw Error('模型并行数配置无效');
 const queue=[];let active=0;
 const cancellation=()=>Object.assign(Error('等待额度期间任务已停止'),{name:'AbortError'});
 function fill(){
  while(active<limit&&queue.length){
   const q=queue.shift();q.signal?.removeEventListener('abort',q.abort);
   if(q.signal?.aborted){q.reject(cancellation());continue;}
   active++;
   Promise.resolve().then(q.fn).then(q.resolve,q.reject).finally(()=>{active--;fill();});
  }
 }
 return function gated(fn,signal){
  if(signal?.aborted)return Promise.reject(cancellation());
  if(queue.length>=120)return Promise.reject(Error('模型等待队列已满，未调用接口'));
  return new Promise((resolve,reject)=>{
   const q={fn,signal,resolve,reject,abort:()=>{
    const index=queue.indexOf(q);if(index>=0){queue.splice(index,1);reject(cancellation());}
   }};
   queue.push(q);signal?.addEventListener('abort',q.abort,{once:true});fill();
  });
 };
}
