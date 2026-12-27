/** 第二席复核：同一步官方最多真收一次钱。每种结局之后，把“重做同一步”的每条路都走一遍；关、停、卸载、热重载、断网再通夹在中间。
 * 503、429、402 不算（官方用状态码明说没接单），重做可以再去；断网没有状态码作证，照样算。 */
import { afterEach, expect, it } from 'vitest'
import { HOUR, MIN, SEC, world, type World } from '../service/seat-decision-rig.ts'

let w: World
afterEach(async () => { await w?.close() })
type Post = ReturnType<World['last']>
/** 第三项：官方可能已经收了钱。 */
const ENDS: [string, (p: Post) => Promise<void>, boolean][] = [
  ['答 503', p => p.refuse(503), false], ['答 429', p => p.refuse(429), false], ['断网', p => p.drop(), true], ['答 500', p => p.refuse(500), true],
  ['答到一半断开', p => p.cut(), true], ['余额没了 402', p => p.refuse(402), false],
]
const BETWEEN: [string, () => Promise<unknown>][] = [
  ['什么都没做', async () => {}],
  ['关掉官方再打开', async () => { await w.switchOfficial(false); await w.switchOfficial(true) }],
  ['点刷新', () => w.rpc({ kind: 'refresh' })],
  ['换了 Key', async () => { w.ctx.emit('credentials/reference-updated', 'KEY_pay') }],
  ['热重载', async () => { await w.unload(); await w.enable() }],
  ['压缩了一次再重做', async () => {
    const t = w.talk('P'), kept = (t.asked as any[]).slice(-1)
    t.asked = [{ role: 'user', id: 'cp-1', source: { kind: 'compact-checkpoint', compactionId: 'c1' }, content: [{ type: 'text', text: 'summary' }] }, ...kept]
  }],
  ['重做时多了一条运行环境通知', async () => { const t = w.talk('P'); t.asked = [...t.asked!, w.message('runtime-context')] }],
]
it('六种没成 × 七件夹在中间的事 × 两种开头：重做同一步三次，可能收了钱的始终一笔；没接单的可以再去，再去的那次成了就到此为止', async () => {
  const bad: string[] = []
  let n = 0, reached = 0, again = 0
  for (const how of ['刚发的', '工具后'] as const) for (const [end, answer, charged] of ENDS) for (const [what, act] of BETWEEN) {
    w = await world({ lines: { go: 1, pay: 2 } })
    if (how === '工具后') { await w.say('P'); await w.last('P').tool(); await w.pass(SEC) }
    w.readings.go.spent = { back: Date.now() + 3 * HOUR }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    let job = how === '刚发的' ? await w.say('P') : await w.next('P')
    n++
    if (w.paid() === 1) reached++
    await answer(w.last('P'))
    for (let i = 0; i < 3; i++) {
      await act()
      await w.pass(3 * SEC)
      if (job.running) await job.stop()
      job = await w.redo('P')
      await w.pass(2 * MIN + SEC)
      // 再去的那次可能收钱（500）：之后一次都不许多。
      for (const p of w.posts) if (p.open) await p.refuse(p.paid ? 500 : 503)
    }
    if (job.running) await job.stop()
    if (w.paid() > (charged ? 1 : 2)) bad.push(`${how}，${end}，${what}：${w.paid()} 笔`)
    if (!charged && w.paid() === 2) again++
    const extra = await w.afterStop()
    if (extra.length) bad.push(`${how}，${end}，${what}：${extra.join('、')}`)
    await w.close()
  }
  w = undefined as never
  console.log(`[同一步] ${n} 种，官方真的收到过 ${reached} 种，没接单以后又去了 ${again} 种；真收钱超过一次或停后又发的：${bad.join('；') || '没有'}`)
  expect(reached).toBe(n)
  expect(again, '没接单的真的再去过').toBeGreaterThan(0)
  expect(bad).toEqual([])
}, 120_000)

it('官方那笔还在路上：关掉、按停止、卸载，各自马上生效，之后 7 小时一笔不多', async () => {
  const out: string[] = []
  for (const [what, act] of [['关掉官方', () => w.switchOfficial(false)], ['按停止', () => w.jobs.find(j => j.running)!.stop()], ['卸载', () => w.unload()]] as const) {
    for (const gate of [false, true]) {
      w = await world({ lines: { go: 1, pay: 2 } })
      w.readings.go.spent = { back: Date.now() + 3 * HOUR }
      await w.rpc({ kind: 'refresh' })
      w.zero()
      let hit = false
      // gate：席位拿到了、还没发出那一刻动手。
      if (gate) w.wire.beforeGate = async () => { if (!hit) { hit = true; await act() } }
      const job = await w.say('P')
      if (!gate) await act()
      await w.pass(SEC)
      const at = w.paid()
      for (const p of w.posts) if (p.open) await p.refuse(503)
      await w.pass(7 * HOUR)
      out.push(`${what}${gate ? '（发出前一刻）' : '（发出以后）'}：官方 ${at} → ${w.paid()} 笔`)
      expect(w.paid(), out.at(-1)).toBe(gate ? 0 : 1)
      if (job.running) await job.stop()
      await w.close()
    }
  }
  w = undefined as never
  console.log('[关和停] ' + out.join('；'))
}, 60_000)
