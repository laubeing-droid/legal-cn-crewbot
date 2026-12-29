# 语音交办

在“同事”页启用语音，进入私聊，点“通话”并允许麦克风。电脑本机用回环地址，远程手机用私网 HTTPS。普通说话按聊天处理。要交办时说“安排任务，今天的工作是检查设备，请写一份日报”。也可用“交办”或“执行任务”开头。需要文件时说“安排文件任务，新建文件，内容是设备正常”。请先给岗位授予新建文件工具。停顿约一秒，核对转写和编号再挂断。没看到工单号时先查任务列表。不要用语音传递口令。

## 同音字和分段交办

姓名、地址或数字容易听错时，先点「口述任务」，等出现草稿框再说。可停顿后接着说，不用重复说「交办」。也可以单独说「安排文件任务」并停顿，等草稿出现后再说内容。转写会逐段追加，点文本框即可修改。核对全文、选择是否必须交付文件，最后点「确认交办」。同一份草稿只建一单，最多 8000 字。若恰有新片段到达，请核对后再提交。

草稿暂存在通话页，确认前不会送给岗位模型或写入纪要。选择豆包识别时，录音仍会发给语音提供商。放弃、关闭页面或刷新会丢弃未交办的草稿。断线时页面若仍在，请先复制文字并检查任务列表，避免重复交办。

普通说话仍按聊天处理，登记工单无需逐句额外确认。若起头听错而被当成聊天，点这一句的「更正并交办」，改好再发。前一条聊天记录仍保留。直接说「交办」后跟任务内容仍会立即派单。系统无法可靠猜出同音字的正确写法，重要任务建议先点「口述任务」。已经派错的任务请先停手，待审操作可拒绝。

## 打断、重拨和过期

说话或点「暂停播报」可打断播放，点「继续播报」从中断处接着听。播放进度只保留在当前通话中。暂停后最多再缓存一分钟新语音，超出的回复请看文字。打断不会取消已接收的工单。

通话超过 90 秒，工作单仍继续跟进。挂断后到任务页核对进度，重拨同一同事可找回该私聊里在办和待审的语音工作单。通话内可核对工具、目标和完整写入内容，选择「允许一次」或拒绝。若已过期，点「重新提审原操作」，重新核对后才能批准。旧审批编号不能再用。普通聊天的语音回执最多等待 90 秒。纪要由岗位模型整理，请以任务记录为准。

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
node integrations/voice/browser-check.mjs --clarify
node integrations/voice/browser-check.mjs --dictate
node integrations/voice/browser-check.mjs --long
```

- [普通交办](evidence/voice-mobile.png)的工单号为 31cb7720-d17d-467b-8752-06cfc5979541。识别把“工作是”听成“工作室”，把“请”听成“引”。也曾把“请交办”听成“新交办”而进入普通聊天。没有拿到工单号时，先核对转写和任务列表。
- [网页工单](evidence/voice-file.png) 95d85a92-09d1-4fc8-bd73-f6e288b5c002 从通话转到审批窗口，允许一次创建 report.txt。下载的 12 字节 UTF-8 内容恰好是“设备正常”，一次工具调用。
- 设备模式用主机签发的一次性配对码领取独立凭据，在 Chromium 模拟原生壳的凭据注入。工单 9852fb63-80ea-4b29-a3a2-4a74a3880715 直接在[通话中核对全文并审批](evidence/voice-review.png)，没有常驻授权入口。[回复和挂断纪要](evidence/voice-paired.png)仍在同一个窗口，随后在同一页领取文件，内容逐字相符。此项不验证 Android 麦克风或系统下载服务。
- 早期测试中一句误听的指令让模型把工单要求写进了待审正文。交付要求已移至系统指令，任务目标保留原文。模型仍可能理解错误。保存前请核对路径和正文，有误可拒绝并说明原因。

「口述任务」专项使用两段中文合成音和设备凭据。`--dictate` 先读回分段转写，确认没有工单，再模拟本人修改同音姓名并交办。输入音频使用「黎明签到」，核准文本为「李明签到」，测的是人工纠错流程，不评估模型的识别准确率。`--long` 另在待审状态真实等待 93 秒，然后把隔离测试库中该单的审批时间调整为已过期，检查重新提审不执行工具、仅新批准生效。两个入口都核对暂停和继续、同一张工单、实际下载和一次工具调用。可设置 `CREWBOT_VOICE_CAPTURE` 指定截图和辅助功能树的输出目录。

工单 54f782ba-665a-4bd3-a39c-e75e167da864 用 `--dictate` 复验，从[草稿中的「黎明签到」](../integrations/voice/evidence/voice-name.png)改为[待审批正文「李明签到」](../integrations/voice/evidence/voice-name-approved.png)，继续播报后批准并下载，内容与改后文字一致。

本次曾把「安排任务」听成「单排任务」，直接派单检查失败一次，复跑通过。现已在通话中明确显示「普通聊天 · 未派工作单」。`--clarify` 直接用一条普通语音进入这个分支，先验证工作单数量为零，再用键盘将[聊天原文](../integrations/voice/evidence/voice-chat.png)更正并交办，确认[新工作单与纪要](../integrations/voice/evidence/voice-reassigned.png)均可见。工单 f495678d-7c45-4582-b671-d59f670ad07a 用的是生成日报示例的岗位，未实际操作设备。

长通话实测工单 ef9577f6-77ed-4c44-84b9-0683cfe9f32a 的[两段草稿](../integrations/voice/evidence/voice-draft.png)还出现「印件文件」「内容市名名签到」等误写。人工核对后提交，等待和提审共 94.36 秒。[过期提示](../integrations/voice/evidence/voice-expired.png)出现后重新提审，[核对路径和正文](../integrations/voice/evidence/voice-corrected.png)，批准一次后收到[结果与纪要](../integrations/voice/evidence/voice-reviewed-result.png)。实测下载的 report.txt 为「李明签到」共 12 字节。截图同目录的同名 .txt 为该时刻的辅助功能树。`node --test test/voice*.test.mjs` 还用模拟豆包和测试岗位断线重拨，校验不同岗位互不接续、旧审批号失效、原单只执行一次。
