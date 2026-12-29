// Windows PowerShell's SecureString serializes through CurrentUser DPAPI
// when no explicit AES key is supplied. Values never go into argv.
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

export function system(script,input='',interactive=false,extra={}) {
  if(process.platform!=='win32')throw Error('此操作需要 Windows 的用户凭据保护。');
  const exe=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const options={windowsHide:!interactive,env:{...process.env,...extra},encoding:'utf8'};
  // pwsh 7 can export a module path that omits Windows PowerShell 5.1's
  // Microsoft.PowerShell.Security. Only load inbox modules for this helper.
  for(const name of Object.keys(options.env))if(name.toUpperCase()==='PSMODULEPATH')delete options.env[name];
  options.env.PSModulePath=join(exe,'..','Modules');
  if(interactive)options.stdio='inherit';
  else if(extra.CREW_URL){
    // The default browser can keep inherited pipe handles open indefinitely.
    // The launcher already prints the local URL and can offer manual login.
    options.stdio='ignore';
    options.timeout=10000;
  }else options.input=Buffer.from(input).toString('base64')+'\r\n';
  const decoder=interactive||!input?'':'$crewValue=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()));';
  const source="$ErrorActionPreference='Stop';try {"+decoder+script+"} catch {[Console]::Error.Write($_.Exception.GetType().Name);exit 1}";
  const child=spawnSync(exe,['-NoLogo','-NoProfile','-STA','-EncodedCommand',Buffer.from(source,'utf16le').toString('base64')],options);
  if(child.status!==0){
    const code=child.error?.code||(/^[A-Za-z]+Exception$/.test(child.stderr)?child.stderr:'退出码 '+child.status);
    throw Error('Windows 用户保护操作未完成。请使用原 Windows 帐户，核对系统权限。'+code);
  }
  return child.stdout;
}
const protect=value=>system('[Console]::Write((ConvertFrom-SecureString (ConvertTo-SecureString $crewValue -AsPlainText -Force)))',value);
const unprotect=value=>system('$s=ConvertTo-SecureString $crewValue;[Console]::Write(([Net.NetworkCredential]::new("",$s)).Password)',value);
const random=()=>randomBytes(32).toString('base64url');

export async function saveIdentity(home,memoryKey=random()){
  const encrypted=protect(JSON.stringify({token:random(),memoryKey}));
  await writeFile(join(home,'identity.dpapi'),encrypted,{flag:'wx',mode:0o600,flush:true});
  return encrypted;
}

export async function vault(home) {
  await mkdir(home,{recursive:true});
  const path=join(home,'identity.dpapi');
  let encrypted;
  try{encrypted=await readFile(path,'utf8');}
  catch(error){
    if(error.code!=='ENOENT')throw error;
    const {existsSync}=await import('node:fs');
    if(existsSync(join(home,'data','pangdun.sqlite')))throw Error('已有账本但缺少记忆密钥。请恢复原 identity.dpapi，勿生成替代密钥。');
    encrypted=await saveIdentity(home);
  }
  let identity;
  try{identity=JSON.parse(unprotect(encrypted));}
  catch{throw Error('无法解锁原身份，请使用保存凭据的 Windows 帐户。');}
  if(![identity?.token,identity?.memoryKey].every(v=>/^[\w-]{43}$/.test(v)))throw Error('用户凭据不完整。');
  return identity;
}
export async function readKey(home){
  try {return unprotect(await readFile(join(home,'deepseek.dpapi'),'utf8'));}
  catch(error){if(error.code==='ENOENT')return null;throw error;}
}
export async function readSecret(home,prompt){
  const temp=join(home,'deepseek-'+randomUUID()+'.tmp');
  try{
    system('$s=Read-Host $env:CREW_PROMPT -AsSecureString; if (!$s.Length) {exit 1}; [IO.File]::WriteAllText($env:CREW_DEST,(ConvertFrom-SecureString $s))','',true,{CREW_DEST:temp,CREW_PROMPT:prompt});
    return unprotect(await readFile(temp,'utf8'));
  }finally{await rm(temp,{force:true});}
}
export async function configure(home){
  const key=await readSecret(home,'DeepSeek API Key');
  if(!/^[!-~]{8,4096}$/.test(key))throw Error('密钥格式有误，原配置未更改。');
  const temp=join(home,'deepseek-'+randomUUID()+'.tmp');
  try{
    await writeFile(temp,protect(key),{flag:'wx',mode:0o600,flush:true});
    await rename(temp,join(home,'deepseek.dpapi'));
    return key;
  }finally{await rm(temp,{force:true});}
}
