import { join,isAbsolute } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { backupTeam,recoverTeam } from './archive.mjs';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { launch,stop } from './service.mjs';
import { system,vault,readKey,configure,readSecret,saveIdentity } from './vault.mjs';

const ask=async question=>{
  const rl=createInterface({input:stdin,output:stdout});
  try{return (await rl.question(question+' ')).trim();}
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
  if(action==='backup'||action==='restore'){
    const creating=action==='backup';
    if(creating&&!existsSync(join(live,'data','pangdun.sqlite')))throw Error('还没有正式团队数据。');
    if(!creating&&existsSync(live))throw Error('本机已有正式团队。请先停服并将原团队移到安全位置，禁止覆盖恢复。');
    await mkdir(base,{recursive:true});
    console.log(creating?'将停止正式团队并备份。聊天及工作文件按原样保存，请使用受保护的本机目录。':
      '仅从自己的完整备份恢复。会重置口令、撤销设备配对并暂停例程，模型密钥需重新配置。');
    const folder=(await ask(creating?'输入新备份目录的完整路径（上级文件夹必须存在）':'输入原备份目录的完整路径')).replace(/^"|"$/g,'');
    if(!isAbsolute(folder))throw Error('请提供完整目录路径。');
    if((await ask('确认继续？按 Y 回车，其余退出。')).toLowerCase()!=='y')return;
    console.log('请输入备份专用密码，14 至 256 位英文、数字或符号，不含空格。请单独保管。');
    const password=await readSecret(base,'Backup password');
    if(creating){
      if(password!==await readSecret(base,'Repeat password'))throw Error('两次密码不同，未停止服务。');
      const {memoryKey}=await vault(live);
      await stop(live);
      await backupTeam(live,folder,memoryKey,password);
      console.log('备份已完成。服务已停止，双击启动即可恢复工作。');
    }else{
      const memoryKey=await recoverTeam(folder,live,password);
      await saveIdentity(live,memoryKey);
      console.log('恢复已完成。请重新配置密钥，核对原工单再续办。');
    }
    return;
  }
  let synthetic=action==='demo';
  let key=synthetic?null:await readKey(live);
  if(!synthetic&&!key&&!process.env.DEEPSEEK_API_KEY&&action!=='configure'&&!existsSync(join(live,'identity.dpapi'))){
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
  try{system('Start-Process -FilePath $env:CREW_URL','',false,{CREW_URL:url});}
  catch{console.log('浏览器未能自动打开。请手动打开上方本机地址。');}
  if((await ask('浏览器要求登录？按 Y 复制访问口令，直接回车跳过。仅在本机粘贴，用后清空剪贴板。')).toLowerCase()==='y'){
    system('Set-Clipboard -Value $crewValue',credentials.token);
    console.log('已复制，回到工作台粘贴。');
  }
}
main().catch(error=>{
  console.error('操作未完成。',error.code==='EEXIST'?'目标目录已存在，请选择全新的目录。':
    error.code==='ENOENT'?'未找到所需文件，请检查路径和备份完整性。':
    error.code||error instanceof SyntaxError?'请核对本机权限、数据目录和可用端口。':error.message);
  process.exitCode=1;
});
