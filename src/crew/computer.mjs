import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {cuaCall} from './mcp.mjs';

export async function computerUse({botId,taskId,call}){
  const {action,value}=call.args;
  if(action==='reference')return cuaCall(botId,'cua_get_api_reference',{},taskId);
  if(action==='reset')return cuaCall(botId,'cua_reset',{},taskId);
  if(action==='program'){
    if(process.env.DSH_CUA_CONSENT!=='allow')return {error:'未启用 DSH 桌面程序授权，未执行'};
    return cuaCall(botId,'cua_run_code',{code:value,description:'已审批的 CrewBot 桌面操作'},taskId);
  }
  if(process.platform!=='linux'||!process.env.CREWBOT_X11_WINDOW||!process.env.DISPLAY)
    return {error:'未指定隔离 X11 桌面窗口，不执行输入'};
  const {PATH,DISPLAY,XAUTHORITY,CREWBOT_X11_WINDOW}=process.env;
  return new Promise((resolve,reject)=>{
    const child=execFile('python3',[fileURLToPath(new URL('./x11-window.py',import.meta.url))],
      {timeout:12000,maxBuffer:65536,env:{PATH,DISPLAY,XAUTHORITY,CREWBOT_X11_WINDOW,LANG:'C.UTF-8'}},
      (err,out)=>{
        if(err)return reject(Error('未能核实窗口操作，请人工检查'));
        try{
          const receipt=JSON.parse(out);
          // A visible change proves neither Ctrl+S nor a disk write.
          if(!receipt.error&&['type','save'].includes(action)){
            receipt.key=action==='save'?'Ctrl+S':'text input';
            receipt.persisted='unknown';
          }
          resolve(receipt);
        }catch(e){reject(e);}
      });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify({action,value}));
  });
}
