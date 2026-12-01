import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createCore } from '../src/core.mjs'

const bots = [{ id: 'chief', primary:true, name: '胖蹲' }, { id: 'law', name: '法规巡检' }, { id: 'tech', name: '施工' }]
const reply = ({ text }) => '答：' + text
const args = (text, opts = {}) => ({ roomId: 'dm:chief', requestId: crypto.randomUUID(), text, ...opts })
const open = (run = reply, opts = {}) => createCore({ dbPath: ':memory:', bots, run, ...opts })
const waitFor = async (core, id, state) => {
  const until = Date.now() + 3000
  while (Date.now() < until) {
    const current = core.getTask(id)
    if (current?.status === state) return current
    await wait(4)
  }
  assert.equal(core.getTask(id)?.status, state, '状态未如期到达')
}

test('私聊、群成员路由、群不会自发派活、隔离会话历史', async t => {
  const seen = []
  const c = open(context => { seen.push(context); return reply(context) })
  t.after(() => c.close())
  assert.deepEqual(c.listRooms().map(x => x.id).sort(), ['dm:chief', 'dm:law', 'dm:tech'])
  assert.equal(c.getRoom('missing'), null)
  assert.throws(() => c.createGroup({ name: '群', members: ['ghost'] }), { status: 400 })
  const g = c.createGroup({ name: '团队', members: ['chief', 'law', 'law'] })
  assert.deepEqual(g.members, ['chief', 'law'])
  assert.throws(() => c.submit(args('x', { roomId: g.id, botId: 'tech' })), { status: 400 })
  const a = c.submit(args('私聊保密'))
  const b = c.submit(args('群聊问题', { roomId: g.id }))
  const d = c.submit(args('请法核', { roomId: g.id, botId: 'law' }))
  await Promise.all([a, b, d].map(x => waitFor(c, x.id, 'complete')))
  assert.equal(seen.length, 3)
  assert.equal(c.getTask(b.id).botId, 'chief')
  const lawSeen = seen.find(x => x.botId === 'law')
  assert.deepEqual(lawSeen.messages.map(x => x.text), ['群聊问题', '答：群聊问题'])
  assert.equal(c.getRoom(g.id).messages.length, 4)
  assert.equal(c.getRoom('dm:chief').messages.length, 2)
})

test('去重：同请求只落一份，同号异内容冲突，完成后拒绝重跑', async t => {
  let calls = 0
  const c = open(context => { calls++; return reply(context) })
  t.after(() => c.close())
  const input = args('去重')
  const first = c.submit(input)
  assert.equal(c.submit(input).id, first.id)
  assert.throws(() => c.submit({ ...input, text: '换文本' }), { status: 409 })
  const completed = await waitFor(c, first.id, 'complete')
  assert.equal(c.submit(input).id, first.id)
  assert.throws(() => c.resume(first.id), { status: 409 })
  assert.equal(c.stop(first.id).status, 'complete')
  assert.equal(completed.attempt, 1)
  assert.equal(c.getRoom('dm:chief').messages.length, 2)
  assert.equal(calls, 1)
})

test('队列停手与取消执行，继续时复用检查点及操作编号', async t => {
  const seen = []
  const c = open(async ctx => {
    seen.push(ctx)
    if (ctx.attempt === 1) {
      assert.equal(ctx.saveCheckpoint({ stage: 1 }), true)
      await wait(10_000, undefined, { signal: ctx.signal })
      return 'not expected'
    }
    assert.deepEqual(ctx.checkpoint, { stage: 1 })
    return reply(ctx)
  })
  t.after(() => c.close())
  const never = c.submit(args('尚未开始'))
  assert.equal(c.stop(never.id).status, 'stopped')
  const started = c.submit(args('已经开始'))
  await waitFor(c, started.id, 'running')
  assert.equal(c.stop(started.id).status, 'stopping')
  const stopped = await waitFor(c, started.id, 'stopped')
  assert.match(stopped.error, /可能已经收到/)
  assert.equal(c.getRoom('dm:chief').messages.filter(m => m.role === 'assistant').length, 0)
  assert.equal(c.resume(started.id).status, 'queued')
  const complete = await waitFor(c, started.id, 'complete')
  assert.equal(complete.attempt, 2)
  assert.equal(seen[0].operationId, seen[1].operationId)
  assert.equal(c.getTask(never.id).attempt, 0)
})

test('真实进程退出后，任务标中断；仅手动续办，结果只落一次', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pangdun-core-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const dbPath = join(dir, 'room.sqlite')
  const url = new URL('../src/core.mjs', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createCore } from ${JSON.stringify(url)};
    const c = createCore({ dbPath: ${JSON.stringify(dbPath)}, bots: ${JSON.stringify(bots)}, run(ctx) {
      ctx.saveCheckpoint({ stage: '已持久化' });
      console.log(ctx.taskId);
      process.exit(7);
    }});
    c.submit({roomId:'dm:chief',text:'可恢复',requestId:'crash-one'});
  `], { encoding: 'utf8', timeout: 3000 })
  assert.equal(child.status, 7, child.stderr)
  const id = child.stdout.trim()
  let runs = 0
  const c = open(ctx => {
    runs++
    assert.deepEqual(ctx.checkpoint, { stage: '已持久化' })
    assert.equal(ctx.operationId, id)
    return '从检查点完成'
  }, { dbPath })
  t.after(() => c.close())
  assert.equal(c.getTask(id).status, 'interrupted')
  await wait(20)
  assert.equal(runs, 0)
  c.resume(id)
  assert.equal((await waitFor(c, id, 'complete')).attempt, 2)
  assert.equal(runs, 1)
  assert.equal(c.getRoom('dm:chief').messages.length, 2)
  await c.close()
  const reopened = open(() => assert.fail('completed must not rerun'), { dbPath })
  t.after(() => reopened.close())
  assert.equal(reopened.getTask(id).result, '从检查点完成')
  assert.throws(() => reopened.resume(id), { status: 409 })
})

test('超时不得写入迟到结果，未结束前拒绝续办，普通出错不泄漏原异常', async t => {
  let resolveFirst
  const c = open(ctx => {
    if (ctx.text === '超时') return new Promise(resolve => { resolveFirst = resolve })
    throw new Error('secret-provider-key')
  }, { stepTimeoutMs: 15 })
  t.after(() => c.close())
  const a = c.submit(args('超时'))
  const interrupted = await waitFor(c, a.id, 'interrupted')
  assert.match(interrupted.error, /远端结果未知/)
  assert.throws(() => c.resume(a.id), { status: 409 })
  resolveFirst('迟到的结果')
  const b = c.submit(args('其他错误'))
  const failed = await waitFor(c, b.id, 'failed')
  assert.doesNotMatch(failed.error, /secret-provider-key/)
  assert.equal(c.getTask(a.id).result, null)
})

test('先报停但已返回成功：保留实物，不虚报停止', async t => {
  let finish
  const c = open(() => new Promise(resolve => { finish = resolve }))
  t.after(() => c.close())
  const first = c.submit(args('无法立即停止'))
  await waitFor(c, first.id, 'running')
  assert.equal(c.stop(first.id).status, 'stopping')
  finish('已完成，不得重跑')
  await waitFor(c, first.id, 'complete')
  assert.throws(() => c.resume(first.id), { status: 409 })
})

test('拒绝在同一数据目录启动第二个服务，原实例任务不中断', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pangdun-core-'))
  const dbPath = join(dir, 'room.sqlite')
  let finish
  const c = open(() => new Promise(resolve => { finish = resolve }), { dbPath })
  t.after(async () => { await c.close(); await rm(dir, { recursive: true, force: true }) })
  const first = c.submit(args('只能有一个数据写者'))
  await waitFor(c, first.id, 'running')
  assert.throws(() => open(reply, { dbPath }), { status: 409 })
  assert.equal(c.getTask(first.id).status, 'running')
  finish('原实例照常完成')
  await waitFor(c, first.id, 'complete')
})
