/** 一条线要人去修（Key 无效、没有权限、模型不在、欠费）：修好以后，正在等的那一步马上回去；没修好之前不去敲；
 * 什么时候付费、什么时候报错都不因此改变。欠费的线自己歇六小时，充值以后点刷新，或者读数从没钱变成有钱，才算修好。
 * 来自“忙一整天”编号 134：令牌修好以后，那一步又陪着别家等了 57 分钟。真实插件入口、本地假上游、模拟时钟。 */
import { afterEach, describe, expect, it } from 'vitest'
import { HOUR, MIN, SEC, world, type World } from './seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })
const clean = async (w: World) => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])
const BROKEN = [[401, 'Key 无效'], [403, '没有权限'], [404, '模型不在'], [402, '欠费']] as const

/** Go 的额度 `back` 之后才恢复，Ollama 要人去修：消息先发给 Ollama，被拒，然后等着 Go。 */
async function waitingForGo(status: number, back = 3 * HOUR) {
  w = await world({ lines: { go: 1, ol: 2 } })
  w.readings.go.spent = { back: Date.now() + back }
  await w.rpc({ kind: 'refresh' })
  w.zero()
  const job = await w.say('me')
  await w.last('me').refuse(status)
  await w.pass(MIN)
  expect(w.log()).toEqual(['me→ol@0'])
  expect(job.running).toBe(true)
  return { w, job }
}

describe('修好了', () => {
  it.each(BROKEN)('%i（%s）修好、点了刷新：正在等的这一步回那条线', async status => {
    const { w, job } = await waitingForGo(status)
    await w.rpc({ kind: 'refresh' })
    // 线确实好了：别的对话当场就能用它。
    await w.say('other')
    expect(w.last('other').line).toBe('ol')
    await w.last('other').ok()
    await w.pass(2 * MIN)
    expect(w.log('me')).toEqual(['me→ol@0', expect.stringMatching(/^me→ol@/)])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
  })

  it.each([401, 402])('%i，在 DSH 里换了 Key，没点刷新：也当场回去', async status => {
    const { w, job } = await waitingForGo(status)
    w.ctx.emit('credentials/reference-updated', 'KEY_ol')
    await w.pass()
    expect(w.log()).toEqual(['me→ol@0', 'me→ol@60'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
  })

  it('等的时候停止，之后修好也不再发', async () => {
    const { w, job } = await waitingForGo(401)
    await job.stop()
    expect(job.end).toBe('aborted')
    await w.rpc({ kind: 'refresh' })
    await w.pass(5 * MIN)
    expect(w.log()).toEqual(['me→ol@0'])
    await clean(w)
  })
})

describe('没修好', () => {
  it.each(BROKEN)('%i（%s）：将近六小时里只敲第一次；每点一次刷新多敲一次', async status => {
    const { w, job } = await waitingForGo(status, 5.9 * HOUR)
    await w.pass(2 * HOUR)
    expect(w.posts.length).toBe(1)
    for (const n of [2, 3, 4]) {
      await w.rpc({ kind: 'refresh' })
      expect(w.posts.length).toBe(n)
      await w.last('me').refuse(status)
      await w.pass(HOUR)
      expect(w.posts.length).toBe(n)
    }
    expect(job.running).toBe(true)
    await w.pass(HOUR)
    expect(w.posts.map(p => p.line), 'Go 一恢复就发过去').toEqual(['ol', 'ol', 'ol', 'ol', 'go'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
  })

  it.each([[403, '没权限'], [404, '找不到模型'], [402, '余额不足']] as const)('余量读得出、发送一直 %i：读到余量不算修好，不来回敲', async (status, word) => {
    const { w } = await waitingForGo(status, 5.9 * HOUR)
    w.readings.ol.hold = true
    void w.rpc({ kind: 'refresh' })
    await w.pass()
    expect(w.posts.length).toBe(2)
    await w.last('me').refuse(status)
    await w.pass(2 * SEC)
    await w.answerReads()
    expect((await w.panel('me')).endpoints.find(e => e.route === 'ollama')).toMatchObject({ state: 'cooldown', reason: expect.stringContaining(word) })
    await w.pass(HOUR)
    expect(w.posts.length).toBe(2)
    await clean(w)
  })

  it('五条消息一起等：点一次刷新，坏线最多收到它能同时跑的那几笔', async () => {
    const { w } = await waitingForGo(401)
    for (const who of ['a', 'b', 'c', 'd']) await w.say(who)
    expect(w.posts.length).toBe(1)
    await w.rpc({ kind: 'refresh' })
    expect(w.posts.length).toBe(3)
    for (const p of w.posts.filter(p => p.open)) await p.refuse(401)
    await w.pass(HOUR)
    expect(w.posts.length).toBe(3)
    await clean(w)
  })
})

describe('欠费', () => {
  /** 目标、T3 和用户的消息先发给 Ollama：欠费，读数也说没钱了。Go 的额度 `back` 以后恢复。 */
  async function broke(back: number, start = () => w!.say('me')) {
    w = await world({ lines: { go: 1, ol: 2 } })
    w.readings.go.spent = { back: Date.now() + back }
    await w.rpc({ kind: 'refresh' })
    w.t3('t3-a')
    w.zero()
    const job = await start()
    w.readings.ol.spent = {}
    await w.last(job.who).refuse(402)
    expect(w.log()).toEqual([`${job.who}→ol@0`])
    return { w, job }
  }
  it('充值以后没点刷新：一分钟里读数说又有钱了，正在等的这一步当场回去；新开的对话也能用', async () => {
    const { w, job } = await broke(3 * HOUR)
    await w.pass(10 * MIN)
    expect(w.posts.length, '还没充值').toBe(1)
    delete w.readings.ol.spent
    await w.pass(MIN)
    expect(w.log()).toEqual(['me→ol@0', expect.stringMatching(/^me→ol@6\d\d$/)])
    await w.say('other')
    expect(w.last('other').line).toBe('ol')
    await w.last('other').ok()
    await w.last('me').ok()
    expect(job.end).toBe('stop')
    await clean(w)
  })
  it('回去以后又被限流：歇完接着用它，不会再等 Go 三小时', async () => {
    const { w, job } = await broke(3 * HOUR)
    delete w.readings.ol.spent
    await w.rpc({ kind: 'refresh' })
    await w.last('me').refuse(429, { after: 30 })
    await w.pass(31 * SEC)
    expect(w.log()).toEqual(['me→ol@0', 'me→ol@0', 'me→ol@30'])
    await w.last('me').ok()
    expect(job.end).toBe('stop')
    await clean(w)
  })
  it.each([['用户的消息', () => w!.say('me')], ['目标', () => w!.auto('me')], ['T3', () => w!.auto('t3-a', 'agent-message')]] as const)(
    '等额度等多久不变（%s）：Go 三小时后恢复就等到它，三天后才恢复就当场报错', async (_name, start) => {
      const { w: a, job } = await broke(3 * HOUR, start)
      await a.pass(3 * HOUR + 50)
      expect(a.log()).toEqual([`${job.who}→ol@0`, `${job.who}→go@10800`])
      await clean(a)
      await a.close()
      const { job: far } = await broke(72 * HOUR, start)
      expect([far.running, far.end]).toEqual([false, 'error'])
      expect(far.text).toMatch(/余额不足/)
    })
  it('目标等过了六小时：欠费的线自己歇完了也不去敲', async () => {
    const { w: a } = await broke(5.9 * HOUR, () => w!.auto('me'))
    delete a.readings.ol.spent
    a.readings.ol.hold = true
    await a.pass(5.9 * HOUR + 50)
    expect(a.last('me').line).toBe('go')
    await a.last('me').refuse(429, { quota: true, after: 5 * 3_600 })
    await a.pass(5 * HOUR + 50)
    expect(a.posts.map(p => p.line)).toEqual(['ol', 'go', 'go'])
    await clean(a)
  })
})

describe('官方余额开着', () => {
  /** me 的原账号是 Ollama，要人去修；`full` 时 Go 也没有空位。 */
  async function homeBroken(status: number, full: boolean) {
    w = await world({ lines: { go: 1, ol: 1, pay: 1 } })
    await w.settle('me', 'ol')
    if (full) await w.hold('x', 'go')
    w.zero()
    await w.say('me')
    await w.last('me').refuse(status)
    return w
  }
  it.each([401, 403, 404, 402])('原账号 %i：别的订阅有空位就去那里，不付费', async status => {
    const w = await homeBroken(status, false)
    expect(w.log()).toEqual(['me→ol@0', 'me→go@0'])
    await clean(w)
  })
  it.each([401, 403, 404, 402])('原账号 %i、别的订阅都满：当场走官方，这一步只付一次', async status => {
    const w = await homeBroken(status, true)
    expect(w.log('me')).toEqual(['me→ol@0', 'me→pay@0 付费'])
    await w.last('me').refuse(500)
    await w.pass(5 * MIN)
    expect(w.paid()).toBe(1)
    await clean(w)
  })
  it.each([401, 402])('付过官方又没成，原账号（%i）修好了：回原账号，不再付', async status => {
    const w = await homeBroken(status, true)
    await w.last('me').refuse(500)
    await w.pass(MIN)
    await w.rpc({ kind: 'refresh' })
    expect(w.log('me')).toEqual(['me→ol@0', 'me→pay@0 付费', 'me→ol@60'])
    await clean(w)
  })
  it('官方自己的 Key 坏了又修好：那次没扣钱，这一步可以再去；再去的那次可能扣了，同一步不再付第二次', async () => {
    const w = await homeBroken(401, true)
    await w.last('me').refuse(401)
    await w.pass(MIN)
    await w.rpc({ kind: 'refresh' })
    await w.last('me').refuse(401)
    expect(w.log('me')).toEqual(['me→ol@0', 'me→pay@0 付费', 'me→ol@60', 'me→pay@60 付费'])
    await w.last('me').refuse(500)
    await w.pass(5 * MIN)
    await w.rpc({ kind: 'refresh' })
    await w.last('me').refuse(401)
    await w.pass(5 * MIN)
    expect(w.paid()).toBe(2)
    await clean(w)
  })
})

describe('等不来的，当场说', () => {
  it('两条线都要人去修：第二条一拒就报错，说清原因', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    const job = await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').refuse(401)
    expect(w.posts.length).toBe(2)
    expect(job).toMatchObject({ end: 'error', endMs: w.posts[1]!.ms })
    expect(job.text).toMatch(/密钥无效/)
    await clean(w)
  })
  it('正排着别家的空位，别家也坏了：当场报错，不接着排', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('me', 'ol')
    const x = await w.hold('x', 'go')
    const job = await w.say('me')
    await w.last('me').refuse(403)
    await w.pass(MIN)
    expect(job.running).toBe(true)
    await w.failAndLeave(x, 401)
    expect(job.end).toBe('error')
    expect(job.text).toMatch(/没权限/)
    await clean(w)
  })
  it('一条线要人去修，随后网断了：照旧一分钟内说网络断了', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('me', 'ol')
    w.zero()
    const job = await w.say('me')
    await w.last('me').refuse(401)
    for (let i = 0; i < 90 && job.running; i++) {
      if (w.last('me').open) await w.last('me').drop()
      await w.pass(SEC)
    }
    expect(job.end).toBe('error')
    expect(job.text).toMatch(/网络断了/)
    expect(job.endMs).toBeLessThanOrEqual(MIN)
    await clean(w)
  })
})
