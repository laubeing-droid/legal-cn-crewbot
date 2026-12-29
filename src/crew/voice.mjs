import { randomUUID } from 'node:crypto';
import { openDoubaoVoice } from './voice-doubao.mjs';

// 语音通话会话管理器：豆包只当耳朵（流式 ASR + 原生打断），大脑与手脚全程是主 Agent 岗位。
// 普通终稿送入聊天。明确说“交办”时建工作单，沿用工作台的权限和审批。
// 聊天最多等 90 秒。工作单在通话中持续跟进，再次接通时按同一私聊和岗位找回在办单。
// 451 首字打断只通知客户端停播，不取消已提交工单（停手是显式动作，走工单台）。
// 挂断后：全程转写整包出纪要（≤60s）+ TTS 播报 + 时长留痕（纪要已生成/未生成原因）。
// 主机↔客户端协议：二进制帧 = PCM 16k 上行 / WAV 分段下行（TTS/纪要音频）；JSON 控制帧走
// onClientText（start/stop）与 onDoubao（started/transcript/ack/reply/interrupted/summary/
// summary_audio_done/stopped/error）。

const RECEIPT_MAX = 300;
const POLL_INTERVAL_MS = 1000;
const RECEIPT_TIMEOUT_MS = 90_000;
const SUMMARY_TIMEOUT_MS = 60_000;
const TTS_TIMEOUT_MS = 30_000;
const DEEPSEEK_TTS_ENDPOINT = 'https://api.deepseek.com/v1/tools/tts';
const SUMMARY_PROMPT = '请把以下通话转写整理成简明纪要（聊了什么/定了什么/要办什么），不要加戏：\n';

// DeepSeek TTS：响应体即音频流（WAV）；失败/截断如实抛错，调用方降级为只出文字。
export async function deepseekTts({ key, text, voiceId = 'stella', endpoint = DEEPSEEK_TTS_ENDPOINT, fetchImpl = fetch, signal }) {
  if (!key) throw new Error('TTS 未配置：岗位 keyEnv 未指向可用密钥');
  const res = await fetchImpl(endpoint, {
    method: 'POST', redirect:'error',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({ text, voice_id: voiceId, format: 'wav' }),
    signal: signal ?? AbortSignal.timeout(TTS_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error('TTS 请求失败：HTTP ' + res.status);
  const wav = Buffer.from(await res.arrayBuffer());
  if (wav.length < 44 || wav.toString('latin1', 0, 4) !== 'RIFF') throw new Error('TTS 响应不是有效 WAV（疑似失败或截断）');
  return wav;
}

export function createVoiceHub({ core, crew, botFor, emit = () => {}, env = process.env, openProvider = openDoubaoVoice, tts = deepseekTts, dispose, maxActive = 8 } = {}) {
  const sessions = new Map();

  const fail = (conn, message) => {
    conn.sendText(JSON.stringify({ event: 'error', message }));
    conn.close(1008, 'rejected');
  };

  function connect({ conn, roomId, botId }) {
    const bot = botFor(botId);
    if (!bot) return fail(conn, '岗位不存在');
    if (!bot.voice || bot.voice.provider !== 'doubao-realtime') return fail(conn, '该岗位未配置语音通道');
    const room = core.getRoom(roomId);
    if (!room || !room.members.includes(botId)) return fail(conn, '会话不存在或岗位不在会话中');
    if (sessions.size >= maxActive) return fail(conn, '语音通话数已达上限');
    const s = session({ conn, roomId, botId, bot });
    sessions.set(s.id, s);
  }

  function session({ conn, roomId, botId, bot }) {
    const id = randomUUID();
    let phase = 'idle'; // idle → starting → live → ended
    let startedAt = null;
    let ended = false;
    let connClosed = false;
    let adapter = null;
    let userSeq = 0;
    let draft = null;
    const polls = new Set();
    const archive = []; // {role:'user'|'assistant', text} —— 纪要素材

    const send = obj => { if (!connClosed) conn.sendText(JSON.stringify(obj)); };
    const sendErr = message => send({ event: 'error', message });
    const ttsKey = () => {
      if (tts !== deepseekTts) return env[bot.keyEnv];
      if (env.DEEPSEEK_TTS_KEY) return env.DEEPSEEK_TTS_KEY;
      // 兼容服务和本地模型的凭据绝不能转交给另一家服务。
      if (bot.backend === 'api' && new URL(bot.baseUrl || 'https://api.deepseek.com').origin === 'https://api.deepseek.com')
        return env[bot.keyEnv || 'DEEPSEEK_API_KEY'];
    };
    let playback=0;

    const pushWav = wav => { if (!connClosed) conn.sendBinary(wav); };

    const speak = async (text) => {
      try {
        const turn=playback;
        const data=await tts({ key: ttsKey(), text });
        if (!ended && turn===playback) {
          send({event:'audio_start'});
          pushWav(data);
        }
      } catch (e) {
        // TTS 失败如实降级：文字照发，只少一段音频；留痕不静默。
        emit('voice.tts_failed', { sessionId: id, roomId, stage: 'call', error: String(e?.message ?? e).slice(0, 200) });
      }
    };

    function pollTicket(taskId, timeoutMs, onDone, work=false) {
      const begin = Date.now();
      let timer = null, announced, extended=false;
      const finish = value => {
        clearInterval(timer);
        polls.delete(timer);
        onDone(value);
      };
      timer = setInterval(() => {
        let task;
        try { task = work ? crew.get(taskId) : core.getTask(taskId); } catch { return finish(''); }
        if(!task)return finish('');
        if(work && (task.approval || task.reviewId)){
          const review=task.reviewId?'expired:'+task.reviewId:task.approval.approvalId;
          if(review!==announced){
            announced=review;
            send({event:'approval',ticketId:taskId,text:task.reviewId?'原审批已失效，请重新提审。':'需要你在任务中核对并批准。挂断后也可以处理。'});
          }
          return;
        }
        if(announced){send({event:'review_closed',ticketId:taskId});announced=null;}
        if ((task?.state ?? task?.status) === 'completed') return finish(task.result ?? '');
        if (['blocked','failed','cancelled','stopped'].includes(task.state ?? task.status)){
          if(work)send({event:'reply',ticketId:taskId,text:task.state==='stopped'?'任务已停手。':'任务没有完成，请在任务中查看原因并处理。'});
          return finish('');
        }
        if (Date.now() - begin > timeoutMs){
          if(!work)return finish('');
          if(!extended)send({event:'progress',ticketId:taskId,text:'任务仍在办理，挂断后可在任务页继续查看。'});
          extended=true;
        }
      }, POLL_INTERVAL_MS);
      timer.unref();
      polls.add(timer);
      return timer;
    }

    function follow(task,work,resumed=false,draftId) {
      send({event:'ack',ticketId:task.id,kind:work?'work':'chat',resumed,draftId,
        ...(resumed?{goal:task.goal}:{})});
      if(!resumed)void speak(dispose ? (work?'已记下。':'按聊天接收。') : `已记下，工单号 ${task.id}。`+(work?'':'仅作聊天。'));
      pollTicket(task.id, RECEIPT_TIMEOUT_MS, result => {
        const receipt = String(result ?? '').trim().slice(0, RECEIPT_MAX);
        if (!receipt) return;
        archive.push({ role: 'assistant', text: receipt });
        send({ event: 'reply', ticketId:task.id, final: true, text: receipt });
        void speak(receipt);
      },work);
    }

    const notice = message => send({event:'notice',message});
    function openDraft(requireArtifact=false) {
      draft={draftId:randomUUID(),revision:0,requireArtifact};
      send({event:'draft',...draft,text:''});
    }
    function submit(text,order) {
      const draftId=draft?.draftId;
      const requestId='voice:'+id+':'+(draftId??'u'+(++userSeq));
      let task;
      try {
        if(!botFor(botId))return notice('该岗位已删除');
        task = order
          ? crew.submit({roomId,botId,requestId,...order})
          : core.submit({roomId,botId,text:text.slice(0,16000),requestId});
      }catch(e){return notice('未确认接单，请核对任务列表。'+String(e?.message??e).slice(0,200));}
      if(draftId)send({event:'transcript',final:true,text});
      draft=null;
      archive.push({role:'user',text});
      follow(task,!!order,false,draftId);
    }
    function handleFinal({text,cut}) {
      if(typeof text!=='string'||!text.trim())return;
      // Never guess a homophone. In dictation mode every segment belongs to
      // one editable instruction, regardless of trigger words or punctuation.
      const order=/^(?:请)?(安排文件任务|交办文件任务|交办|安排任务|执行任务)[\s，,:：。]*([\s\S]*)$/u.exec(text.trim());
      const requireArtifact=order?.[1].endsWith('文件任务')??false;
      if(!draft && (cut || (order&&!order[2]) || (order&&order[2].length>8000)))openDraft(requireArtifact);
      if(draft){
        const fragment=!draft.revision&&order?order[2]:text;
        if(fragment){
          draft.revision++;
          send({event:'draft',...draft,text:fragment});
        }
        return;
      }
      send({event:'transcript',final:true,text});
      submit(text,order&&{goal:order[2],requireArtifact});
    }

    // 挂断后：纪要工单 + TTS 播报 + 时长留痕。纪要出不来不影响转写已落账。
    async function summarize(minutes) {
      const transcript = archive.map(l => (l.role === 'user' ? '用户：' : '助手：') + l.text).join('\n');
      let note;
      if (!transcript) {
        note = `［语音通话 ${minutes} 分钟；纪要未生成：无对话内容］`;
      } else {
        let summary = null, reason = null;
        try {
          const task = core.submit({ roomId, botId, text: (SUMMARY_PROMPT + transcript).slice(0, 16000), requestId: `voice:${id}:summary` });
          summary = await new Promise(resolve => pollTicket(task.id, SUMMARY_TIMEOUT_MS, resolve));
          if (!summary) reason = core.getTask(task.id)?.status === 'failed' ? '纪要工单执行失败' : '纪要工单超时未完成';
        } catch (e) {
          reason = '纪要工单提交失败：' + String(e?.message ?? e).slice(0, 120);
        }
        if (summary) {
          send({ event: 'summary', text: summary });
          const wav = await (async () => { try { return await tts({ key: ttsKey(), text: summary }); } catch (e) { emit('voice.tts_failed', { sessionId: id, roomId, stage: 'summary', error: String(e?.message ?? e).slice(0, 200) }); return null; } })();
          if (wav) {
            pushWav(wav);
            send({ event: 'summary_audio_done' });
          }
          note = `［语音通话 ${minutes} 分钟；纪要已生成${wav ? '' : '；语音播报未成：TTS 失败'}］`;
        } else {
          sendErr('通话纪要未生成：' + reason);
          note = `［语音通话 ${minutes} 分钟；纪要未生成：${reason}］`;
        }
      }
      try {
        core.recordCall({ roomId, botId, text: note, requestId: `voice:${id}:note` });
      } catch (e) {
        emit('voice.note_failed', { sessionId: id, roomId, error: String(e?.message ?? e).slice(0, 200) });
      }
    }

    function end() {
      if (ended) return;
      ended = true;
      for (const timer of polls) clearInterval(timer);
      polls.clear();
      try { adapter?.stop(); } catch {}
      send({ event: 'stopped' });
      const minutes = startedAt ? Math.max(1, Math.round((Date.now() - startedAt) / 60000)) : null;
      const tail = minutes === null
        ? Promise.resolve()
        : summarize(minutes);
      void tail.catch(e => emit('voice.note_failed', { sessionId: id, roomId, error: String(e?.message ?? e).slice(0, 200) }));
      void tail.catch(()=>{}).finally(() => {
        if (!connClosed) conn.close(1000, 'call ended');
        sessions.delete(id);
      });
    }

    function beginDoubao() {
      const appId = env.DOUBAO_VOICE_APP_ID;
      const accessKey = bot.voice.keyEnv ? env[bot.voice.keyEnv] : env.DOUBAO_VOICE_ACCESS_KEY;
      phase = 'starting';
      try {
        adapter = openProvider({
          config: {
            appId, accessKey,
            model: bot.voice.model,
            botName: bot.name,
            systemRole: bot.role || '',
            endpoint: env.DOUBAO_VOICE_ENDPOINT || undefined,
          },
          onEvent: onDoubao,
        });
      } catch (e) {
        phase = 'idle';
        sendErr('语音通道启动失败：' + String(e?.message ?? e).slice(0, 200));
      }
    }

    // 豆包侧事件入口（外边界）：任何异常转错误帧，不炸进程。
    function onDoubao(type, payload) {
      try {
        if(ended)return;
        if (type === 'started') {
          if(phase==='live')return;
          phase = 'live';
          startedAt ??= Date.now();
          send({ event: 'started' });
          for(const item of crew?.recent?.(roomId)??[]){
            if(item.botId===botId && item.roomId===roomId && item.requestId?.startsWith('voice:') &&
              (['queued','running','awaiting_approval','stopping'].includes(item.state)||item.reviewId))
              follow(item,true,true);
          }
        } else if (type === 'transcript.delta') {
          send({ event: 'transcript', final: false, text: payload.text });
        } else if (type === 'transcript.completed') {
          handleFinal(payload);
        } else if (type === 'interrupted') {
          playback++;
          send({ event: 'interrupted' }); // 只停播放，不动已提交的工单
        } else if (type === 'audio.delta') {
          // 豆包自己的 TTS 音频：丢弃不转发（大脑是主 Agent，不是豆包）。
        } else if (type === 'error') {
          sendErr(String(payload?.message ?? '语音通道出错').slice(0, 300));
        } else if (type === 'closed') {
          end();
        }
      } catch (e) {
        sendErr('语音通道内部错误：' + String(e?.message ?? e).slice(0, 200));
      }
    }

    // 客户端控制帧入口（外边界）：JSON 解析与分发，异常转错误帧。
    function onClientText(raw) {
      let msg;
      if(ended)return;
      try { msg = JSON.parse(raw); } catch { return sendErr('控制帧 JSON 无效'); }
      try {
        if (msg.event === 'start') {
          if (phase !== 'idle') return sendErr('通话已在进行或已结束');
          beginDoubao();
        } else if (msg.event === 'stop') {
          end();
        } else if (phase==='live' && msg.event==='dictate') {
          if(draft)return notice('已经在口述任务，请核对当前草稿。');
          playback++;
          openDraft();
        } else if (phase==='live' && ['discard','submit'].includes(msg.event)) {
          if(!draft||draft.draftId!==msg.draftId||draft.revision!==msg.revision)
            return notice('转写已更新或已处理。请核对最新内容。');
          if(adapter?.pending)return notice('还有语音正在识别，请等转写结束。');
          if(msg.event==='discard'){
            draft=null;send({event:'draft_closed'});
          }else if(msg.confirmed===true&&typeof msg.text==='string'&&msg.text.trim()&&msg.text.length<=8000&&typeof msg.requireArtifact==='boolean'){
            submit(msg.text.trim(),{goal:msg.text.trim(),requireArtifact:msg.requireArtifact});
          }else notice('请核对任务内容，最多 8000 字。');
        } else {
          sendErr('未知控制事件');
        }
      } catch (e) {
        sendErr('控制事件处理失败：' + String(e?.message ?? e).slice(0, 200));
      }
    }

    function onClientBinary(buf) {
      try {
        if (phase !== 'live') return sendErr('通话尚未开始，请先发送 start');
        adapter.sendAudio(buf);
      } catch (e) {
        sendErr('上行音频被拒：' + String(e?.message ?? e).slice(0, 200));
      }
    }

    conn.on('text', onClientText);
    conn.on('binary', onClientBinary);
    conn.on('close', () => { connClosed = true; end(); });
    return { id, end };
  }

  function close() {
    for (const s of [...sessions.values()]) { try { s.end(); } catch {} }
    dispose?.();
  }

  return { connect, close, size: () => sessions.size };
}
