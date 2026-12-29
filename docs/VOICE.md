# 语音交办

在“同事”页启用语音，进入私聊，点“通话”并允许麦克风。电脑本机用回环地址，远程手机用私网 HTTPS。普通说话按聊天处理。要交办时说“安排任务，今天的工作是检查设备，请写一份日报”。也可用“交办”或“执行任务”开头。停顿约一秒，核对转写和编号再挂断。没看到工单号时先查任务列表。不要用语音传递口令。

说话可打断当前播放。已收到的工单保留，点任务里的停手才能取消。需要审批的动作仍然等待本人确认，挂断后能处理。超过 90 秒才完成的任务请在任务页查回执。纪要由该岗位模型整理，不能代替原始回执。

## 本机识别和播报

在仓库根目录执行。需 Node 26、npm、Bash、curl、tar、bzip2 和 sha256sum。两个模型下载约 245 MB，含压缩包共需约 500 MiB，另需平台的原生库。模型只下载到个人目录，不随包分发。使用前核对各自的许可和用途。

```sh
npm ci --prefix integrations/voice --omit=dev --ignore-scripts
export CREWBOT_LOCAL_VOICE="$HOME/.cache/crewbot/speech"
bash integrations/voice/models.sh
# 启动本地模型后验收
node integrations/voice/check.mjs
```

[本地模型启动方式](LOCAL-MODEL.md)。默认检查本机 19891 端口的 Qwen3-0.6B。其他回环模型可设置 CREWBOT_TEST_MODEL_URL 与 CREWBOT_TEST_MODEL。正式使用时在同一环境按 README 启动。Windows 可用 Git Bash 下载，PowerShell 启动前把 CREWBOT_LOCAL_VOICE 设为对应目录。便携版默认不含该可选引擎。

设置变量后本机覆盖所有已启用语音的岗位。语音进程按短句静音断句，推理失败不会自动上传声音。若岗位仍选择远端模型，转写文字和纪要请求将发给它。

复用 [Tobs vad.ts](https://github.com/BotHarness/DeepSeekBot/blob/4e5310f518647bb5f82009b66d7cf8cd973e151f/packages/core/src/voice/vad.ts)，以 Node 26 stripTypeScriptTypes 去掉类型，MIT 原许可在 public/vad.js。可选 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) Node 2.0.4，Apache-2.0。使用其发布的 Paraformer 中文量化模型和 [MeloTTS](https://github.com/myshell-ai/MeloTTS) 中英模型。下载地址和实测散列在 integrations/voice/models.sh。语音模型与引擎许可分开，未将 Paraformer 权重许可推定为引擎许可。

## 豆包流式识别与 DeepSeek 播报

取消 CREWBOT_LOCAL_VOICE。从主机安全凭据配置注入 DOUBAO_VOICE_APP_ID、DOUBAO_VOICE_ACCESS_KEY。可另配 DEEPSEEK_TTS_KEY，或使用指向 DeepSeek 官方接口的岗位凭据。豆包接收语音，播报端接收文字，模型、转写和播报可能分别计费。实测前确认端点和账户额度。

启动上面的本地文字模型，准备本人授权的短音频，开头说“安排任务”，时长小于 30 秒。下列检查会发给真实豆包，配置了 DEEPSEEK_TTS_KEY 时也会请求真实播报。不要使用私人工作内容。

```sh
ffmpeg -i sample.wav -ac 1 -ar 16000 -f s16le order.pcm
node integrations/voice/check.mjs --doubao order.pcm
```

## 实际检查

Linux 云机用 MeloTTS 合成输入，经 20 ms PCM 帧、WebSocket、Tobs 断句、Paraformer、Qwen3-0.6B、工单和纪要返回。工单 959448a5-a61f-4651-a9e1-0c6abc73c183，识别为“安排任务今天的工作是检查设备仅写一份日报”，其中“请”误作“仅”。回执与原工单内容一致，纪要 18 字，收取三段 WAV，分别为 56364、275500、260760 字节。首次测试另有“请交办”识成“新交办”而进入普通聊天，保留明确前缀规则以免误操作。未测试真人麦克风、物理扬声器或真实豆包账号。带审批写文件的协议测试用模拟豆包和合成岗位，命令为 `node --test test/voice*.test.mjs`。

### 浏览器采集实测

已安装 Node Playwright 和 Chromium，且启动了上述本机模型时，还可运行 `CREWBOT_BROWSER=/usr/bin/chromium node integrations/voice/browser-check.mjs`。脚本将合成 WAV 接入 Chromium 的模拟麦克风，走网页实际采集、重采样、一次性鉴权和后台工单，按 Esc 挂断，等播报结束再关闭弹窗。通过后截图在 dist/voice-mobile.png。[触摸视口实际截图](evidence/voice-mobile.png)记录了本次工单 d89d5d71-5b5f-4fb9-97b8-1b1f483c49db。转写将“工作是”误作“工作室”，小模型也可能只复述任务。重要内容请核对后再授权。
