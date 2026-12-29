import { join,isAbsolute,dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { mkdir,readFile,rm,writeFile } from 'node:fs/promises';
import { backupTeam,recoverTeam } from './archive.mjs';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { launch,stop,current,healthy,configuredPhone,phoneOrigin } from './service.mjs';
import { setStartup,startupFolder,startupEntry } from './startup.mjs';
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
  const teams=[['正式团队',live],['体验团队',demo]];
  const network=join(live,'network'),marker=join(live,'network.enabled');
  const ready=existsSync(join(live,'identity.dpapi'))&&existsSync(join(live,'data','pangdun.sqlite'));
  const confirm=async()=> (await ask('确认后按 Y 回车，其余取消。')).toLowerCase()==='y';
  if(action==='stop'){
    for(const [name,home] of teams)
      console.log(name,await stop(home)?'已停止。':'未在运行。');
    return;
  }
  if(action==='status'){
    for(const [name,home] of teams){
      const active=await current(home);
      if(!active){console.log(name,'未运行。');continue;}
      const state=active.recovering?'正在恢复':await healthy(active)?'运行中':'暂未响应';
      console.log(name,state,active.url,'本次自动恢复',active.restarts??0,'次。');
    }
    console.log('跨机协作',process.env.CREWBOT_TOBS_HOME?'由环境变量配置。':existsSync(marker)?'已配置。':'未启用。');
    console.log('手机私网入口',process.env.PANGDUN_ALLOWED_ORIGINS?'由环境变量配置。':await configuredPhone(live)??'未启用。');
    const link=await startupEntry(startupFolder());
    console.log('登录启动',link?'已设置，程序位于 '+link.cwd:'未设置。');
    return;
  }
  if(action==='startup-on'||action==='startup-off'){
    const enable=action==='startup-on';
    if(enable&&!ready)throw Error('请先双击启动，选择 2 或 3 创建正式团队。');
    console.log(enable?'登录本人 Windows 帐户后将自动启动正式团队。未完成的工作和例程可能消耗模型额度。':
      '移除本用户的 CrewBot 登录启动项。已运行的服务将继续工作。');
    if(!await confirm())return;
    await setStartup(startupFolder(),enable);
    console.log(enable?'已启用。保留当前解压目录。双击「取消登录启动」可撤销。':'已取消登录启动。');
    return;
  }
  if(action==='login'){
    // Non-interactive login must never create a new identity or open a browser.
    if(!ready)throw Error('请先手动检查正式团队及本机凭据。');
    process.env.PATH=dirname(process.execPath)+';'+process.env.PATH;
    const credentials=await vault(live);
    credentials.apiKey=await readKey(live);
    await launch({home:live,synthetic:false,credentials});
    return;
  }
  if(action==='phone-on'||action==='phone-off'){
    if(!ready)throw Error('请先双击启动，选择 2 或 3 创建正式团队。');
    if(process.env.PANGDUN_ALLOWED_ORIGINS)throw Error('正在使用 PANGDUN_ALLOWED_ORIGINS，请先在原配置处修改或取消。');
    const path=join(live,'phone.origin');
    const enable=action==='phone-on';
    if(enable)console.log('先按 docs/MOBILE.md 配好仅自己可用的私网 HTTPS 代理，转到 127.0.0.1:8765。不要开启公网分享。');
    const origin=enable?phoneOrigin(await ask('输入私网 HTTPS 地址')):null;
    console.log(enable?'仅为正式团队接受这个地址，仍需配对登录。请核对域名。 '+origin:
      '移除本向导设置的手机入口。不会关闭外部代理或撤销手机凭据。');
    console.log('即将重启正式团队。');
    if(!await confirm())return;
    const credentials=await vault(live);
    credentials.apiKey=await readKey(live);
    await stop(live);
    if(enable)await writeFile(path,origin,{mode:0o600,flush:true});
    else await rm(path,{force:true});
    await launch({home:live,synthetic:false,credentials});
    console.log(enable?'已设置。电脑上打开「跨机协作与手机配对」，生成一次性配对码。手机浏览器打开 '+origin+'/network，Android 直连只填 '+origin:'已移除手机私网入口。');
    return;
  }
  if(action==='network-on'||action==='network-off'){
    if(!ready)throw Error('请先双击启动，选择 2 或 3 创建正式团队。');
    if(process.env.CREWBOT_TOBS_HOME)throw Error('已有 CREWBOT_TOBS_HOME。当前使用该目录，请先从启动环境中取消该变量再用本向导。');
    const enable=action==='network-on';
    if(enable&&!existsSync(join(network,'settings.json'))){
      console.log('请选择可信私网地址。正式团队默认岗位为 chief 和 review。向导完成后将由便携版自动加载，无需手动设置变量。');
      const setup=fileURLToPath(new URL('../integrations/tobs/setup.mjs',import.meta.url));
      const run=spawnSync(process.execPath,[setup],{stdio:'inherit',env:{...process.env,CREWBOT_TOBS_HOME:network}});
      if(run.status!==0)throw Error('向导未完成，原服务未变。');
    }
    if(enable){
      const {settings}=await import('../integrations/tobs/transport.mjs');
      const cfg=settings.safeParse(JSON.parse(await readFile(join(network,'settings.json'),'utf8')));
      if(!cfg.success)throw Error('配置无效，请检查跨机协作 settings.json。');
      const {address,port,publish,discovery}=cfg.data;
      console.log('同事连接',address+':'+port,'开放岗位',publish.join('、')||'无','局域网广播',discovery?'开启':'关闭');
    }
    console.log(enable?'按以下配置启用跨机协作并重启正式团队。请确认仅开放需要的岗位。':
      '关闭跨机协作并重启正式团队。将保留主机身份与消息。',join(network,'settings.json'));
    if(!await confirm())return;
    const credentials=await vault(live);
    credentials.apiKey=await readKey(live);
    await stop(live);
    if(enable)await writeFile(marker,'1\n');
    else await rm(marker,{force:true});
    const {url}=await launch({home:live,synthetic:false,credentials});
    console.log(enable?'已启用跨机协作。请打开工作台核对双方公钥后配对。':'已关闭跨机协作。',url);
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
  if(!synthetic)console.log('需要下次登录后自动恢复？可双击「启用登录启动」。跨机工作可双击「配置跨机协作」。');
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
