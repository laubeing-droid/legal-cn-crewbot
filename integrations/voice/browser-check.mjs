// 使用真实 Chromium 麦克风采集链路，音源由本机合成，测试不请求硬件权限。
import {createRequire} from 'node:module';
import {localVoice} from './local.mjs';
import {startServer} from '../../src/server.mjs';
import {mkdtemp,rm,writeFile,mkdir,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
const {chromium}=createRequire(import.meta.url)('playwright');
assert.ok(process.env.CREWBOT_LOCAL_VOICE);
const dataDir=await mkdtemp(join(tmpdir(),'voice-browser-'));
const token=randomUUID(),file=join(dataDir,'input.wav');
const voice=localVoice(process.env.CREWBOT_LOCAL_VOICE);
const paired=process.argv.includes('--paired');
const needsFile=paired || process.argv.includes('--file');
let browser,server;
try{
 const spoken=await voice.tts({text:needsFile?'安排文件任务，新建文件，内容是设备正常。':'安排任务，今天的工作是检查设备，请写一份日报。'});
 voice.dispose();
 const rate=spoken.readUInt32LE(24);
 const wav=Buffer.concat([spoken.subarray(0,44),Buffer.alloc(2*rate),spoken.subarray(44),Buffer.alloc(6*rate)]);
 wav.writeUInt32LE(wav.length-8,4);wav.writeUInt32LE(wav.length-44,40);
 await writeFile(file,wav);
 const bot={id:'writer',name:'记录员',backend:'api',role:'用一句话给出中文日报示例。',primary:true,
  baseUrl:'http://127.0.0.1:19891/v1',model:'Qwen3-0.6B',protocol:'chat',maxOutputTokens:256,voice:{provider:'doubao-realtime'}};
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
 try{
  await seen('.voice-ack');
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
    assert.equal(approval.call.args.content,'设备正常');
    if(paired) {
      assert.equal(await review.getByText(/始终允许/).count(),0);
      assert.equal(await review.getByLabel('完整写入内容').textContent(),approval.call.args.content);
      await mkdir('dist',{recursive:true});
      await review.getByRole('button',{name:'允许一次',exact:true}).scrollIntoViewIfNeeded();
      await page.screenshot({path:'dist/voice-review.png'});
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
  assert.ok((await transcript.innerText()).includes(task.id));
  await page.keyboard.press('Escape');
  await seen('.voice-summary-title');
  await mkdir('dist',{recursive:true});
  await page.getByText(/通话结束.*纪要已存会话/).first().waitFor({timeout:60000});
  await page.screenshot({path:paired?"dist/voice-paired.png":needsFile?"dist/voice-file.png":"dist/voice-mobile.png"});
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#voice-dialog').isVisible(),false);
  if(paired){
    await page.goto(server.url+'/work?task='+task.id);
    await collect(page);
  }
  assert.deepEqual(errors,[]);
  console.log('PASS',task.id,task.goal);
 }catch(e){
   console.error(errors,await page.locator('#voice-status').innerText(),await transcript.innerText());
   throw e;
 }
}finally{
 voice.dispose();await browser?.close();await server?.close();
 await rm(dataDir,{recursive:true,force:true});
}
