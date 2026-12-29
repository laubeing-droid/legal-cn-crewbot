// 只操作脚本自己创建的 Windows Forms 窗口。文件由按钮的 Click 事件写入。
import {spawn} from 'node:child_process';
import {join} from 'node:path';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {run} from './desktop-acceptance.mjs';

assert.equal(process.platform,'win32');
assert.equal(process.env.DSH_CUA_CONSENT,'allow','仅在已授权的隔离测试桌面运行');
const directory=await mkdtemp(join(tmpdir(),'crewbot-cua-'));
const exe=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
const title='CrewBot QA '+randomUUID();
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
  $label.Text='Count '+(1+[int]$label.Text.Substring(6))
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
 const openWindow=`
  const capabilities=await cua.getCapabilities()
  if (capabilities.sessionLocked!==false) throw Error('No unlocked session')
  const targetApp=await cua.getApp(${JSON.stringify(exe)})
  const candidate=(await targetApp.getWindows()).find(x=>x.title===${JSON.stringify(title)})
  if(!candidate)throw Error('Missing fixture')
  const testWindow=await targetApp.getWindow(candidate.windowId)
  const initial=await testWindow.getAccessibilityTree()
 `;
 const initial=`${openWindow}
  const buttonId=/\\[([\\d/\\-]+)\\] Button(?: focused)? "Record click"/.exec(initial)?.[1]
  if (!buttonId || !initial.includes('Count 41')) throw Error('Unexpected controls '+JSON.stringify(initial.split('\\n').filter(line=>/Count 41|Record click/.test(line)).slice(0,2)))
  console.log('Ready')
 `;
 const steps=[
   {action:'reference'},
   {action:'program',value:initial},
   {action:'program',value:'console.log(await testWindow.invoke(buttonId))'},
   {action:'reference'},
   {action:'program',value:openWindow+'console.log(initial)'},
   {action:'reset'}
 ];
 // Stop the server after the click. Rediscover the target by its unique name.
 await run(steps.map(a=>['computer_use',a]),steps.length,rows=>{
   for(const row of rows)assert.ok(!row.error,row.error);
   for(const ref of [rows[0],rows[3]]){
     assert.equal(ref.provider?.version,'0.4.0-rc.2');
     assert.ok(ref.tools.includes('cua_run_code'),'Windows provider unavailable');
   }
   assert.match(rows[1].text,/Ready/);
   assert.match(rows[4].text,/Count 42/);
   return 'Windows RC2 已在重启后重新读取窗口，计数从 41 变为 42';
 },3);
 for(let i=0;i<50&&!(await read('result'));i++)await wait(100);
 assert.equal(await read('result'),'Count 42');
 console.log('PASS Windows DSH RC2: observed 41, invoked one known button, read 42 through UI Automation and independent file');
}finally{
 app.kill();
 await rm(directory,{recursive:true,force:true,maxRetries:5});
}
