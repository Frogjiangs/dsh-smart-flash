/** 一条消息能排 6 小时：它自己反复发不成时越歇越久，不会几秒一次地打服务商，也不会把别的对话挤去付费。
 * 真实插件入口、本地假上游、模拟时钟，台子见 seat-decision-rig.ts。 */
import { afterEach, describe, expect, it } from 'vitest'
import { MIN, SEC, world, type Post, type World } from './seat-decision-rig.ts'

const open: World[] = []
afterEach(async () => { for (const w of open.splice(0)) await w.close() })
async function start(o: Parameters<typeof world>[0]): Promise<World> {
  const w = await world(o)
  open.push(w)
  w.zero()
  return w
}
/** 走 `ms`，途中每一笔都按 `answer` 答复（过 300 毫秒）。 */
async function answering(w: World, ms: number, answer: (p: Post) => Promise<void>, every?: { ms: number; run: () => Promise<unknown> }) {
  let next = 0
  for (const end = w.now() + ms; w.now() < end;) {
    if (every && w.now() >= next) { next = w.now() + every.ms; await every.run() }
    for (const p of w.posts.filter(p => p.open && w.now() - p.ms >= 300)) await answer(p)
    await w.pass(100)
  }
}
const sends = (w: World, who = 'P') => w.posts.filter(p => p.who === who).length

describe('自己反复发不成', () => {
  it.each([['新消息', 429], ['新消息', 503], ['目标', 429]] as const)('两个账号都一直说“1 秒后再来”（%s，%i）：半小时里一共不超过 45 次', async (kind, status) => {
    const w = await start({ lines: { go: 3, ol: 3 } })
    const job = await (kind === '目标' ? w.auto('P') : w.say('P'))
    await answering(w, 30 * MIN, p => p.refuse(status, { after: 1 }))
    expect(job.running).toBe(true)
    expect(sends(w)).toBeGreaterThan(20)
    expect(sends(w)).toBeLessThanOrEqual(45)
    expect(await w.afterStop()).toEqual([])
  })
  it('只有这一条总被 500 拒绝，别的对话都正常，官方开着：一共不超过 45 次，别人几乎不付费', async () => {
    const w = await start({ lines: { go: 3, ol: 3, pay: 2 } })
    await w.say('P')
    let n = 0
    await answering(w, 30 * MIN, p => p.who === 'P' ? p.refuse(500) : p.ok(), { ms: 20 * SEC, run: () => w.say(`q${n++ % 2}`) })
    expect(w.paid('P')).toBe(1)
    expect(sends(w)).toBeLessThanOrEqual(45)
    expect(w.paid() - 1, `别人发了 ${n} 笔`).toBeLessThanOrEqual(8)
    expect(await w.afterStop()).toEqual([])
  })
  it('歇着的时候，没失败过的账号空出来：当场发过去', async () => {
    const w = await start({ lines: { go: 1, ol: 1 } })
    const x = await w.hold('x', 'ol')
    w.zero()
    await w.say('P')
    const broken = async (p: Post) => { if (p.who === 'P') await p.refuse(500) }
    await answering(w, 10 * MIN, broken)
    // 歇多久带正负两成的随机：十分钟那一刻它可能正好在发，等这一笔有了答复才是歇着。
    while (w.posts.some(p => p.who === 'P' && p.open)) await answering(w, 100, broken)
    expect(w.waiting('P')?.reason).toBeDefined()
    const at = w.now()
    await x.ok()
    expect(w.last('P')).toMatchObject({ line: 'ol', ms: at })
    expect(await w.afterStop()).toEqual([])
  })
  it('一条线反复失败，另一条只失败过一次：另一条歇完就当场发过去，不跟着多歇', async () => {
    const w = await start({ lines: { go: 1, ol: 1 } })
    await w.say('P')
    let ol = 0
    await answering(w, 5 * MIN, p => p.line === 'ol' ? (ol = w.now(), p.refuse(429, { after: 300 })) : p.refuse(500))
    expect(ol).toBeGreaterThan(0)
    await answering(w, 10 * SEC, async p => { if (p.line === 'go') await p.refuse(500) })
    expect(w.last('P').line).toBe('ol')
    expect(w.last('P').ms - ol - 300 * SEC).toBeLessThanOrEqual(300)
    expect(await w.afterStop()).toEqual([])
  })
  it('服务商坏了十分钟后好了：一分钟出头之内自己发出去，只答一次', async () => {
    const w = await start({ lines: { go: 1 } })
    const job = await w.say('P')
    await answering(w, 10 * MIN, p => p.refuse(503, { after: 2 }))
    const at = w.now(), before = sends(w)
    await answering(w, 75 * SEC, p => p.ok())
    expect([job.end, sends(w) - before]).toEqual(['stop', 1])
    expect((job.endMs ?? 0) - at).toBeLessThanOrEqual(75 * SEC)
    expect(await w.afterStop()).toEqual([])
  })
  it('歇着的时候按停止：当场离开，之后不再发', async () => {
    const w = await start({ lines: { go: 1 } })
    const job = await w.say('P')
    await answering(w, 10 * MIN, p => p.refuse(503, { after: 2 }))
    const at = w.now()
    await job.stop()
    expect([job.running, job.end, job.endMs]).toEqual([false, 'aborted', at])
    expect(await w.afterStop()).toEqual([])
  })
})
