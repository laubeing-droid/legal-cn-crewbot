import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 岗位级语音通话前端落点（豆包 S2S /api/voice 契约 + W8 增补）：tickets-ui 同款源码 match
// 静态断言——不动 ui-fixture / static-pages，也不依赖真实浏览器与麦克风。
const source = async path => readFile(new URL(path, import.meta.url), 'utf8');
const nodeCheck = path => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['--check', fileURLToPath(new URL(path, import.meta.url))], { stdio: 'pipe', windowsHide: true });
  let err = '';
  child.stderr.on('data', part => { err += part; });
  child.on('exit', code => code === 0 ? resolve() : reject(new Error(path + ' 语法检查失败：' + err)));
});

test('app.js 通过 node --check', async () => {
  await nodeCheck('../public/app.js');
});

test('index.html：通话按钮与浮层骨架齐备', async () => {
  const index = await source('../public/index.html');
  assert.match(index, /id="voice-call"/, '会话头部有「通话」按钮');
  assert.match(index, /id="voice-dialog"/, '通话浮层（全屏遮罩骨架）');
  assert.match(index, /id="voice-avatar"/, '浮层大头像');
  assert.match(index, /id="voice-timer"/, '计时器');
  assert.match(index, /id="voice-status"/, '状态行（连接中/通话中/已结束）');
  assert.match(index, /id="voice-error"/, '权限被拒/不支持时的原因行');
  assert.match(index, /id="voice-transcript"/, '实时转写滚动区');
  assert.match(index, /id="voice-hangup"/, '「挂断」按钮');
});

test('app.js：麦克风采集、16k 上行、24k 下行、/api/voice 连接与半双工', async () => {
  const app = await source('../public/app.js');
  assert.match(app, /getUserMedia/, '麦克风采集入口');
  assert.match(app, /channelCount:1, echoCancellation:true, noiseSuppression:true/, '采集约束按契约');
  assert.match(app, /VOICE_UP_RATE = 16000/, '上行重采样 16kHz');
  assert.match(app, /VOICE_DOWN_RATE = 24000/, '下行 PCM 24kHz');
  assert.match(app, /\/api\/voice\?nonce=" \+ encodeURIComponent\(nonce\)/, '单次凭证建立 WS');
  assert.doesNotMatch(app,/voice\?token=/);
  assert.match(app, /JSON\.stringify\(\{event:"start"\}\)/, '连接后先发 start');
  assert.match(app, /JSON\.stringify\(\{event:"stop"\}\)/, '挂断发 stop');
  assert.match(app, /VOICE_FRAME_SAMPLES = 320/, '20ms 切帧（320 样本）');
  assert.match(app, /640 字节\/包/, '每包 640 字节');
  assert.match(app, /voiceResample\(/, '采集重采样到 16k');
  // 半双工：播放期间 uplinkOpen=false 暂停上行采集，播完自动恢复。
  assert.match(app, /半双工：播放期间暂停上行采集/, '半双工切换标记（暂停）');
  assert.match(app, /voice\.uplinkOpen = true; \/\/ 半双工：下行播完，自动恢复上行采集/, '半双工切换标记（恢复）');
});

test('app.js：summary/纪要扩展与浮层收口', async () => {
  const app = await source('../public/app.js');
  assert.match(app, /event === "summary"/, '纪要全文控制帧');
  assert.match(app, /event === "summary_audio_done"/, '纪要音频收尾帧');
  assert.match(app, /通话纪要/, '转写区追加「通话纪要」段落');
  assert.match(app, /voiceWavHeader\(/, 'WAV 头解析（头在第一帧）');
  assert.match(app, /RIFF/, 'RIFF 校验');
  assert.match(app, /voice\.playQueue\.push\(buf\)/, '纪要音频走同一播放队列');
  assert.match(app, /生成纪要中…/, '状态行：生成纪要中');
  assert.match(app, /纪要已生成，正在播报/, '状态行：正在播报');
  assert.match(app, /通话结束 · " \+ voiceClock\(voice\.seconds\)[\s\S]*?纪要已存会话/, '播完落「通话结束 · 时长 · 纪要已存会话」');
  assert.match(app, /summaryMaybeFinish\(/, '收到 summary_audio_done 且队列播完才收口（浮层不提前关）');
});

test('app.js：语音交办 ack chip、说话打断播报、豆包回复不再透传', async () => {
  const app = await source('../public/app.js');
  assert.match(app, /event === "ack"/, 'host→client ack 控制帧');
  assert.match(app, /已记下 · 工单号 " \+ ticketId/, '确认 chip：已记下 · 工单号 XXXX');
  assert.match(app, /event === "transcript"/, '转写帧（中间+终稿同帧带 final 标记）');
  assert.match(app, /if \(msg\.final\) return addVoiceLine\("user", msg\.text\)/, '终稿判定');
  assert.match(app, /voiceInterruptPlayback\(\); \/\/ 说话自动打断播报/, '打断标记：中间转写一出现即打断');
  assert.match(app, /voice\.playQueue = \[\]; \/\/ 打断清队列标记/, '打断清空播放队列');
  assert.match(app, /voice\.uplinkOpen = true; \/\/ 半双工暂停解除，恢复采集/, '打断即恢复上行采集');
  assert.doesNotMatch(app, /reply_delta/, '豆包对话回复不再透传（reply_delta 已删）');
  assert.doesNotMatch(app, /appendVoiceDelta/, 'reply_delta 展示逻辑已删');
});

test('mobile：麦克风权限（Manifest 声明 + 壳内动态授权桥）', async () => {
  const manifest = await source('../mobile/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /<uses-permission android:name="android\.permission\.RECORD_AUDIO" \/>/, 'Manifest 声明 RECORD_AUDIO');
  const main = await source('../mobile/app/src/main/java/app/crewbot/shell/MainActivity.java');
  assert.match(main, /onPermissionRequest/, 'WebChromeClient 权限请求入口');
  assert.match(main, /RESOURCE_AUDIO_CAPTURE/, '音频采集资源映射');
  assert.match(main, /requestPermissions\(/, 'Android 运行时权限动态请求');
  assert.match(main, /request\.grant\(/, '授权后 grant 回 WebView');
  const build = await source('../mobile/BUILD.md');
  assert.match(build, /RECORD_AUDIO/, 'BUILD.md 记录新权限与用途');
  assert.match(build, /真机未验，等设备/, '真机手测清单如实标注未验');
});
