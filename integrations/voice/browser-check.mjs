// 使用真实 Chromium 麦克风采集链路，音源由本机合成，测试不请求硬件权限。
import {createRequire} from 'node:module';
import {localVoice} from './local.mjs';
import {startServer} from '../../src/server.mjs';
import {mkdtemp,rm,writeFile,mkdir,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as sleep} from 'node:timers/promises';
const {chromium}=createRequire(import.meta.url)('playwright');
assert.ok(process.env.CREWBOT_LOCAL_VOICE);
const dataDir=await mkdtemp(join(tmpdir(),'voice-browser-'));
const token=randomUUID(),file=join(dataDir,'input.wav');
const voice=localVoice(process.env.CREWBOT_LOCAL_VOICE);
const long=process.argv.includes('--long');
const clarify=process.argv.includes('--clarify');
const dictate=long||process.argv.includes('--dictate');
const paired=dictate||process.argv.includes('--paired');
const needsFile=paired || process.argv.includes('--file');
const expected=dictate?'李明签到':'设备正常';
const baseUrl=process.env.CREWBOT_TEST_MODEL_URL??'http://127.0.0.1:19891/v1';
assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(baseUrl).hostname));
const capture=process.env.CREWBOT_VOICE_CAPTURE||'dist';
const images=new Map();
let browser,server;
try{
 const spoken=await voice.tts({text:dictate?'新建文件。':needsFile?'安排文件任务，新建文件，内容是设备正常。':
   (clarify?'':'安排任务，')+'今天的工作是检查设备，请写一份日报。'});
 const suffix=dictate?await voice.tts({text:'内容是黎明签到。'}):null;
 voice.dispose();
 const rate=spoken.readUInt32LE(24);
 const wav=Buffer.concat([spoken.subarray(0,44),Buffer.alloc((dictate?5:2)*rate),spoken.subarray(44),
   ...(suffix?[Buffer.alloc(3*rate),suffix.subarray(44)]:[]),Buffer.alloc(6*rate)]);
 wav.writeUInt32LE(wav.length-8,4);wav.writeUInt32LE(wav.length-44,40);
 await writeFile(file,wav);
 const bot={id:'writer',name:'记录员',backend:'api',role:'用一句话给出中文日报示例。',primary:true,
  baseUrl,model:process.env.CREWBOT_TEST_MODEL??'Qwen3-0.6B',protocol:'chat',maxOutputTokens:256,voice:{provider:'doubao-realtime'}};
 if(needsFile){
   bot.tools=['create_file'];
   bot.role='You create short text files using the create_file tool. Use report.txt if a filename is missing. Use the exact Chinese content given by the user.';
 }
 server=await startServer({dataDir,token,bots:[bot]});
 browser=await chromium.launch({executablePath:process.env.CREWBOT_BROWSER,chromiumSandbox:true,
    args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--use-file-for-fake-audio-capture='+file+'%noloop']});
 const page=await browser.newPage({locale:'zh-CN',viewport:{width:390,height:844},hasTouch:true,isMobile:true});
 const errors=[];
 page.on('dialog',d=>d.accept());
 page.on('pageerror',e=>errors.push(e.message));
 if(paired){
   const offer=await page.request.post(server.url+'/api/devices',{headers:{Authorization:'Bearer '+token},data:{action:'offer',confirmed:true}});
   assert.ok(offer.ok());
   const grant=await page.request.post(server.url+'/api/devices/redeem',{data:{offer:(await offer.json()).offer,name:'语音复验'}});
   assert.ok(grant.ok());
   const {credential}=await grant.json();
   await page.addInitScript(value=>{window.crewbotDeviceToken=value;},credential);
 }
 await page.goto(server.url);
 if(!paired){
   await page.fill('#auth-token',token);
   await page.click('#auth-submit');
 }
 await page.locator('#contacts button').first().press('Enter');
 await page.locator('#voice-call').press('Enter');
 const seen=async selector=>page.locator(selector).last().waitFor({state:'visible',timeout:50000});
 const transcript=page.locator('#voice-transcript');
 const snapshot=async name=>{
   const dialog=page.locator('#voice-dialog');
   assert.ok(await dialog.evaluate(d=>d.scrollWidth<=d.clientWidth));
   images.set(name+'.png',await page.screenshot());
   images.set(name+'.txt',await dialog.ariaSnapshot()+'\n');
 };
 try{
  if(dictate){
    await seen('#voice-dictate');
    await page.locator('#voice-dictate').press('Enter');
    await page.waitForFunction(()=>document.getElementById('voice-goal').value.includes('\n'),null,{timeout:50000});
    const input=page.locator('#voice-goal'),raw=await input.inputValue();
    assert.equal(server.crew.recent().length,0);
    assert.match(raw,/签到/);
    await snapshot(long?'voice-draft':'voice-name');
    await input.fill('新建文件，内容是'+expected);
    await page.locator('#voice-file').press('Space');
    await page.locator('#voice-submit').press('Enter');
    console.log('已核对两段转写',JSON.stringify(raw),'目标正文',expected);
  }
  await seen('.voice-ack');
  if(clarify){
    await transcript.locator('.voice-ack ~ .voice-line').filter({hasText:'记录员：'}).waitFor({timeout:50000});
    assert.equal(server.crew.recent().length,0);
    await snapshot('voice-chat');
    await transcript.getByRole('button',{name:'更正并交办'}).press('Enter');
    const goal=page.locator('#voice-goal');
    await goal.waitFor();
    assert.ok((await transcript.innerText()).includes(await goal.inputValue()));
    await goal.fill('今天检查设备，请写一份日报。');
    await page.locator('#voice-submit').press('Enter');
    await transcript.locator('.voice-ack ~ .voice-ack ~ .voice-line').filter({hasText:'记录员：'}).waitFor({timeout:50000});
    assert.equal(server.crew.recent().length,1);
  }
  if(dictate){
    await page.getByRole('button',{name:'暂停播报'}).press('Enter');
    await page.getByRole('button',{name:'继续播报'}).press('Enter');
    assert.equal(server.crew.recent().length,1);
    console.log('暂停并继续同一段语音，仅一单');
  }
  let collect;
  if(needsFile){
    const [order]=server.crew.recent();
    assert.ok(order?.requireArtifact);
    let review=transcript;
    if(!paired){
      const opened=page.context().waitForEvent('page');
      await page.locator('.voice-ack a').tap();
      review=await opened;
    }
    await review.getByRole('button',{name:'允许一次',exact:true}).waitFor({timeout:45000});
    const {approval}=server.crew.get(order.id);
    assert.equal(approval.call.name,'create_file');
    assert.equal(approval.call.args.path,'report.txt');
    assert.equal(approval.call.args.content,expected);
    if(long){
      const started=Date.now();
      await sleep(93000);
      assert.equal(server.crew.get(order.id).state,'awaiting_approval');
      const db=new DatabaseSync(join(dataDir,'pangdun.sqlite'));
      try{
        assert.equal(db.prepare('UPDATE approvals SET expires_at=? WHERE approval_id=?')
          .run(new Date(Date.now()-1000).toISOString(),approval.approvalId).changes,1);
      }finally{db.close();}
      const renew=review.getByRole('button',{name:'重新提审原操作'});
      await renew.waitFor({timeout:8000});
      await renew.scrollIntoViewIfNeeded();
      await snapshot('voice-expired');
      await renew.press('Enter');
      await review.getByRole('button',{name:'允许一次',exact:true}).waitFor();
      const renewed=server.crew.get(order.id).approval;
      assert.notEqual(renewed.approvalId,approval.approvalId);
      assert.equal(renewed.argHash,approval.argHash);
      assert.equal(server.crew.events(order.id).filter(e=>e.event==='tool.call').length,0);
      console.log('实际等待毫秒',Date.now()-started,'人工设为过期后重新提审，没有自动执行');
    }
    if(paired) {
      assert.equal(await review.getByText(/始终允许/).count(),0);
      assert.equal(await review.getByLabel('完整写入内容').textContent(),approval.call.args.content);
      await review.getByRole('button',{name:'允许一次',exact:true}).scrollIntoViewIfNeeded();
      await snapshot(long?'voice-corrected':dictate?'voice-name-approved':'voice-review');
    }
    await review.getByRole('button',{name:'允许一次',exact:true}).tap();
    collect=async review=>{
      await review.locator('.work-badge').filter({hasText:'文件已核验'}).waitFor({timeout:50000});
      const download=review.waitForEvent('download');
      await review.locator('.work-card a[download]').first().tap();
      const bytes=await readFile(await (await download).path());
      assert.equal(bytes.toString(),approval.call.args.content);
      assert.equal(bytes.length,12);
      assert.equal(server.crew.events(order.id).filter(e=>e.event==='tool.call').length,1);
      console.log('PASS same voice ticket, approved file, actual download',order.id,bytes.length);
    };
    if(paired){
      await page.getByText('已允许这一次操作。').waitFor();
      assert.equal(await page.locator('#voice-dialog').isVisible(),true);
    } else {
      await collect(review);
      await review.close();
      await page.bringToFront();
    }
  }
  await transcript.locator('.voice-ack ~ .voice-line').filter({hasText:'记录员：',hasNotText:'需要你在任务中核对并批准'}).last().waitFor({timeout:50000});
  const [task]=server.crew.recent();
  assert.equal(task?.state,'completed');
  assert.equal(await transcript.locator('.voice-progress').count(),0);
  assert.ok((await transcript.innerText()).includes(task.id));
  await page.keyboard.press('Escape');
  await seen('.voice-summary-title');
  await page.getByText(/通话结束.*纪要已存会话/).first().waitFor({timeout:60000});
  await snapshot(clarify?"voice-reassigned":long?"voice-reviewed-result":dictate?"voice-name-result":paired?"voice-paired":needsFile?"voice-file":"voice-mobile");
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#voice-dialog').isVisible(),false);
  if(paired){
    await page.goto(server.url+'/work?task='+task.id);
    await collect(page);
  }
  assert.deepEqual(errors,[]);
  await mkdir(capture,{recursive:true});
  for(const [name,bytes] of images)await writeFile(join(capture,name),bytes);
  console.log('PASS',task.id,task.goal);
 }catch(e){
   console.error(errors,await page.locator('#voice-dialog').ariaSnapshot());
   throw e;
 }
}finally{
 voice.dispose();await browser?.close();await server?.close();
 await rm(dataDir,{recursive:true,force:true});
}
