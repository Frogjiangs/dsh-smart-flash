/** 官方用 HTTP 状态码明说没接单（503、429），不算这一步付过：官方照普通线路歇一会儿，歇完这一步还能再去。要人去修的
 * （401、402、403、404）也没接单：修好以前不去，修好就能去。
 * 别的都可能已经扣了钱（别的状态码、断开、没出字；没有状态码的，话说得再像没连上也不算数），记号留着，这一步以后只用
 * 订阅。真收钱，同一步最多一次。
 * 真实插件入口、本地假上游、模拟时钟。真的 pi-ai 怎么写这些报错，见 not-sent-truth。 */
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { asLiveView, formatWaitingText } from '../../../subscription/client-live.tsx'
import { HOUR, MIN, SEC, world, type Job, type LineId, type World } from './seat-decision-rig.ts'

let w: World
afterEach(async () => { await w?.close(); vi.restoreAllMocks() })
const clean = async () => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])

type Failure = { code?: string; status?: number; message: string; providerRetryAfterMs?: number }
const net = (message: string): Failure => ({ message: `Connection error.: ${message}` })
const NOT_TAKEN: [string, Failure][] = [
  ['503', { status: 503, message: '503: overloaded' }],
  ['429', { status: 429, message: '429: too many requests' }],
]
const OFFLINE = net('connect ECONNREFUSED 1.2.3.4:443')
const MAYBE_PAID: [string, Failure][] = [
  ...[500, 502, 504, 408, 409].map((status): [string, Failure] => [String(status), { status, message: `${status}: failed` }]),
  ['连接被拒', OFFLINE],
  ['两个地址都连不上', net('AggregateError (ECONNREFUSED)')],
  ['查不到域名', net('getaddrinfo ENOTFOUND api.deepseek.com')],
  ['域名服务没回应', net('getaddrinfo EAI_AGAIN api.deepseek.com')],
  ['网络不可达', net('connect ENETUNREACH 1.2.3.4:443')],
  ['主机不可达', net('connect EHOSTUNREACH 1.2.3.4:443')],
  ['连接超时', net('Connect Timeout Error (attempted address: api.deepseek.com:443, timeout: 10000ms) (UND_ERR_CONNECT_TIMEOUT)')],
  ['证书过期', net('certificate has expired (CERT_HAS_EXPIRED)')],
  ['空回答', { code: 'EMPTY_RESPONSE', message: 'model "deepseek-flash" returned a completed response with no content' }],
  ['发出以后连接断', net('read ECONNRESET')],
  ['对方关了连接', net('other side closed (UND_ERR_SOCKET)')],
  ['ETIMEDOUT，看着像没连上', net('connect ETIMEDOUT 1.2.3.4:443')],
  ['ETIMEDOUT，等回答的时候', net('read ETIMEDOUT')],
  ['连上以后网络不可达', net('read ENETUNREACH')],
  ['发到一半主机不可达', net('write EHOSTUNREACH')],
  ['登录账号付的那条，断了不说原因', { message: 'DeepSeek Messages transport failed' }],
  ['接了单（200）才说太忙', { code: 'SERVER', message: 'Overloaded' }],
  ['接了单（200）才说太频繁', { code: 'RATE_LIMIT', message: 'Rate limit reached' }],
]
const DOWN = NOT_TAKEN[0]![1]
const BROKE = [
  [401, 'Key 无效', async () => { w.ctx.emit('credentials/reference-updated', 'KEY_pay') }],
  [402, '余额用完', async () => { delete w.readings.pay.spent; await w.switchOfficial(true) }],
  [403, '没有权限', () => w.rpc({ kind: 'refresh' })],
  [404, '模型不在', () => w.rpc({ kind: 'refresh' })],
] as const
const fail = (failure: Failure): StreamChunk => ({ type: 'finish', reason: { kind: 'error', failure: { code: 'TRANSPORT', ...failure } } }) as StreamChunk
/** 从现在起上游自己答：这条线的每一笔都这样收场，别的线照旧由考题来答。 */
const always = (line: string, failure: Failure) => {
  const others = w.wire.serve
  w.wire.serve = (post, req) => post.line !== line ? others?.(post, req) : (async function* () {
    post.open = false
    yield fail(failure)
  })()
}
/** 官方每一笔的时刻，秒。 */
const paidAt = () => w.posts.filter(p => p.paid).map(p => Math.round(p.ms / SEC))

const STEPS = ['刚发的消息', '工具做完后的下一步', '子任务', '目标', '主会话续聊'] as const
type Step = typeof STEPS[number]
/** Go 的额度用完，三小时后恢复，所以这一步在官方上占着一笔；时间从这笔发出算起。 */
async function onOfficial(step: Step, more: Partial<Parameters<typeof world>[0]> = {}) {
  w = await world({ lines: { go: 1, pay: 3 }, ...more })
  const who = { 刚发的消息: 'P', 工具做完后的下一步: 'P', 子任务: 'C', 目标: 'G', 主会话续聊: 'P2' }[step]
  if (step === '工具做完后的下一步') { await w.say(who); await w.last(who).tool() }
  if (step === '子任务') w.child(who, 'M')
  if (step === '主会话续聊') { await w.settle(who, 'go'); await w.pass(SEC) }
  w.readings.go.spent = { back: Date.now() + 3 * HOUR }
  await w.rpc({ kind: 'refresh' })
  w.zero()
  const job = await (step === '工具做完后的下一步' ? w.next(who) : step === '子任务' ? w.auto(who, 'agent-message') : step === '目标' ? w.auto(who) : w.say(who))
  expect(w.log()).toEqual([`${who}→pay@0 付费`])
  return { who, job }
}
const goBack = async () => { delete w.readings.go.spent; await w.rpc({ kind: 'refresh' }) }

describe.each(NOT_TAKEN)('官方没接单：%s', (_name, failure) => {
  it.each(STEPS)('%s：不当场再敲，歇两秒再去，答完', async step => {
    const { who, job } = await onOfficial(step)
    await w.last(who).drop(failure)
    expect([job.running, w.paid()]).toEqual([true, 1])
    await w.pass(3 * SEC)
    expect(paidAt()).toEqual([0, 2])
    await w.last(who).ok()
    expect(job.end).toBe('stop')
    await clean()
  })
})

describe.each(MAYBE_PAID)('官方可能已经扣了钱：%s', (_name, failure) => {
  it.each(STEPS)('%s：不再去官方，订阅一恢复就用订阅答完', async step => {
    const { who, job } = await onOfficial(step)
    await w.last(who).drop(failure)
    await w.pass(10 * MIN)
    expect(paidAt()).toEqual([0])
    // 刚发的消息/主会话续聊，哪条线都没回过话：十几秒就说是网络，和以前一样。
    if ((step === '刚发的消息' || step === '主会话续聊') && !job.running) { expect(job.text).toContain('网络'); return clean() }
    await goBack()
    expect([job.running, w.last(who).line]).toEqual([true, 'go'])
    await w.last(who).ok()
    expect([job.end, w.paid()]).toEqual(['stop', 1])
    await clean()
  })
})

describe.each(BROKE)('官方没接单，要人去修：%i %s', (status, _name, act) => {
  const mend = async () => { await act(); await w.pass(SEC) }
  const refuse = async (who: string) => {
    if (status === 402) w.readings.pay.spent = {}
    await w.last(who).refuse(status)
  }
  it.each(STEPS)('%s：没修好以前不再去；修好又开着，当场去，真收钱一次', async step => {
    const { who, job } = await onOfficial(step)
    await refuse(who)
    await w.pass(20 * MIN)
    expect([job.running, w.paid()]).toEqual([true, 1])
    await mend()
    expect(paidAt()).toEqual([0, 1_200])
    await w.last(who).ok()
    expect(job.end).toBe('stop')
    await clean()
  })
  it('没真修好就点了：再去一次，又停下，不来回敲', async () => {
    const { who, job } = await onOfficial('工具做完后的下一步')
    await refuse(who)
    await mend()
    await refuse(who)
    await w.pass(20 * MIN)
    expect([job.running, paidAt()]).toEqual([true, [0, 0]])
    await clean()
  })
  it('修好以后再去，这次可能扣了钱：到此为止', async () => {
    const { who, job } = await onOfficial('工具做完后的下一步')
    await refuse(who)
    await mend()
    await w.last(who).refuse(500)
    await mend()
    await w.pass(20 * MIN)
    expect([job.running, w.paid()]).toEqual([true, 2])
    await clean()
  })
  it('没修好的时候订阅恢复了：用订阅答完', async () => {
    const { who, job } = await onOfficial('刚发的消息')
    await refuse(who)
    await w.pass(MIN)
    await goBack()
    // 刷新也会让官方再试一次机会，可是订阅总是先用。
    expect(w.last(who).line).toBe('go')
    await w.last(who).ok()
    expect([job.end, w.paid()]).toEqual(['stop', 1])
    await clean()
  })
})

it.each([400, 413, 422])('官方答 %i，请求本身有问题：直接报给他，不换线，不再去', async status => {
  const { who, job } = await onOfficial('工具做完后的下一步')
  await w.last(who).refuse(status)
  expect([job.running, job.end]).toEqual([false, 'error'])
  await w.pass(4 * HOUR)
  expect(w.posts.length).toBe(1)
  await clean()
})

describe('记号什么时候留着', () => {
  it.each(STEPS)('%s，官方连上 45 秒不出字：掐断以后不再去', async step => {
    const { who } = await onOfficial(step, { watchdogs: true })
    await w.pass(50 * SEC)
    expect(w.last(who).dropped).toBe(true)
    await w.pass(10 * MIN)
    expect(paidAt()).toEqual([0])
    await clean()
  })
  it.each(STEPS)('%s，答到一半断开，DSH 重做：不再去', async step => {
    const { who } = await onOfficial(step)
    await w.last(who).cut()
    await w.pass(SEC)
    await w.redo(who)
    await w.pass(10 * MIN)
    expect(paidAt()).toEqual([0])
    await clean()
  })
  it('没接单两次，第三次可能扣了钱：到此为止', async () => {
    const { who, job } = await onOfficial('工具做完后的下一步')
    for (const failure of [DOWN, NOT_TAKEN[1]![1], { status: 500, message: '500: failed' }]) {
      await w.last(who).drop(failure)
      await w.pass(6 * SEC)
    }
    await w.pass(10 * MIN)
    expect([job.running, w.paid()]).toEqual([true, 3])
    await clean()
  })
  it('没接单一次，再去答到一半断开，DSH 重做：不再去', async () => {
    const { who } = await onOfficial('工具做完后的下一步')
    await w.last(who).drop(DOWN)
    await w.pass(3 * SEC)
    await w.last(who).cut()
    await w.pass(SEC)
    await w.redo(who)
    await w.pass(10 * MIN)
    expect(paidAt()).toEqual([0, 2])
    await clean()
  })
  it('官方可能扣了钱，之后订阅答 503、连不上：那是订阅的事，记号还在', async () => {
    w = await world({ lines: { go: 1, ol: 1, pay: 3 } })
    await w.say('P')
    await w.last('P').tool()
    w.zero()
    always('go', DOWN)
    always('ol', OFFLINE)
    always('pay', { status: 500, message: '500: failed' })
    const job = await w.next('P')
    await w.pass(10 * MIN)
    expect([job.running, w.paid()]).toEqual([true, 1])
    expect(w.posts.length, '订阅一直在试').toBeGreaterThan(10)
    await clean()
  })
  it('同一次里发了第二次，被闸门拦下，看到的 503 说不清是哪次的：记号留着', async () => {
    let twice = false
    w = await world({ lines: { go: 1, pay: 3 } })
    w.ctx.on('llm/stream', (req: { provider: string }, next: () => AsyncIterable<StreamChunk>) => req.provider !== 'deepseek' ? next() : (async function* () {
      for await (const _ of next()) { /* 第一次发出去的结果被盖住 */ }
      for await (const _ of next()) twice = true
      yield fail(DOWN)
    })())
    w.readings.go.spent = { back: Date.now() + 3 * HOUR }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    const job = await w.auto('G')
    await w.last('G').refuse(500)
    expect([twice, job.running, w.paid()]).toEqual([true, false, 1])
    await w.redo('G')
    await w.pass(10 * MIN)
    expect(paidAt()).toEqual([0])
    await clean()
  })
  it.each([['没接单', DOWN, 2], ['可能扣了钱', { status: 500, message: '500: failed' }, 1], ['还在路上', undefined, 1]] as const)(
    '官方%s，插件热重载，再重做同一步：官方一共收到 %i 次', async (_name, failure, sends) => {
      const { who } = await onOfficial('工具做完后的下一步')
      if (failure) await w.last(who).drop(failure)
      await w.unload()
      await w.enable()
      // 重新读到 Go 的额度用完，才轮得到官方。
      await w.rpc({ kind: 'refresh' })
      await w.redo(who)
      await w.pass(10 * SEC)
      expect(w.log()).toEqual(paidAt().map(at => `${who}→pay@${at} 付费`))
      expect(w.paid()).toBe(sends)
      await clean()
    })
})

describe('官方歇多久，和别的线路一样', () => {
  it('没说多久：2 秒起，每次翻倍，最长一分钟', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    await onOfficial('目标')
    always('pay', DOWN)
    await w.last('G').drop(DOWN)
    await w.pass(5 * MIN)
    expect(paidAt()).toEqual([0, 2, 6, 14, 30, 62, 122, 182, 242])
    await clean()
  })
  it('说了 90 秒：90 秒以后再去，早一秒也不去', async () => {
    const { who, job } = await onOfficial('刚发的消息')
    await w.last(who).drop({ ...DOWN, providerRetryAfterMs: 90 * SEC })
    await w.pass(89 * SEC)
    expect(w.paid()).toBe(1)
    await w.pass(2 * SEC)
    expect(paidAt()).toEqual([0, 90])
    await w.last(who).ok()
    expect(job.end).toBe('stop')
    await clean()
  })

  /** `line` 一直这样收场，`n` 个子任务一起等它；另一条订阅五小时后才恢复。每分钟收到几次。
   * 子任务能用的名额一样多：订阅线总给他自己的对话留一个，官方不用留。 */
  async function knocks(line: 'pay' | 'go', failure: Failure, n: number, minutes: number) {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    w = await world({ lines: { [line]: line === 'pay' ? 3 : 4, go2: 1 } })
    w.readings.go2.spent = { back: Date.now() + 5 * HOUR }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    always(line, failure)
    for (let i = 0; i < n; i++) { w.child(`C${i}`, 'M'); await w.auto(`C${i}`, 'agent-message') }
    for (let i = 0; i < minutes; i++) await w.pass(MIN)
    expect(w.jobs.filter(j => j.running).length, '都还等着').toBe(n)
    const by = Array.from({ length: minutes }, (_, m) => w.posts.filter(p => p.line === line && Math.floor(p.ms / MIN) === m).length)
    await clean()
    await w.close()
    return by
  }
  it.each([
    ['连着三小时不行，一条消息，没说多久', DOWN, 1, 180], ['连着三小时不行，一条消息，每次都说一秒', { ...DOWN, providerRetryAfterMs: SEC }, 1, 180],
    ['连着一小时不行，四十个子任务，没说多久', DOWN, 40, 60],
    ['连着五分钟不行，四十个子任务，每次都说一秒', { ...DOWN, providerRetryAfterMs: SEC }, 40, 5],
  ] as const)('%s：每分钟被敲的次数，和一条同样坏的订阅线一次不差', async (name, failure, n, minutes) => {
    const pay = await knocks('pay', failure, n, minutes), go = await knocks('go', failure, n, minutes)
    w = undefined as never
    const sum = (a: number[]) => a.reduce((x, y) => x + y, 0)
    console.log(`[敲门] ${name}：官方 ${sum(pay)} 次（第一分钟 ${pay[0]}，之后每分钟最多 ${Math.max(...pay.slice(1))}）；订阅 ${sum(go)} 次（第一分钟 ${go[0]}，之后最多 ${Math.max(...go.slice(1))}）`)
    expect(pay).toEqual(go)
  }, 120_000)
})

describe('不让他多等订阅', () => {
  it.each([['503', DOWN], ['429，说要歇十分钟', { ...NOT_TAKEN[1]![1], providerRetryAfterMs: 10 * MIN }], ['连不上', OFFLINE]] as const)(
    '官方%s，正歇着，订阅空出来：当场去订阅，不等官方，也不再付', async (_name, failure) => {
      w = await world({ lines: { go: 1, pay: 3 } })
      const x = await w.hold('X', 'go')
      w.zero()
      const job = await w.say('P')
      expect(w.last('P').line).toBe('pay')
      await w.last('P').drop(failure)
      await w.pass(SEC)
      await x.ok()
      expect(w.log('P')).toEqual(['P→pay@0 付费', 'P→go@1'])
      await w.last('P').ok()
      expect(job.end).toBe('stop')
      await clean()
    })

  it('这条订阅早先拒过这一步两次，后来好了却满着，官方一直 503：它一空出来还是当场去', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    w = await world({ lines: { go: 1, pay: 1 } })
    await w.say('P')
    await w.last('P').tool()
    w.zero()
    always('pay', DOWN)
    const job = await w.next('P')
    await w.last('P').drop(DOWN)
    await w.pass(2 * SEC)
    await w.last('P').drop(DOWN)
    expect(w.posts.filter(p => p.line === 'go').length).toBe(2)
    // 用户自己的消息先轮到，占着 Go 三分钟。
    await w.say('X')
    await w.pass(181 * SEC)
    expect([w.last('X').line, w.last('X').open, w.now() / SEC, paidAt().at(-1)]).toEqual(['go', true, 183, 182])
    await w.last('X').ok()
    expect(w.log('P').at(-1)).toBe('P→go@183')
    await w.last('P').ok()
    expect(job.end).toBe('stop')
    await clean()
  })

  it.each([
    ['主会话续聊', '没说多久', DOWN], ['主会话续聊', '说十分钟以后再来', { ...DOWN, providerRetryAfterMs: 10 * MIN }],
    ['工具做完后的下一步', '没说多久', DOWN], ['刚发的消息', '没说多久', DOWN],
  ] as const)('%s，订阅额度全用完，官方连着三小时 503，%s：照旧等到额度恢复，不提前报错', async (step, _said, failure) => {
    const { who, job } = await onOfficial(step)
    always('pay', failure)
    await w.last(who).drop(failure)
    for (let i = 0; i < 18; i++) {
      await w.pass(10 * MIN)
      if (i < 17) expect([job.running, job.text, i]).toEqual([true, undefined, i])
    }
    await w.pass(SEC)
    expect(w.last(who).line).toBe('go')
    await w.last(who).ok()
    expect(job.end).toBe('stop')
    await clean()
  })
})

describe('断网，官方也没连上：没有状态码作证，按付过算', () => {
  /** 这几条线断着：发出去的都连不上，额度也读不到。返回怎么接回来。 */
  const cut = (...lines: LineId[]) => {
    for (const l of lines) w.readings[l].broken = true
    w.wire.serve = post => lines.includes(post.line) ? (async function* () {
      post.open = false
      yield fail(OFFLINE)
    })() : undefined
    return () => {
      for (const l of lines) delete w.readings[l].broken
      w.wire.serve = undefined
    }
  }
  it.each([3, 21, 60, 300].flatMap(down => ([['go'], ['go', 'ol']] as const).map(subs => [down, subs] as const)))('正等着的一步，断 %i 秒，开着 %j：官方只去过一次，网好以后订阅接着答', async (down, subs) => {
    w = await world({ lines: { ...Object.fromEntries(subs.map(l => [l, 3])), pay: 3 } })
    await w.say('P')
    await w.last('P').tool()
    await w.pass(MIN)
    w.zero()
    const heal = cut(...subs, 'pay'), job = await w.next('P')
    await w.pass(down * SEC)
    expect(w.paid()).toBe(1)
    heal()
    for (let s = 0; s < 90 && job.running; s++) { await w.pass(SEC); if (w.last('P').open) await w.last('P').ok() }
    expect([job.end, w.paid(), w.last('P').line === 'pay']).toEqual(['stop', 1, false])
    await clean()
  })
  it.each([['没说多久', DOWN, 2], ['说一秒以后再来', { ...DOWN, providerRetryAfterMs: SEC }, 1]] as const)('只是这家订阅连不上，官方答了一次 503，%s：官方歇完马上再去，不等那家回来', async (_said, failure, at) => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    w = await world({ lines: { go: 1, pay: 3 } })
    cut('go')
    const job = await w.auto('G')
    await w.last('G').drop(failure)
    await w.pass(3 * SEC)
    expect(paidAt()).toEqual([0, at])
    await w.last('G').ok()
    expect(job.end).toBe('stop')
    await clean()
  })
  it('只是这家订阅连不上，正歇着，额度页还挂着不回话，官方一直好好的：马上走官方，不等那一眼', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    w = await world({ lines: { go: 1, pay: 3 } })
    cut('go')
    // 连着五次没连上，这条订阅要歇 32 秒。
    for (const rest of [2, 4, 8, 16, 5]) { await w.auto('G'); await w.last('G').ok(); await w.pass(rest * SEC) }
    w.readings.go.hold = true
    const job = await w.auto('H')
    expect([w.reads.at(-1)!.line, w.reads.at(-1)!.endMs, w.last('H').line], '前提：正在看那一眼').toEqual(['go', undefined, 'pay'])
    await w.last('H').ok()
    expect(job.end).toBe('stop')
    await w.answerReads()
    await clean()
  })
})

describe('官方正歇着', () => {
  it.each([
    ['关掉官方', () => w.switchOfficial(false)], ['按停止', (job: Job) => job.stop()], ['卸载插件', () => w.unload()], ['改选订阅线路', () => w.pick('P', 'go')],
  ] as const)('%s：再也不去官方', async (name, act) => {
    const { who, job } = await onOfficial('刚发的消息')
    await w.last(who).drop(DOWN)
    await act(job)
    await w.pass(30 * MIN)
    expect(paidAt()).toEqual([0])
    if (name !== '卸载插件') await clean()
  })
  it('关掉又打开：歇完可以再去，还是最多真付一次', async () => {
    const { who, job } = await onOfficial('刚发的消息')
    await w.last(who).drop({ ...DOWN, providerRetryAfterMs: MIN })
    await w.switchOfficial(false)
    await w.switchOfficial(true)
    await w.pass(MIN + SEC)
    expect(w.paid()).toBe(2)
    await w.last(who).ok()
    expect(job.end).toBe('stop')
    await clean()
  })
})

describe('等的时候说实话', () => {
  const ONCE = '。这一步已经用过一次官方余额，不会再扣'
  const said = async (who: string) => {
    const v = asLiveView(await w.panel(who))!
    return formatWaitingText(v.projection!.waiting!, v.projection!.waitDetail, v, Date.now())
  }
  it.each(STEPS)('%s：官方可能扣过钱，正在等额度恢复，说清楚官方为什么不用', async step => {
    const { who } = await onOfficial(step)
    await w.last(who).refuse(500)
    await w.pass(SEC)
    const text = await said(who)
    expect(text).toMatch(/^正在排队，不用重发。.*额度用完/)
    expect(text).toContain(ONCE)
    await clean()
  })
  it('官方可能扣过钱，订阅满着：排队那句也带上', async () => {
    w = await world({ lines: { go: 1, pay: 3 } })
    await w.hold('X', 'go')
    await w.say('P')
    await w.last('P').refuse(500)
    await w.pass(SEC)
    expect(await said('P')).toMatch(new RegExp(`^正在排队，不用重发。.*${ONCE}`))
    await clean()
  })
  it.each(BROKE)('官方答 %i（%s）：没扣钱，不说已经用过', async status => {
    const { who } = await onOfficial('刚发的消息')
    if (status === 402) w.readings.pay.spent = {}
    await w.last(who).refuse(status)
    await w.pass(SEC)
    const text = await said(who)
    expect(text).toMatch(/^正在排队，不用重发。.*额度用完/)
    expect(text).not.toContain('官方余额')
    await clean()
  })
  it('官方没接单：没付过，不说；说的是官方先恢复就用官方', async () => {
    const { who } = await onOfficial('刚发的消息')
    await w.last(who).refuse(503)
    await w.pass(SEC)
    const text = await said(who)
    expect(text).not.toContain('已经用过')
    expect(text).toContain('可能扣费：官方余额先恢复就用它')
    await clean()
  })
  it('官方一直关着：不说', async () => {
    w = await world({ lines: { go: 1 } })
    await w.hold('X', 'go')
    await w.say('P')
    await w.pass(SEC)
    expect(await said('P')).not.toContain('官方')
    await clean()
  })
})

describe('T3 防线（0.5.0 INV-04.3）', () => {
  it('T3 的第一句即使挂着 observeWait，订阅额度用完且官方开着也绝不付费，只等订阅恢复', async () => {
    w = await world({ lines: { go: 1, pay: 3 } })
    const marks = w.t3('t3-a')
    w.readings.go.spent = { back: Date.now() + 3 * HOUR }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    const job = await w.say('t3-a')
    await w.pass(10 * MIN)
    expect([w.log('t3-a'), w.paid('t3-a')]).toEqual([[], 0])
    // 正对照：同一时刻普通前台主会话走官方。
    await w.say('P')
    expect(w.log('P')).toEqual(['P→pay@600 付费'])
    await goBack()
    expect([job.running, w.last('t3-a').line]).toEqual([true, 'go'])
    await w.last('t3-a').ok()
    expect([job.end, w.paid('t3-a')]).toEqual(['stop', 0])
    marks.unwatch(); marks.unmark()
    await clean()
  })
})
