// A visible shortcut in the current user's Startup folder. No scheduled task,
// registry entry, elevation or machine-wide service. The target contains no secrets.
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { system } from './vault.mjs';

const root=dirname(dirname(fileURLToPath(import.meta.url)));
const filename='CrewBot 正式团队.lnk';
const label='CrewBot - 启动本用户的正式团队';
const target=join(root,'runtime','node.exe');
const args='"'+join(root,'windows','launcher.mjs')+'" login';
const read=result=>Buffer.from(result,'base64').toString('utf8');

export function startupFolder(){
  const folder=read(system("[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetFolderPath('Startup'))))"));
  if(!isAbsolute(folder))throw Error('无法定位当前用户的启动目录。');
  return folder;
}

export async function shortcut(folder){
  const path=join(folder,filename);
  let stat;
  try{stat=await lstat(path);}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
  if(!stat.isFile())throw Error('启动目录存在同名项目，未更改。');
  const result=JSON.parse(read(system(
    '$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:CREW_LINK);'+
    '$json=@{description=$s.Description;target=$s.TargetPath;args=$s.Arguments;cwd=$s.WorkingDirectory}|ConvertTo-Json -Compress;'+
    '[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))',
    '',false,{CREW_LINK:path})));
  if(result.description!==label||!result.target.toLowerCase().endsWith('\\runtime\\node.exe')||
     !result.args.endsWith('\\windows\\launcher.mjs" login'))
    throw Error('已有不属于本启动器的同名快捷方式，未更改。');
  return {...result,path};
}

export async function setStartup(folder,enabled){
  const old=await shortcut(folder);
  if(!enabled){
    if(old)await unlink(old.path);
    return;
  }
  if(old){
    if(old.target.toLowerCase()!==target.toLowerCase()||old.args!==args)
      throw Error('已有其他版本的登录启动，请先取消再为当前版本启用。');
    return;
  }
  if(!(await lstat(target)).isFile())throw Error('请先完整解压便携包。');
  await mkdir(folder,{recursive:true});
  const temp=await mkdtemp(join(tmpdir(),'crewbot-start-'));
  const path=join(temp,filename);
  try{
    system('$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:CREW_LINK);'+
      '$s.TargetPath=$env:CREW_TARGET;$s.WorkingDirectory=$env:CREW_DIR;$s.Arguments=$env:CREW_ARGS;'+
      '$s.Description=$env:CREW_DESC;$s.WindowStyle=7;$s.Save()',
      '',false,{CREW_LINK:path,CREW_DIR:root,CREW_TARGET:target,CREW_ARGS:args,CREW_DESC:label});
    const link=await shortcut(temp);
    if(link?.args!==args||link.target.toLowerCase()!==target.toLowerCase())
      throw Error('快捷方式未通过校验，请核对安装路径。');
    await copyFile(path,join(folder,filename),constants.COPYFILE_EXCL);
  }finally{await rm(temp,{recursive:true,force:true});}
}
