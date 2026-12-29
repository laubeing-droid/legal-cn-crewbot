# 语音交办

在“同事”页启用语音，进入私聊，点“通话”并允许麦克风。电脑本机用回环地址，远程手机用私网 HTTPS。普通说话按聊天处理。要交办时说“安排任务，今天的工作是检查设备，请写一份日报”。也可用“交办”或“执行任务”开头。需要文件时说“安排文件任务，新建文件，内容是设备正常”。请先给岗位授予新建文件工具。停顿约一秒，核对转写和编号再挂断。没看到工单号时先查任务列表。不要用语音传递口令。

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

Linux 云机使用 MeloTTS 合成中文音频，经 20 ms PCM 帧、WebSocket、Tobs 断句、Paraformer、Qwen3-0.6B、工单和纪要返回。工单 6a9b7382-52ae-4b59-bac7-e68154903580 实测打断播报后工单保留，收到三段 WAV，纪要 17 字。未测试真人麦克风、物理扬声器或真实豆包账号。带审批写文件的豆包协议检查用模拟服务和合成岗位，命令为 `node --test test/voice*.test.mjs`。

### 浏览器采集和文件交办

需 Node Playwright、Chromium、上述语音资源和本机模型。脚本把合成 WAV 送入 Chromium 的模拟麦克风，经过实际网页采集、重采样、一次性鉴权和后台工单，按 Esc 挂断，等待播报和纪要。截图保存在 dist 目录。

```sh
export CREWBOT_BROWSER=/usr/bin/chromium
node integrations/voice/browser-check.mjs
node integrations/voice/browser-check.mjs --file
node integrations/voice/browser-check.mjs --paired
```

- [普通交办](evidence/voice-mobile.png)的工单号为 31cb7720-d17d-467b-8752-06cfc5979541。识别把“工作是”听成“工作室”，把“请”听成“引”。也曾把“请交办”听成“新交办”而进入普通聊天。没有拿到工单号时，先核对转写和任务列表。
- [网页工单](evidence/voice-file.png) 95d85a92-09d1-4fc8-bd73-f6e288b5c002 从通话转到审批窗口，允许一次创建 report.txt。下载的 12 字节 UTF-8 内容恰好是“设备正常”，一次工具调用。
- 设备模式用主机签发的一次性配对码领取独立凭据，在 Chromium 模拟原生壳的凭据注入。工单 9852fb63-80ea-4b29-a3a2-4a74a3880715 直接在[通话中核对全文并审批](evidence/voice-review.png)，没有常驻授权入口。[回复和挂断纪要](evidence/voice-paired.png)仍在同一个窗口，随后在同一页领取文件，内容逐字相符。此项不验证 Android 麦克风或系统下载服务。
- 早期测试中一句误听的指令让模型把工单要求写进了待审正文。交付要求已移至系统指令，任务目标保留原文。模型仍可能理解错误。保存前请核对路径和正文，有误可拒绝并说明原因。
