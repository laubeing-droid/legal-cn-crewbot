import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { launch,stop } from './service.mjs';
import { system,vault,readKey,configure } from './vault.mjs';

const ask=async question=>{
  const rl=createInterface({input:stdin,output:stdout});
  try{return (await rl.question(question+' ')).trim().toLowerCase();}
  finally{rl.close();}
};
async function main(){
  if(process.platform!=='win32'||!process.env.LOCALAPPDATA)throw Error('此便携启动器需要 Windows。');
  const action=process.argv[2]||'start';
  const base=join(process.env.LOCALAPPDATA,'CrewBot');
  const live=join(base,'team'),demo=join(base,'demo');
  if(action==='stop'){
    for(const [name,home] of [['正式团队',live],['体验团队',demo]])
      console.log(name,await stop(home)?'已停止。':'未在运行。');
    return;
  }
  let synthetic=action==='demo';
  let key=synthetic?null:await readKey(live);
  if(!synthetic&&!key&&!process.env.DEEPSEEK_API_KEY&&action!=='configure'){
    console.log('首次使用。体验与正式团队的聊天、文件和记忆分别保存。');
    const choice=await ask('1 免费体验（不联网）  2 使用 DeepSeek 密钥  3 稍后配置模型  [1]');
    synthetic=choice===''||choice==='1';
    if(choice==='2')key='setup';
    else if(!synthetic&&choice!=='3')throw Error('输入无效，未启动。');
  }
  const home=synthetic?demo:live;
  const credentials=await vault(home);
  if(!synthetic){
    if(action==='configure'||key==='setup'){
      console.log('输入的密钥由 Windows 当前帐户保护。保存后将重启正式团队。');
      key=await configure(home);
      await stop(home);
    }else if(action==='restart')await stop(home);
    credentials.apiKey=key;
  }
  const {url}=await launch({home,synthetic,credentials});
  console.log(synthetic?'体验团队已启动。使用合成答复，无真实模型费用。':'正式团队已启动。调用真实模型将使用所配额度。');
  console.log('在浏览器打开',url);
  console.log('可关闭窗口，服务继续运行。停服请双击「停止服务」。');
  system('Start-Process -FilePath $env:CREW_URL','',false,{CREW_URL:url});
  if(await ask('浏览器要求登录？按 Y 复制访问口令，直接回车跳过。仅在本机粘贴，用后清空剪贴板。')==='y'){
    system('Set-Clipboard -Value ([Console]::In.ReadToEnd())',credentials.token);
    console.log('已复制，回到工作台粘贴。');
  }
}
main().catch(error=>{
  console.error('操作未完成。',error.code?'请核对本机权限、安装目录和可用端口。':error.message);
  process.exitCode=1;
});
