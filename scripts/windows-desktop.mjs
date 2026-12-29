// 只操作脚本自己创建的 Windows Forms 窗口。文件由按钮的 Click 事件写入。
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {cuaCall,closeMcpSessions} from '../src/crew/mcp.mjs';
import {computerUse} from '../src/crew/computer.mjs';

assert.equal(process.platform,'win32');
assert.equal(process.env.DSH_CUA_CONSENT,'allow','仅在已授权的隔离测试桌面运行');
const directory=await mkdtemp(join(tmpdir(),'crewbot-cua-'));
const exe=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const title='CrewBot QA '+randomUUID(),botId='test-window';
const script=`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$form=New-Object System.Windows.Forms.Form
$form.Text=$env:CREW_TITLE
$button=New-Object System.Windows.Forms.Button
$button.Text='Record click'
$button.Width=180
$label=New-Object System.Windows.Forms.Label
$label.Top=60
$label.Text='Count 41'
$button.Add_Click({
  $label.Text='Count 42'
  [IO.File]::WriteAllText([IO.Path]::Combine($env:CREW_FIXTURE,'result.txt'),$label.Text)
})
$form.Controls.Add($label)
$form.Controls.Add($button)
$form.Add_Shown({[IO.File]::WriteAllText([IO.Path]::Combine($env:CREW_FIXTURE,'ready.txt'),'ready')})
[Windows.Forms.Application]::Run($form)
`;
const app=spawn(exe,['-NoLogo','-NoProfile','-STA','-Command',script],
 {env:{...process.env,CREW_TITLE:title,CREW_FIXTURE:directory},cwd:directory,stdio:['ignore','ignore','pipe']});
let failure='';
app.stderr.on('data',chunk=>{failure=(failure+chunk.toString()).slice(-500);});
app.on('error',error=>{failure=error.code;});
const read=async name=>readFile(join(directory,name+'.txt'),'utf8').catch(()=>'');
try{
 const end=Date.now()+45000;
 while(Date.now()<end&&app.exitCode===null&&(await read('ready'))!=='ready')await wait(100);
 assert.equal(await read('ready'),'ready','Windows 窗口未能启动，退出码 '+app.exitCode+' '+failure);
 const ref=await cuaCall(botId,'cua_get_api_reference',{});
 assert.equal(ref.provider?.version,'0.4.0-rc.2');
 assert.ok(ref.tools.includes('cua_run_code'),'Windows provider unavailable');
 const program=async value=>{
  const result=await computerUse({botId,call:{args:{action:'program',value}}});
  if(result.error)throw Error(result.error+' '+(result.text??'').slice(0,440));
  return result.text;
 };
 const state=await program(`
  const capabilities=await cua.getCapabilities()
  if (capabilities.sessionLocked!==false) throw Error('No unlocked session')
  const targetApp=await cua.getApp(${JSON.stringify(exe)})
  const candidate=(await targetApp.getWindows()).find(x=>x.title===${JSON.stringify(title)})
  if(!candidate)throw Error('Missing fixture')
  const testWindow=await targetApp.getWindow(candidate.windowId)
  const initial=await testWindow.getAccessibilityTree()
  const buttonId=/\\[([\\d/\\-]+)\\] Button(?: focused)? "Record click"/.exec(initial)?.[1]
  if (!buttonId || !initial.includes('Count 41')) throw Error('Unexpected controls '+JSON.stringify(initial.split('\\n').filter(line=>/Count 41|Record click/.test(line)).slice(0,2)))
  console.log('Ready')
 `);
 assert.match(state,/Ready/);
 await program('console.log(await testWindow.invoke(buttonId))');
 for(let i=0;i<50&&!(await read('result'));i++)await wait(100);
 assert.equal(await read('result'),'Count 42');
 assert.match(await program('console.log(await testWindow.getAccessibilityTree())'),/Count 42/);
 assert.ok(!(await cuaCall(botId,'cua_reset',{})).error);
 console.log('PASS Windows DSH RC2: observed 41, invoked one known button, read 42 through UI Automation and independent file');
}finally{
 app.kill();
 await closeMcpSessions();
 await rm(directory,{recursive:true,force:true,maxRetries:5});
}
