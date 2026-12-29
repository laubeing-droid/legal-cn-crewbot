// A visible, opt-in file in the current user's Startup folder. No scheduled
// task, machine-wide service, credentials, or scripting-host COM automation.
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { system } from './vault.mjs';

const root=dirname(dirname(fileURLToPath(import.meta.url)));
const filename='CrewBot-login.cmd';

export function startupFolder(){
  const encoded=system("[Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetFolderPath('Startup'))))");
  const folder=Buffer.from(encoded,'base64').toString('utf8');
  if(!isAbsolute(folder))throw Error('无法定位当前用户的启动目录。');
  return folder;
}

function command(cwd){
  if(!isAbsolute(cwd)||/["\r\n]/.test(cwd))throw Error('启动目录路径无效。');
  // Switch to UTF-8 before the first non-ASCII line. Keep expansion of ! and
  // % disabled/escaped even if those characters occur in an installation path.
  return ['@echo off','setlocal DisableDelayedExpansion','chcp 65001 >nul',
    'rem CrewBot per-user login v1','set "NODE_OPTIONS="','set "NODE_PATH="',
    'cd /d "'+cwd.replaceAll('%','%%')+'" || exit /b 1',
    '"runtime\\node.exe" "windows\\launcher.mjs" login','exit /b %errorlevel%',''].join('\r\n');
}

export async function startupEntry(folder){
  const path=join(folder,filename);
  let stat;
  try{stat=await lstat(path);}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
  if(!stat.isFile()||stat.size>65536)throw Error('启动目录存在同名项目，未更改。');
  const value=await readFile(path,'utf8');
  const cwd=/\r\ncd \/d "([^"\r\n]+)"/.exec(value)?.[1].replaceAll('%%','%');
  if(!cwd||command(cwd)!==value)throw Error('同名文件不属于本启动器或已被修改，未更改。');
  return {cwd,path,filename};
}

export async function setStartup(folder,enabled){
  const old=await startupEntry(folder);
  if(!enabled){
    if(old)await unlink(old.path);
    return;
  }
  if(old){
    if(old.cwd.toLowerCase()!==root.toLowerCase())
      throw Error('已有其他版本的登录启动，请先取消再为当前版本启用。');
    return;
  }
  if(!(await lstat(join(root,'runtime','node.exe'))).isFile())throw Error('请先完整解压便携包。');
  await mkdir(folder,{recursive:true});
  await writeFile(join(folder,filename),command(root),{flag:'wx',mode:0o600,flush:true});
  if((await startupEntry(folder))?.cwd!==root)throw Error('登录启动项未通过校验，请核对安装路径。');
}
