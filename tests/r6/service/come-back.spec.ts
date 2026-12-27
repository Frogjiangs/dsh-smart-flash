/** 额度恢复、电脑睡醒的那一刻：正在等的那一步接着等说好的那么久，不当场报错；也不会没完没了，停掉的不会再发。
 * 每组第一道来自“忙一整天”：额度是编号 141（只有一个 Go 的用户），睡醒是编号 122、29。真实插件入口，假上游，模拟时钟。 */
import { afterEach, describe, expect, it } from 'vitest'
import { HOUR, MIN, SEC, world, type World } from './seat-decision-rig.ts'

let open: World | undefined
afterEach(async () => { await open?.close(); open = undefined })

describe('额度用完，T3 派来的话等着它恢复', () => {
  /** 一个 Go，额度十分钟后恢复；`names` 都在等，等到恢复前一分钟。 */
  async function waiting(seats: number, ...names: string[]) {
    const w = open = await world({ lines: { go: seats } })
    w.readings.go.spent = { back: Date.now() + 10 * MIN }
    await w.rpc({ kind: 'refresh' })
    for (const n of names) w.t3(n)
    w.zero()
    const jobs = []
    for (const n of names) jobs.push(await w.say(n))
    await w.pass(9 * MIN)
    expect(w.log()).toEqual([])
    expect(jobs.map(j => j.running)).toEqual(names.map(() => true))
    return { w, jobs }
  }

  it('恢复那一刻没抢到位子的接着排队，前一件做完就轮到它', async () => {
    const { w, jobs } = await waiting(3, 't3-a', 't3-b', 't3-c')
    // 三个位子，最后一个留给用户：两件先开工。
    await w.pass(2 * MIN)
    expect(w.posts.map(p => p.who)).toEqual(['t3-a', 't3-b'])
    expect(jobs[2]!.text).toBeUndefined()
    await w.last('t3-a').ok()
    await w.pass(SEC)
    expect(w.last('t3-c').line).toBe('go')
  }, 30 * SEC)

  it('一直没有空位：从恢复算起两分钟，照旧说线路满着', async () => {
    const { w, jobs } = await waiting(3, 't3-a', 't3-b', 't3-c')
    await w.pass(MIN + 5 * SEC)
    expect(w.posts.map(p => p.who)).toEqual(['t3-a', 't3-b'])
    await w.pass(110 * SEC)
    expect(jobs[2]!.running).toBe(true)
    await w.pass(20 * SEC)
    expect(jobs[2]).toMatchObject({ running: false, end: 'error', text: expect.stringContaining('这条消息没发出去') })
    expect(w.log('t3-c')).toEqual([])
  }, 30 * SEC)

  it('抢到了位子，第一笔却没成：两分钟里接着试', async () => {
    const { w, jobs } = await waiting(3, 't3-a')
    await w.pass(MIN + 5 * SEC)
    await w.last('t3-a').refuse(503)
    await w.pass(10 * SEC)
    expect(jobs[0]!.text).toBeUndefined()
    expect(w.log('t3-a')).toHaveLength(2)
    await w.last('t3-a').ok()
    expect(jobs[0]!.end).toBe('stop')
  }, 30 * SEC)

  it('刚恢复又说用完，每次都说半分钟后再来：最多再试两分钟就说清楚', async () => {
    const { w, jobs } = await waiting(3, 't3-a')
    const from = w.now() + MIN
    w.wire.serve = async function* (post) {
      post.open = false
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 429, message: 'usage limit reached', providerRetryAfterMs: 30 * SEC } } } as never
    }
    await w.pass(10 * MIN)
    expect(jobs[0]).toMatchObject({ running: false, end: 'error' })
    expect(jobs[0]!.endMs! - from).toBeLessThan(150 * SEC)
    expect(w.posts.length).toBeLessThanOrEqual(6)
  }, 30 * SEC)

  it('等的时候停掉的，恢复以后不会再发', async () => {
    const { w, jobs } = await waiting(3, 't3-a', 't3-b', 't3-c')
    await jobs[0]!.stop()
    await w.pass(5 * MIN)
    expect(w.posts.map(p => p.who)).toEqual(['t3-b', 't3-c'])
    expect(await w.afterStop()).toEqual([])
  }, 60 * SEC)
})

describe('排着队，电脑睡了二十分钟，醒来先没有网', () => {
  /** 三个位子都占着，T3 的一句话在排队时电脑睡着；醒来空出两个位子，第一笔马上发出。 */
  async function awake() {
    const w = open = await world({ lines: { go: 3 } })
    const busy = [await w.hold('a', 'go'), await w.hold('b', 'go'), await w.hold('c', 'go')]
    w.t3('t3-a')
    w.zero()
    const job = await w.say('t3-a')
    await w.pass(30 * SEC)
    expect(w.log('t3-a')).toEqual([])
    w.nap(20 * MIN, true)
    const woke = w.now()
    await busy[0]!.quit()
    await busy[1]!.quit()
    await w.pass(SEC)
    expect(w.log('t3-a')).toHaveLength(1)
    return { w, job, woke }
  }

  it('第一笔没连上，过几秒网通了再发，不当场报错', async () => {
    const { w, job } = await awake()
    await w.last('t3-a').drop()
    // 网通了。
    await w.pass(15 * SEC)
    expect(job.text).toBeUndefined()
    expect(w.log('t3-a')).toHaveLength(2)
    await w.last('t3-a').ok()
    expect(job.end).toBe('stop')
  }, 30 * SEC)

  it('睡前线路在歇着，睡着时歇够了：一睁眼就轮到它，第一笔没连上也一样', async () => {
    const w = open = await world({ lines: { go: 3 } })
    w.t3('t3-a')
    const job = await w.say('t3-a')
    await w.last('t3-a').refuse(503)
    w.nap(20 * MIN, true)
    await w.pass(SEC)
    expect(w.log('t3-a')).toHaveLength(2)
    await w.last('t3-a').drop()
    await w.pass(15 * SEC)
    expect(job.text).toBeUndefined()
    expect(w.log('t3-a')).toHaveLength(3)
    await w.last('t3-a').ok()
    expect(job.end).toBe('stop')
  }, 30 * SEC)

  it('睡前这条线一直在出错，一歇就是一分钟：醒来从头数，没连上过几秒就再试', async () => {
    const w = open = await world({ lines: { go: 3 } })
    const me = await w.say('me')
    for (let n = 0; n < 6; n++) {
      await w.last('me').refuse(503)
      await w.pass(75 * SEC)
    }
    await w.last('me').refuse(503)
    await me.stop()
    w.t3('t3-a')
    const job = await w.say('t3-a')
    expect(w.log('t3-a')).toEqual([])
    w.nap(20 * MIN, true)
    await w.pass(SEC)
    expect(w.log('t3-a')).toHaveLength(1)
    await w.last('t3-a').drop()
    await w.pass(5 * SEC)
    expect(job.text).toBeUndefined()
    expect(w.log('t3-a')).toHaveLength(2)
    await w.last('t3-a').ok()
    expect(job.end).toBe('stop')
  }, 30 * SEC)

  it('睡前这一步自己也被拒了很多次，一觉睡过了它的六小时：醒来同样过几秒就再试', async () => {
    const w = open = await world({ lines: { go: 3 } })
    w.child('kid', 'boss')
    const job = await w.auto('kid', 'agent-message')
    for (let n = 0; n < 9; n++) {
      await w.last('kid').refuse(503)
      await w.pass(75 * SEC)
    }
    await w.last('kid').refuse(503)
    await w.pass(SEC)
    w.nap(9 * HOUR, true)
    await w.pass(SEC)
    await w.last('kid').drop()
    await w.pass(5 * SEC)
    expect(job.text).toBeUndefined()
    expect(w.last('kid').open).toBe(true)
    await w.last('kid').ok()
    expect(job.end).toBe('stop')
  }, 30 * SEC)

  it('网一直不通：醒来大约一分钟就说清楚，不是一直试', async () => {
    const { w, job, woke } = await awake()
    for (let s = 0; s < 180 && job.running; s++) {
      if (w.last('t3-a').open) await w.last('t3-a').drop()
      await w.pass(SEC)
    }
    expect(job).toMatchObject({ running: false, end: 'error' })
    // 歇多久带随机：下一次来不及在一分钟里再试的，当场就说，所以不看它几秒说的，看它试过几次。
    expect(job.endMs! - woke).toBeLessThan(75 * SEC)
    expect(w.log('t3-a').length).toBeGreaterThanOrEqual(4)
    expect(w.log('t3-a').length).toBeLessThanOrEqual(8)
  }, 30 * SEC)

  it('没连上以后停掉的，网通了也不会再发', async () => {
    const { w, job } = await awake()
    await w.last('t3-a').drop()
    await job.stop()
    await w.pass(5 * MIN)
    expect(w.log('t3-a')).toHaveLength(1)
    expect(await w.afterStop()).toEqual([])
  }, 60 * SEC)
})
