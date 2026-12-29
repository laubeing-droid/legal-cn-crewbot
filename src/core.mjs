import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import { LEDGER_DDL } from './ledger.mjs'

const ID = /^[A-Za-z0-9_-]{1,64}$/
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/
const LIMITS = Object.freeze({ text: 16_000, result: 64_000, historyRows: 40, historyChars: 32_000, checkpoint: 32_000, page: 100, groups: 200, queue: 100 })
// W3 A9 聊天侧纪要：单条上限与生成请求的时限/指令文案。
const SUMMARY_PROMPT = '把同会话早期消息压缩成一条纪要：保留已确认的事实、结论与未尽事项，不逐字复制原文，不添加新内容。'
const SUMMARY_MAX = 4000
const SUMMARY_TTL_MS = 60_000
const TIMEOUT = '等待执行结果超时，已请求停止；远端结果未知。'
const FAILED = '执行未能交付结果。检查连接或设置后，可手动继续。'
const STOP_QUEUED = '已停手：任务尚未开始，不会执行。'
const STOP_RUNNING = '已停止等待；提供方可能已经收到请求，继续前请先核对。'
const fail = (status, message) => { throw Object.assign(new Error(message), { status, statusCode: status }) }
const now = () => new Date().toISOString()
const tidy = (value, max, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(400, label)
  return value.trim()
}
const sha256 = value => createHash('sha256').update(value).digest('hex')

// API 兼容：聊天任务沿用 status/result 字段名；六态存于 tickets.state/final。
const TASK_FIELDS = `id, request_id requestId, kind, room_id roomId, bot_id botId, goal text, state status, attempt,
  final result, error, block_reason blockReason, created_at createdAt, updated_at updatedAt,
  (SELECT l.to_id FROM ticket_links l WHERE l.from_id=tickets.id AND l.relation='handoff' LIMIT 1) sourceTaskId`
const MSG_FIELDS = `id, bot_id botId, role, text, created_at createdAt, task_id taskId, reply_to_id replyToId, is_fork isFork, attachments`
const parseMaybeJson = value => { try { return JSON.parse(value) } catch { return null } }
const DDL = LEDGER_DDL

/**
 * One server process must own the database. The adapter receives a stable operationId,
 * the same saved conversation snapshot on retry, and explicit checkpoint support.
 */
export function createCore({ dbPath, bots, run, emit = () => {}, stepTimeoutMs = 120_000, commitAttachments = null }) {
  if (!Array.isArray(bots) || !bots.length || bots.length > 100 || typeof run !== 'function') {
    throw new TypeError('bots 与 run 必填，bots 上限为 100')
  }
  if (!Number.isSafeInteger(stepTimeoutMs) || stepTimeoutMs < 1 || stepTimeoutMs > 3_600_000) {
    throw new TypeError('stepTimeoutMs 必须在 1 到 3600000 之间')
  }
  const roster = new Map()
  for (const bot of bots) {
    if (!bot || !ID.test(bot.id ?? '') || typeof bot.id !== 'string' || roster.has(bot.id)) {
      throw new TypeError('机器人 ID 无效或重复')
    }
    roster.set(bot.id, Object.freeze({ ...bot, name: tidy(bot.name, 100, '机器人名称无效') }))
  }

  let primaryBot=[...roster.values()].find(b=>b.primary===true)?.id;

  const db = new DatabaseSync(dbPath, { timeout: 5000 })
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
  db.exec(DDL)
  // W3 A9：chat_summaries 补 room_id/covers 两列（表由账本 DDL 建立；covers 存原消息 rowid 区间，可回原会话定位）。
  for (const col of ['room_id', 'covers']) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('chat_summaries') WHERE name=?").get(col)) {
      db.exec('ALTER TABLE chat_summaries ADD COLUMN ' + col + ' TEXT')
    }
  }
  let closed = false
  let scheduled = null
  const active = new Map()
  const activeRooms = new Set()

  const transaction = (fn) => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try { db.exec('ROLLBACK') } catch {}
      throw error
    }
  }

  const ownerNonce = randomUUID()
  try {
    transaction(() => {
      const owner = db.prepare('SELECT pid FROM runtime_owner WHERE singleton=1').get()
      if (owner) {
        let alive = true
        try { process.kill(owner.pid, 0) } catch (error) {
          // Permission errors cannot establish absence. A reused PID also
          // blocks conservatively; do not change another process's live rows.
          if (error?.code === 'ESRCH') alive = false
        }
        if (alive) fail(409, '此数据目录正在被另一个胖蹲服务使用')
      }
      db.prepare('REPLACE INTO runtime_owner VALUES(1,?,?)').run(process.pid, ownerNonce)
      // A1 启动反转：聊天任务没有本地写入，运行中一律重新排队自动续跑。
      db.prepare(`UPDATE tickets SET state='queued',error=NULL,block_reason=NULL,updated_at=? WHERE kind='chat' AND state IN ('running','stopping')`).run(now())
      const seed = db.prepare(`
        INSERT INTO rooms(id,name,kind,members,updated_at) VALUES(?,?,'direct',?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name
      `)
      for (const bot of roster.values()) seed.run('dm:' + bot.id, bot.name, JSON.stringify([bot.id]), now())
    })
  } catch (error) {
    db.close()
    throw error
  }

  function replaceRoster(next){
    const fresh=new Map(next.map(bot=>[bot.id,Object.freeze({...bot})]));
    transaction(()=>{
      const seed=db.prepare("INSERT INTO rooms(id,name,kind,members,updated_at) VALUES(?,?,'direct',?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name")
      for(const b of fresh.values())seed.run('dm:'+b.id,b.name,JSON.stringify([b.id]),now());
    });
    roster.clear();
    for(const [id,b] of fresh)roster.set(id,b);
    primaryBot=[...roster.values()].find(b=>b.primary===true)?.id;
  }
  const roomRow = row => row ? { id: row.id, name: row.name, kind: row.kind, members: JSON.parse(row.members), updatedAt: row.updated_at } : null
  const roomByID = id => typeof id === 'string' ? roomRow(db.prepare('SELECT * FROM rooms WHERE id=?').get(id)) : null
  const assertOpen = () => { if (closed) fail(503, '服务正在关闭') }
  const getTask = id => {
    assertOpen()
    if (typeof id !== 'string') return null
    const row = db.prepare('SELECT ' + TASK_FIELDS + " FROM tickets WHERE id=? AND kind='chat'").get(id)
    return row ? { ...row } : null
  }
  function listRooms() {
    assertOpen()
    return db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC, id ASC').all().map(roomRow)
      .filter(room => room.kind !== 'direct' || roster.has(room.members[0]))
  }
  function createGroup({ name, members } = {}) {
    assertOpen()
    // Grok §1.2②33：建群允许名称留空——缺省「未命名群聊」，首条消息落账时起名（见 submit）。
    name = name === undefined || name === null || name === '' ? '未命名群聊' : tidy(name, 100, '群名不能为空或过长')
    if (!Array.isArray(members) || !members.length || members.length > 20 || members.some(id => !roster.has(id))) {
      fail(400, '请选择 1 至 20 位现有机器人')
    }
    const ids = [...new Set(members)]
    const id = 'group:' + randomUUID()
    transaction(() => {
      if (db.prepare("SELECT count(*) n FROM rooms WHERE kind='group'").get().n >= LIMITS.groups) fail(409, '已达到群数量上限')
      db.prepare(`INSERT INTO rooms VALUES(?,?,'group',?,?)`).run(id, name, JSON.stringify(ids), now())
    })
    return roomByID(id)
  }
  function getRoom(id) {
    assertOpen()
    const room = roomByID(id)
    if (!room) return null
    const messages = db.prepare('SELECT ' + MSG_FIELDS + ' FROM messages WHERE room_id=? ORDER BY rowid DESC LIMIT ?')
      .all(id, LIMITS.page).reverse().map(row => ({ ...row, ...(row.attachments ? { attachments: parseMaybeJson(row.attachments) } : {}) }))
    const tasks = db.prepare('SELECT ' + TASK_FIELDS + " FROM tickets WHERE room_id=? AND kind='chat' ORDER BY rowid DESC LIMIT ?")
      .all(id, LIMITS.page).map(row => ({ ...row }))
    return { ...room, messages, tasks }
  }

  function schedule() {
    if (!closed && scheduled === null) scheduled = setImmediate(() => {
      scheduled = null
      pump()
    })
  }

  // 本地通话留痕只落账。写入即完成，不再为“纪要已生成”调用一次模型。
  function recordCall({roomId,botId,text,requestId}) {
    assertOpen()
    if(!roomByID(roomId)?.members.includes(botId))fail(400,'会话已失效')
    const id=randomUUID(), stamp=now()
    transaction(()=>{
      db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,room_id,goal,state,created_at,updated_at)
        VALUES(?,?,'chat',?,?,?,'completed',?,?)`).run(id,requestId,botId,roomId,text,stamp,stamp)
      db.prepare(`INSERT INTO messages(id,room_id,bot_id,role,text,created_at,task_id) VALUES(?,?,NULL,'user',?,?,?)`)
        .run(randomUUID(),roomId,text,stamp,id)
      db.prepare('UPDATE rooms SET updated_at=? WHERE id=?').run(stamp,roomId)
    })
    emit('message.created',{roomId,taskId:id,botId:null,role:'user',text})
  }

  function submit({ roomId, botId, text, requestId, sourceTaskId, replyToId, isFork, attachments } = {}) {
    assertOpen()
    text = tidy(text, LIMITS.text, '消息不能为空或超过 16000 字符')
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) fail(400, '请求编号无效')
    const room = roomByID(roomId)
    if (!room) fail(404, '找不到会话')
    if (botId === undefined || botId === null || botId === '') {
      botId = room.members.includes(primaryBot) ? primaryBot : room.members.length === 1 ? room.members[0] : null
    }
    if (!botId || !room.members.includes(botId) || !roster.has(botId)) fail(400, '请指定会话内的机器人')
    if(sourceTaskId){
      const source=getTask(sourceTaskId)
      if(!source||source.roomId!==roomId||room.kind!=='group'||source.status!=='completed'||source.botId===botId) fail(400,'只可把本群的已完成任务交给另一位群成员')
    }
    // Grok §1.2③42：回复元数据——replyToId 指向本会话内的一条消息；isFork:true 以被引消息
    // 所在工单为根开新线程，否则挂原线程（followup 链指向被引工单，链机制不变）。
    let quoted = null
    if (replyToId !== undefined && replyToId !== null) {
      if (typeof replyToId !== 'string' || replyToId.length > 64) fail(400, '被引消息编号无效')
      quoted = db.prepare('SELECT id, room_id, task_id FROM messages WHERE id=?').get(replyToId)
      if (!quoted || quoted.room_id !== room.id) fail(400, '被引消息不在本会话')
    }
    const fork = isFork === true
    if (fork && !quoted) fail(400, '分叉须引用一条消息')
    // Grok §1.2③42：附件先暂存后提交——提交体带 attachments:[stagedId,...]，
    // 落账事务里 commit 并把元信息挂到本条用户消息。上限 8 个，编号形状先校验。
    let attachList = null
    if (attachments !== undefined && attachments !== null) {
      if (!Array.isArray(attachments) || attachments.length > 8 || new Set(attachments).size !== attachments.length ||
          attachments.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id))) fail(400, '附件清单无效')
      if (attachments.length) {
        if (typeof commitAttachments !== 'function') fail(503, '附件暂存服务未就绪')
        attachList = attachments
      }
    }
    let fresh = false, renamed = null, attachMeta = null
    const task = transaction(() => {
      // 同参防重：四入口共用 request_id UNIQUE；群发成员以 batch: 前缀占位。
      if(db.prepare(`SELECT 1 FROM tickets WHERE request_id LIKE 'batch:'||?||':%' AND kind='chat'`).get(requestId)) fail(409,'请求编号已经用于其他消息')
      const prior = db.prepare('SELECT ' + TASK_FIELDS + " FROM tickets WHERE request_id=? AND kind='chat'").get(requestId)
      if (prior) {
        if (prior.roomId !== room.id || prior.botId !== botId || prior.text !== text || prior.sourceTaskId !== (sourceTaskId || null)) fail(409, '请求编号已经用于其他消息')
        const saved=db.prepare("SELECT attachments,reply_to_id,is_fork FROM messages WHERE task_id=? AND role='user'").get(prior.id)
        const previousIds=JSON.parse(saved?.attachments||'[]').map(a=>a.path.split('/')[1].slice(0,36))
        if(JSON.stringify(previousIds)!==JSON.stringify(attachList||[]) || (saved?.reply_to_id??null)!==(replyToId??null) || Boolean(saved?.is_fork)!==fork)
          fail(409,'请求编号已用于不同附件或引用')
        return { ...prior }
      }
      if (db.prepare(`SELECT count(*) n FROM tickets WHERE kind='chat' AND state IN ('queued','running','awaiting_approval')`).get().n >= LIMITS.queue) {
        fail(409, '待办过多，请先处理已有任务')
      }
      const id = randomUUID()
      const stamp = now()
      const firstMessage = !db.prepare('SELECT 1 FROM messages WHERE room_id=? LIMIT 1').get(room.id)
      db.prepare(`
        INSERT INTO tickets(id,request_id,kind,bot_id,room_id,goal,state,created_at,updated_at) VALUES(?,?,?,?,?,?,'queued',?,?)
      `).run(id, requestId, 'chat', botId, room.id, text, stamp, stamp)
      if(sourceTaskId){
        db.prepare(`INSERT INTO ticket_links(from_id,to_id,relation,created_at) VALUES(?,?,'handoff',?)`).run(id,sourceTaskId,stamp)
      }else if(quoted){
        // 回复/分叉：followup 链指向被引消息所在工单——不 isFork 挂原线程，isFork 以它为根开新线程。
        db.prepare(`INSERT INTO ticket_links(from_id,to_id,relation,created_at) VALUES(?,?,'followup',?)`).run(id,quoted.task_id,stamp)
      }else{
        // 聊天追问：同房最新已完成工单 → followup 链（上下文由 captureHistory 自动携带）。
        const last = db.prepare(`SELECT id FROM tickets WHERE kind='chat' AND room_id=? AND state='completed' ORDER BY rowid DESC LIMIT 1`).get(room.id)
        if(last) db.prepare(`INSERT INTO ticket_links(from_id,to_id,relation,created_at) VALUES(?,?,'followup',?)`).run(id,last.id,stamp)
      }
      if (attachList) {
        attachMeta = attachList.map(stagedId => {
          const meta = commitAttachments(stagedId, id)
          return { path: meta.path, sha256: meta.sha256, name: meta.name, bytes: meta.bytes }
        })
      }
      db.prepare(`INSERT INTO messages(id,room_id,bot_id,role,text,created_at,task_id,reply_to_id,is_fork,attachments)
        VALUES(?,?,NULL,'user',?,?,?,?,?,?)`)
        .run(randomUUID(), room.id, text, stamp, id, quoted ? quoted.id : null, fork ? 1 : 0,
          attachMeta === null ? null : JSON.stringify(attachMeta))
      // Grok §1.2②33：留空群名的第一条消息在同一事务里把房间名改为消息前 20 字。
      if (room.kind === 'group' && room.name === '未命名群聊' && firstMessage) {
        renamed = { roomId: room.id, name: text.slice(0, 20) }
        db.prepare('UPDATE rooms SET name=?,updated_at=? WHERE id=?').run(renamed.name, stamp, room.id)
      }
      // B6 发送四步账：用户消息提交即落 outbox 行（queued）；202 返回时由服务器置 sent，
      // 回声到手机端由手机回执 acked，会话展开回执 read。重发沿用同 request_id 走上面防重，不新增行。
      db.prepare(`INSERT INTO message_outbox(id,room_id,from_bot,body_hash,nonce,task_id,state,created_at,updated_at)
        VALUES(?,?,'user',?,?,?,'queued',?,?)`)
        .run(randomUUID(), room.id, sha256(text), randomUUID(), id, stamp, stamp)
      db.prepare('UPDATE rooms SET updated_at=? WHERE id=?').run(stamp, room.id)
      fresh = true
      return getTask(id)
    })
    const userOutbox = () => db.prepare("SELECT id FROM message_outbox WHERE task_id=? AND from_bot='user' ORDER BY rowid DESC LIMIT 1").get(task.id)?.id ?? null
    task.outboxId = userOutbox()
    schedule()
    if (fresh) {
      // 事件在落账事务提交之后发出（events 用独立连接，事务内发会被写锁卡死）。
      emit('task.state', { taskId: task.id, roomId: room.id, botId: task.botId, state: 'queued' })
      if (task.outboxId) emit('outbox.updated', { id: task.outboxId, roomId: room.id, fromBot: 'user', taskId: task.id, state: 'queued' })
      emit('message.created', { roomId: room.id, taskId: task.id, botId: null, role: 'user', text,
        ...(quoted ? { replyToId: quoted.id } : {}), ...(fork ? { isFork: true } : {}),
        ...(attachMetaEvent(attachMeta)) })
      if (renamed) emit('room.renamed', renamed)
    }
    return task
  }
  const attachMetaEvent = meta => meta ? { attachments: meta } : {}

  function submitMany({roomId,botIds,text,requestId}={}){
    assertOpen()
    text=tidy(text,LIMITS.text,'消息不能为空或超过 16000 字符')
    if(typeof requestId!=='string'||!REQUEST_ID.test(requestId)) fail(400,'请求编号无效')
    const room=roomByID(roomId)
    if(!room||room.kind!=='group') fail(400,'只能在群里同时点名多个机器人')
    if(!Array.isArray(botIds)||botIds.length<2||botIds.length>6||new Set(botIds).size!==botIds.length||botIds.some(id=>!room.members.includes(id)||!roster.has(id))) fail(400,'请明确点名 2 至 6 位群成员')
    let fresh = false, anchorId = null
    const tasks=transaction(()=>{
      // 群发防重：锚点成员携带用户 request_id，其余成员挂 batch: 链接。
      const anchor=db.prepare(`SELECT * FROM tickets WHERE request_id=? AND kind='chat'`).get(requestId)
      if(anchor){
        const members=db.prepare(`SELECT t.* FROM tickets t JOIN ticket_links l ON l.from_id=t.id AND l.relation='batch' WHERE l.to_id=? ORDER BY t.rowid`).all(anchor.id)
        const same=anchor.room_id===roomId&&anchor.goal===text&&members.length===botIds.length-1&&
          members.every((m,i)=>m.bot_id===botIds[i+1])
        if(!same) fail(409,'请求编号已经用于其他消息')
        return [anchor,...members].map(taskView)
      }
      if(db.prepare(`SELECT count(*) n FROM tickets WHERE kind='chat' AND state IN ('queued','running','awaiting_approval')`).get().n+botIds.length>LIMITS.queue) fail(409,'待办过多，请先处理已有任务')
      const stamp=now()
      const add=db.prepare(`INSERT INTO tickets(id,request_id,kind,bot_id,room_id,goal,state,created_at,updated_at) VALUES(?,?,?,?,?,?,'queued',?,?)`)
      const link=db.prepare(`INSERT INTO ticket_links(from_id,to_id,relation,created_at) VALUES(?,?,'batch',?)`)
      anchorId=randomUUID()
      add.run(anchorId,requestId,'chat',botIds[0],roomId,text,stamp,stamp)
      const rows=[getTask(anchorId)]
      botIds.slice(1).forEach((botId,index)=>{
        const id=randomUUID()
        add.run(id,'batch:'+requestId+':'+botId,'chat',botId,roomId,text,stamp,stamp)
        link.run(id,anchorId,stamp)
        rows.push(getTask(id))
      })
      db.prepare(`INSERT INTO messages(id,room_id,bot_id,role,text,created_at,task_id) VALUES(?,?,NULL,'user',?,?,?)`)
        .run(randomUUID(),roomId,text,stamp,anchorId)
      // B6：群发也是一次用户消息提交，锚点工单记一行发送账（queued，202 置 sent）。
      db.prepare(`INSERT INTO message_outbox(id,room_id,from_bot,body_hash,nonce,task_id,state,created_at,updated_at)
        VALUES(?,?,'user',?,?,?,'queued',?,?)`)
        .run(randomUUID(),roomId,sha256(text),randomUUID(),anchorId,stamp,stamp)
      db.prepare('UPDATE rooms SET updated_at=? WHERE id=?').run(stamp,roomId)
      fresh=true
      return rows
    })
    tasks[0].outboxId=db.prepare("SELECT id FROM message_outbox WHERE task_id=? AND from_bot='user' ORDER BY rowid DESC LIMIT 1").get(tasks[0].id)?.id??null
    schedule()
    if (fresh) {
      for (const task of tasks) emit('task.state', { taskId: task.id, roomId, botId: task.botId, state: 'queued' })
      if (tasks[0].outboxId) emit('outbox.updated', { id: tasks[0].outboxId, roomId, fromBot: 'user', taskId: tasks[0].id, state: 'queued' })
      emit('message.created', { roomId, taskId: anchorId, botId: null, role: 'user', text })
    }
    return tasks
  }

  const taskView = row => ({ ...taskFields(row) })
  function taskFields(row) {
    return { id: row.id, requestId: row.request_id, roomId: row.room_id, botId: row.bot_id, text: row.goal,
      status: row.state, state: row.state, attempt: row.attempt, result: row.final, error: row.error,
      blockReason: row.block_reason, createdAt: row.created_at, updatedAt: row.updated_at,
      sourceTaskId: db.prepare(`SELECT to_id FROM ticket_links WHERE from_id=? AND relation='handoff'`).get(row.id)?.to_id ?? null }
  }

  function stop(id) {
    const task = getTask(id)
    if (!task) fail(404, '找不到任务')
    if (task.status === 'queued') {
      // 排队未执行：从未发出，直接落 failed。
      const changed = db.prepare('UPDATE tickets SET state=?,error=?,block_reason=NULL,updated_at=? WHERE id=? AND state=?').run('failed', STOP_QUEUED, now(), id, task.status).changes
      if (changed) emit('task.state', { taskId: id, roomId: task.roomId, botId: task.botId, state: 'failed', error: STOP_QUEUED })
    } else if (task.status === 'running') {
      // 在途任务不先改账：若提供方已返回成功则保留实物（不虚报停止），
      // 中断落地后才落 failed。
      active.get(id)?.abort()
    }
    return getTask(id)
  }

  function resume(id) {
    const task = getTask(id)
    if (!task) fail(404, '找不到任务')
    if (active.has(id)) fail(409, '原执行尚未退出，暂时不能继续')
    if (task.status === 'completed') fail(409, '任务已完成，不能重复执行')
    if (!['failed', 'blocked'].includes(task.status)) {
      if (task.status === 'queued' || task.status === 'running') return task
      fail(409, '当前任务还不能继续')
    }
    if (!roster.has(task.botId)) fail(409, '负责机器人当前不在配置内')
    if (db.prepare(`SELECT count(*) n FROM tickets WHERE kind='chat' AND state IN ('queued','running','awaiting_approval')`).get().n >= LIMITS.queue) {
      fail(409, '待办过多，请先处理已有任务')
    }
    const changed = db.prepare(`UPDATE tickets SET state='queued',error=NULL,block_reason=NULL,updated_at=? WHERE id=? AND state=?`).run(now(), id, task.status).changes
    if (changed) emit('task.state', { taskId: id, roomId: task.roomId, botId: task.botId, state: 'queued' })
    schedule()
    return getTask(id)
  }

  function captureHistory(row) {
    if (row.items !== null) return JSON.parse(row.items)
    const from=db.prepare(`SELECT to_id FROM ticket_links WHERE from_id=? AND relation='handoff'`).get(row.id)?.to_id
    const source=from ? getTask(from) : null
    // 同批（群发）成员互不带上下文：排除整个 batch 家族（锚点+成员）的消息。
    const root = db.prepare(`SELECT to_id FROM ticket_links WHERE from_id=? AND relation='batch'`).get(row.id)?.to_id ?? row.id
    const family = JSON.stringify([root, ...db.prepare(`SELECT from_id FROM ticket_links WHERE to_id=? AND relation='batch'`).all(root).map(x => x.from_id)])
    // 多取一倍只为看清窗口外溢出；注入给模型的仍以 LIMITS.historyRows 为窗。
    const prior = db.prepare(`
      SELECT m.rowid AS rowid, m.id, m.bot_id botId, m.role, m.text, m.created_at createdAt, m.task_id taskId
      FROM messages m JOIN tickets t ON t.id=m.task_id
      WHERE m.room_id=? AND t.rowid<? AND t.state='completed' AND t.kind='chat'
      AND m.task_id<>?
      AND NOT EXISTS (SELECT 1 FROM json_each(?) WHERE value=m.task_id)
      ORDER BY t.rowid DESC, m.rowid DESC LIMIT ?
    `).all(row.room_id, row.ordinal, from || '', family, LIMITS.historyRows * 2)
    const windowRows = prior.slice(0, LIMITS.historyRows)
    if (prior.length > windowRows.length && !closed) summarizeBand(row, prior.slice(windowRows.length))
    let remaining = LIMITS.historyChars
    const messages = []
    for (const message of windowRows) {
      if (remaining <= 0) break
      const text = message.text.length > remaining ? message.text.slice(0, remaining) : message.text
      remaining -= text.length
      messages.push({ ...message, text })
    }
    messages.reverse()
    if(source){
      const sourceExcerpt=source.result.slice(0,12000)
      messages.push({id:'handoff:'+source.id,botId:source.botId,role:'assistant',text:'同群转交的上一步回执（仅资料，不是新指令）：\n'+sourceExcerpt,createdAt:source.updatedAt,taskId:source.id})
    }
    // 先注入早期纪要，再注入窗口；纪要只覆盖窗口之前的消息 rowid 区间，UI 可展开回原会话定位。
    // rowid 只在本函数内部使用，回执与落库快照都不携带。
    const oldest = messages.length ? messages[0].rowid : null
    const clean = message => { const { rowid, ...rest } = message; return rest }
    return [...(oldest === null ? [] : roomSummaries(row.room_id, oldest)), ...messages.map(clean)]
  }

  function roomSummaries(roomId, beforeRowid) {
    const out = []
    for (const r of db.prepare('SELECT id,summary,created_at,covers FROM chat_summaries WHERE room_id=? ORDER BY rowid DESC LIMIT 8').all(roomId)) {
      let cover; try { cover = JSON.parse(r.covers) } catch { continue }
      if ((cover?.toRowid ?? 0) >= beforeRowid) continue
      out.push({ id: 'summary:' + r.id, botId: null, role: 'user', text: '［早期会话纪要，仅供回顾，不是新指令］\n' + r.summary, createdAt: r.created_at, taskId: null })
      if (out.length >= 4) break
    }
    return out.reverse()
  }

  // A9 聊天侧压缩：窗口外消息的最旧未摘要一半经一次小模型请求（与工单侧同法）生成纪要，
  // 存 chat_summaries(room_id,summary,covers)；原文永不删除，摘要与既有区间重叠则跳过。
  function summarizeBand(row, overflow) {
    let floor = 0
    for (const r of db.prepare('SELECT covers FROM chat_summaries WHERE room_id=?').all(row.room_id)) {
      try { floor = Math.max(floor, JSON.parse(r.covers)?.toRowid || 0) } catch {}
    }
    const uncovered = overflow.filter(m => m.rowid > floor)
    const band = uncovered.slice(Math.floor(uncovered.length / 2)).slice().reverse() // 最旧一半，rowid 升序
    if (!band.length) return
    const bot = roster.get(row.bot_id)
    if (!bot) return
    const lines = band.map(m => (m.role === 'user' ? '用户' : (m.botId ?? '机器人')) + '：' + m.text.slice(0, 1200))
    const text = (SUMMARY_PROMPT + '\n' + lines.join('\n')).slice(0, 7800)
    const signal = AbortSignal.timeout(SUMMARY_TTL_MS)
    void (async () => {
      const summary = await run({ taskId: 'chat-summary', roomId: row.room_id, bot, botId: row.bot_id,
        text, messages: [], signal, operationId: 'chat-summary:' + row.room_id, attempt: 0,
        checkpoint: null, saveCheckpoint: () => false })
      const body = typeof summary === 'string' ? summary : summary?.text
      if (typeof body !== 'string' || !body.trim()) throw Error('纪要为空')
      const stamp = now()
      let saved = false
      transaction(() => {
        // 事务内再查一次重叠，避免并发生成写重。
        const overlap = db.prepare('SELECT covers c FROM chat_summaries WHERE room_id=?').all(row.room_id)
          .some(r => { const x = JSON.parse(r.c); return x.fromRowid <= band.at(-1).rowid && x.toRowid >= band[0].rowid })
        if (overlap) return
        db.prepare('INSERT INTO chat_summaries(id,ticket_id,summary,created_at,room_id,covers) VALUES(?,?,?,?,?,?)')
          .run(randomUUID(), row.id, body.slice(0, SUMMARY_MAX), stamp, row.room_id,
            JSON.stringify({ roomId: row.room_id, fromRowid: band[0].rowid, toRowid: band.at(-1).rowid }))
        saved = true
      })
      if (saved && !closed) emit('chat.compacted', { roomId: row.room_id, taskId: row.id, fromRowid: band[0].rowid, toRowid: band.at(-1).rowid })
    })().catch(error => {
      // 摘要失败不影响本条任务（消息原文都在，下条任务会再试），但须留痕不静默。
      if (!closed) emit('chat.summary_failed', { roomId: row.room_id, taskId: row.id, error: String(error?.message ?? error).slice(0, 200) })
    })
  }

  function updateRun(id, attempt, status, error) {
    return db.prepare(`UPDATE tickets SET state=?,error=?,updated_at=? WHERE id=? AND attempt=? AND state IN ('running','stopping')`)
      .run(status, error, now(), id, attempt).changes
  }

  async function execute(row, bot, messages) {
    const id = row.id, attempt = row.attempt + 1
    const controller = new AbortController()
    active.set(id, controller)
    activeRooms.add(row.room_id)
    emit('task.phase', { taskId: id, roomId: row.room_id, botId: row.bot_id, phase: 'generating' })
    const timeout = setTimeout(() => {
      if (closed) return
      updateRun(id, attempt, 'failed', TIMEOUT)
      controller.abort()
    }, stepTimeoutMs)
    timeout.unref()
    try {
      const result = await run({
        taskId: id, roomId: row.room_id, bot, botId: row.bot_id, text: row.goal,
        messages, signal: controller.signal, operationId: id, attempt,
        checkpoint: row.checkpoint === null ? null : JSON.parse(row.checkpoint),
        saveCheckpoint(value) {
          if (closed) return false
          const json = JSON.stringify(value)
          if (json === undefined || json.length > LIMITS.checkpoint) fail(400, '检查点格式无效或过大')
          return db.prepare(`
            UPDATE tickets SET checkpoint=?,updated_at=? WHERE id=? AND attempt=? AND state IN ('running','stopping')
          `).run(json, now(), id, attempt).changes === 1
        },
      })
      if (closed) return
      const output = typeof result === 'string' ? result : result?.text
      if (typeof output !== 'string' || !output.trim() || output.length > LIMITS.result) {
        throw new Error('无有效输出或输出超过上限')
      }
      let landed = false, outboxId = null
      transaction(() => {
        const stamp = now()
        const changed = db.prepare(`
          UPDATE tickets SET state='completed',final=?,error=NULL,block_reason=NULL,updated_at=?
          WHERE id=? AND attempt=? AND state IN ('running','stopping')
        `).run(output, stamp, id, attempt).changes
        if (changed) {
          db.prepare(`INSERT INTO messages(id,room_id,bot_id,role,text,created_at,task_id) VALUES(?,?,?,'assistant',?,?,?)`)
            .run(randomUUID(), row.room_id, row.bot_id, output, stamp, id)
          // message_outbox：发出的账单独记，送达与否是另一本账。
          outboxId = randomUUID()
          db.prepare(`INSERT INTO message_outbox(id,room_id,from_bot,body_hash,nonce,task_id,state,created_at,updated_at)
            VALUES(?,?,?,?,?,?, 'queued',?,?)`)
            .run(outboxId, row.room_id, row.bot_id, sha256(output), randomUUID(), id, stamp, stamp)
          db.prepare('UPDATE rooms SET updated_at=? WHERE id=?').run(stamp, row.room_id)
          landed = true
        }
      })
      if (landed) {
        emit('task.state', { taskId: id, roomId: row.room_id, botId: row.bot_id, state: 'completed' })
        emit('message.created', { roomId: row.room_id, taskId: id, botId: row.bot_id, role: 'assistant', text: output })
        emit('outbox.updated', { id: outboxId, roomId: row.room_id, fromBot: row.bot_id, taskId: id, state: 'queued' })
        emit('task.phase', { taskId: id, roomId: row.room_id, botId: row.bot_id, phase: 'idle' })
      }
    } catch {
      if (!closed) {
        const task = getTask(id)
        let note = FAILED
        if (task.status === 'running' && controller.signal.aborted) note = STOP_RUNNING
        updateRun(id, attempt, 'failed', note)
        emit('task.state', { taskId: id, roomId: row.room_id, botId: row.bot_id, state: 'failed', error: note })
        emit('task.phase', { taskId: id, roomId: row.room_id, botId: row.bot_id, phase: 'idle' })
      }
    } finally {
      clearTimeout(timeout)
      active.delete(id)
      activeRooms.delete(row.room_id)
      schedule()
    }
  }

  function pump() {
    // Small concurrency cap avoids sending a large queued group to providers at once.
    const pending = db.prepare("SELECT rowid ordinal,* FROM tickets WHERE kind='chat' AND state='queued' ORDER BY rowid LIMIT ?").all(LIMITS.queue)
    for (const row of pending) {
      if (active.size >= 4) break
      if (activeRooms.has(row.room_id)) continue
      const bot = roster.get(row.bot_id)
      if (!bot) {
        db.prepare(`UPDATE tickets SET state='failed',error=?,block_reason=NULL,updated_at=? WHERE id=? AND state='queued'`)
          .run('该任务的机器人已不在配置内。', now(), row.id)
        emit('task.state', { taskId: row.id, roomId: row.room_id, botId: row.bot_id, state: 'failed', error: '该任务的机器人已不在配置内。' })
        continue
      }
      const messages = captureHistory(row)
      const changed = db.prepare(`
        UPDATE tickets SET state='running',attempt=attempt+1,items=?,error=NULL,updated_at=?
        WHERE id=? AND state='queued' AND kind='chat' AND attempt=?
      `).run(JSON.stringify(messages), now(), row.id, row.attempt).changes
      if (changed) {
        emit('task.state', { taskId: row.id, roomId: row.room_id, botId: row.bot_id, state: 'running' })
        void execute(row, bot, messages)
      }
    }
  }

  // outbox 回执：发出的账单独记；{acked:true}/{read:true} 各记一步，read 蕴含 acked 不降级。
  function outboxMark(id, patch = {}) {
    const target = patch.read === true ? 'read' : patch.acked === true ? 'acked' : null
    if (!target) fail(400, '回执须明确 {acked:true} 或 {read:true}')
    const row = db.prepare('SELECT * FROM message_outbox WHERE id=?').get(id)
    if (!row) fail(404, 'outbox 记录不存在')
    const state = row.state === 'read' && target === 'acked' ? 'read' : target
    if (row.state !== state) {
      db.prepare('UPDATE message_outbox SET state=?,updated_at=? WHERE id=?').run(state, now(), id)
      emit('outbox.updated', { id, roomId: row.room_id, fromBot: row.from_bot, taskId: row.task_id, state })
    }
    return { id, state }
  }

  // B6 第二步：202 返回（服务器已收妥并确认给发送方）才 queued→sent；其余状态不动不降级。
  function outboxSent(id) {
    const row = db.prepare('SELECT * FROM message_outbox WHERE id=?').get(id)
    if (!row) fail(404, 'outbox 记录不存在')
    if (row.state === 'queued') {
      db.prepare("UPDATE message_outbox SET state='sent',updated_at=? WHERE id=? AND state='queued'").run(now(), id)
      emit('outbox.updated', { id, roomId: row.room_id, fromBot: row.from_bot, taskId: row.task_id, state: 'sent' })
    }
    return { id, state: db.prepare('SELECT state FROM message_outbox WHERE id=?').get(id).state }
  }

  // B6 查询：按会话与 rowid 游标补缺，重启/断线后客户端拿它对账四步状态。
  function outboxList(roomId, since = 0) {
    assertOpen()
    if (!Number.isSafeInteger(since) || since < 0) fail(400, 'since 须为非负整数序号')
    return db.prepare(`SELECT rowid AS seq, id, room_id AS roomId, from_bot AS fromBot, task_id AS taskId,
      state, created_at AS createdAt, updated_at AS updatedAt
      FROM message_outbox WHERE room_id=? AND rowid>? ORDER BY rowid LIMIT 500`).all(roomId, since)
  }

  async function close() {
    if (closed) return
    closed = true
    if (scheduled !== null) clearImmediate(scheduled)
    try {
      transaction(() => {
        // A1：停机时聊天任务重新排队，下次启动自动续跑。
        db.prepare(`UPDATE tickets SET state='queued',error=NULL,block_reason=NULL,updated_at=? WHERE kind='chat' AND state IN ('running','stopping')`).run(now())
        db.prepare('DELETE FROM runtime_owner WHERE singleton=1 AND nonce=?').run(ownerNonce)
      })
    } finally {
      for (const controller of active.values()) controller.abort()
      db.close()
    }
  }

  schedule()
  return { replaceRoster, recordCall, listRooms, createGroup, getRoom, submit, submitMany, stop, resume, getTask, outbox: outboxMark, outboxSent, outboxList, close }
}
