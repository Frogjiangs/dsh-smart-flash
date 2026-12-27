/** 0.4.33 重写“等位决策”之前先锁住的考题：请求没拿到空位时等谁、等多久、能不能付费。
 *
 * 每题核对四项：发到哪个账号、有没有付费、几时发、停止后有没有再发（收场时统一查，见 rig 的 afterStop）。
 * 每个“不许付费”的结论旁边都有正对照：同一时刻、同一个开关下，另一个新对话 N 确实走了官方，否则题目可能是空的。
 * 题名带「目标」的是定了要改的行为，0.4.29 上应为红，题名写了从哪一版起；其余按现状写，重写后必须一样。 */
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { HOUR, MIN, SEC, world, type LineId, type World } from './seat-decision-rig.ts'

const open: World[] = []
afterEach(async () => { for (const w of open.splice(0)) await w.close() })
type Options = Parameters<typeof world>[0]
async function start(o: Options): Promise<World> {
  const w = await world(o)
  open.push(w)
  return w
}
const OFF = { pay: undefined }
/** P 的原账号是 go（一席，被 y 占着），另一家 ol 也满（被 x 占着），官方开着、有空位；`OFF` 是官方关着。时间从这里算起。 */
async function busy(o: Partial<Options['lines']> = {}) {
  const w = await start({ lines: { go: 1, ol: 1, pay: 3, ...o } })
  await w.settle('P', 'go')
  const x = await w.hold('x', 'ol'), y = await w.hold('y', 'go')
  w.zero()
  return { w, x, y }
}
/** 正对照：此刻新开的对话立刻走官方。 */
async function officialWorks(w: World, who = 'N') {
  const at = w.now()
  await w.say(who)
  expect(w.log(who), '正对照：同一时刻官方确实能用').toEqual([`${who}→pay@${Math.round(at / SEC)} 付费`])
}
const clean = async (w: World) => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])
const ended = (job: { running: boolean; end?: string; endMs?: number }) => [job.running, job.end, Math.round((job.endMs ?? -1) / SEC)]

describe('A 原账号用不了就付费，和谁先到无关', () => {
  it('A 原账号先被限流，P 晚 1 毫秒到：立刻走官方 1 笔', async () => {
    const { w, y } = await busy()
    await w.failAndLeave(y, 429, { after: 60 })
    await w.pass(1)
    await w.say('P')
    expect(w.posts.map(p => [p.who, p.line, p.paid, p.ms])).toEqual([['P', 'pay', true, 1]])
    await clean(w)
  })
  it('A P 先到、原账号 1 秒后被限流：只是满着时先等，一被限流就走官方 1 笔', async () => {
    const { w, y } = await busy()
    await w.say('P')
    await w.pass(SEC)
    expect(w.log('P')).toEqual([])
    await w.failAndLeave(y, 429, { after: 60 })
    expect(w.log('P')).toEqual(['P→pay@1 付费'])
    await clean(w)
  })
  it('官方关着，P 先到、原账号后被限流：等到第 60 秒回原账号', async () => {
    const { w, y } = await busy(OFF)
    await w.say('P')
    await w.failAndLeave(y, 429, { after: 60 })
    await w.pass(59 * SEC)
    expect(w.log('P')).toEqual([])
    await w.pass(SEC + 50)
    expect(w.log('P')).toEqual(['P→go@60'])
    await clean(w)
  })
})

describe('B 原账号一直满，停止后再发一次', () => {
  async function twice() {
    const { w } = await busy(OFF)
    const one = await w.say('P')
    await w.pass(2 * MIN + 50)
    expect([one.running, one.text], '过了两分钟还在等').toEqual([true, undefined])
    await one.stop()
    const two = await w.say('P')
    await w.pass(2 * MIN + 50)
    return { w, one, two }
  }
  it('B 官方关着：两次都一直等订阅', async () => {
    const { w, one, two } = await twice()
    expect([ended(one), two.running]).toEqual([[false, 'aborted', 120], true])
    expect(w.log('P')).toEqual([])
    await clean(w)
  })
  it('B 官方开着：第 119 秒停掉再发，重新等两分钟，到点走官方 1 笔', async () => {
    const { w } = await busy()
    const one = await w.say('P')
    await officialWorks(w)
    await w.pass(119 * SEC)
    await one.stop()
    await w.say('P')
    await w.pass(119 * SEC)
    expect(w.log('P')).toEqual([])
    await w.pass(SEC + 50)
    expect(w.log('P')).toEqual(['P→pay@239 付费'])
    await clean(w)
  })
  it('B 目标（0.4.30 起）：官方关着，原账号还能用，等满 6 小时才报错，不提官方；再发又先等它', async () => {
    const { w } = await busy(OFF)
    const one = await w.say('P')
    await w.pass(6 * HOUR + 50)
    expect(ended(one)).toEqual([false, 'error', 6 * 3_600])
    expect(one.text).toContain('这条消息没发出去')
    expect(one.text).not.toContain('官方')
    const two = await w.say('P')
    await w.pass(2 * MIN + 50)
    expect([two.running, w.log('P')], '真去的：第二次又等它').toEqual([true, []])
    await clean(w)
  })
  it('B 原账号等位中坏了、一时回不来：当场走官方 1 笔；停止后再发也是当场走官方', async () => {
    const { w, y } = await busy()
    const one = await w.say('P')
    await w.pass(30 * SEC)
    expect(w.log('P')).toEqual([])
    await w.failAndLeave(y, 503, { after: 600 })
    expect(w.log('P')).toEqual(['P→pay@30 付费'])
    await one.stop()
    await w.say('P')
    expect(w.log('P'), '停止后再发').toEqual(['P→pay@30 付费', 'P→pay@30 付费'])
    await clean(w)
  })
  it('B 官方关着，原账号等位中坏了、一时回不来：接着等，恢复就发', async () => {
    const { w, y } = await busy(OFF)
    const one = await w.say('P')
    await w.pass(30 * SEC)
    await w.failAndLeave(y, 503, { after: 600 })
    await w.pass(90 * SEC + 50)
    expect([one.running, w.log('P')]).toEqual([true, []])
    await w.pass(510 * SEC)
    expect(w.log('P')).toEqual(['P→go@630'])
    await clean(w)
  })
})

describe('C 未完成的一轮由官方写出，订阅有空位', () => {
  /** P 从没在订阅上答过；它的上一步在订阅全满时走了官方，要接着做工具后的下一步。 */
  async function halfway() {
    const w = await start({ lines: { go: 2, pay: 1 } })
    const a = await w.hold('x', 'go'), b = await w.hold('y', 'go')
    await w.say('P')
    expect(w.last('P').paid).toBe(true)
    await w.last('P').tool()
    return { w, a, b }
  }
  it('C 目标：官方满，0 秒就去订阅，不白等官方', async () => {
    const { w, a, b } = await halfway()
    await officialWorks(w)
    await a.ok()
    await b.ok()
    w.zero()
    await w.next('P')
    expect(w.log('P'), '此刻订阅有两个空位').toEqual(['P→go@0'])
    await clean(w)
  })
  it('对照：官方有空位时，0 秒去订阅，不付费', async () => {
    const { w, a, b } = await halfway()
    await a.ok()
    await b.ok()
    w.zero()
    await w.next('P')
    expect(w.log()).toEqual(['P→go@0'])
    await clean(w)
  })
})

describe('F 新消息为原账号排过队，拿到席位后又被限流', () => {
  /** 官方关着，原账号在第 `at` 秒被限流 60 秒；P 拿到席位后又被限流。 */
  async function retry(at: number) {
    const { w, y } = await busy(OFF)
    const p = await w.say('P')
    await w.pass(at * SEC)
    await w.failAndLeave(y, 429, { after: 60 })
    await w.pass(MIN + 50)
    expect(w.log('P'), '先回到原账号').toEqual([`P→go@${at + 60}`])
    await w.last('P').refuse(429, { after: 60 })
    return { w, p }
  }
  it.each([[100, 40], [130, 70]] as const)('F 官方关着，第 %i 秒拿到，又被限流：重试等订阅，歇完就发', async (got, at) => {
    const { w } = await retry(at)
    expect(w.log('P')).toEqual([`P→go@${got}`])
    await w.pass(MIN + 50)
    expect(w.log('P')).toEqual([`P→go@${got}`, `P→go@${got + 60}`])
    await clean(w)
  })
  it.each([40, 110])('F 官方开着，第 %i 秒拿到，又被限流：和没排过队的一样，重试立刻走官方，只付 1 笔', async at => {
    const { w, y } = await busy()
    await w.say('P')
    await w.pass(at * SEC)
    await y.ok()
    await w.last('P').refuse(429, { after: 60 })
    expect(w.log('P')).toEqual([`P→go@${at}`, `P→pay@${at} 付费`])
    await w.last('P').refuse(500)
    await w.pass(30 * SEC)
    expect(w.paid('P')).toBe(1)
    await clean(w)
  })
  it('F 对照：没排过队就拿到、又被限流，重试立刻走官方 1 笔', async () => {
    const { w, y } = await busy()
    await y.ok()
    await w.say('P')
    await w.last('P').refuse(429, { after: 60 })
    expect(w.log('P')).toEqual(['P→go@0', 'P→pay@0 付费'])
    await clean(w)
  })
  it('F 对照：自动往下走的一步，重试照旧可以付费', async () => {
    const { w, y } = await busy()
    await w.auto('P')
    await w.pass(MIN)
    await y.ok()
    await w.last('P').refuse(429, { after: 60 })
    expect(w.log('P')).toEqual(['P→go@60', 'P→pay@60 付费'])
    await clean(w)
  })
})

describe('9 等位中原账号歇了，空出的别家接手', () => {
  it('官方开着，别家第 60 秒已空出、原账号第 70 秒歇了：先走别家，不付费；它又限流才走官方 1 笔', async () => {
    const { w, x, y } = await busy()
    await w.say('P')
    await w.pass(MIN)
    await x.ok()
    await w.pass(10 * SEC)
    expect(w.log('P'), '原账号只是满着：先等它').toEqual([])
    await w.failAndLeave(y, 429, { after: 60 })
    expect(w.log('P')).toEqual(['P→ol@70'])
    await w.last('P').refuse(429, { after: 60 })
    expect(w.log('P')).toEqual(['P→ol@70', 'P→pay@70 付费'])
    await clean(w)
  })
  it('官方关着，第 70 秒起冷却 60 秒，第 75 秒 ol 先空出：立即接手；又被限流，接着等', async () => {
    const { w, x, y } = await busy(OFF)
    const p = await w.say('P')
    await w.pass(70 * SEC)
    await w.failAndLeave(y, 429, { after: 60 })
    await w.pass(5 * SEC)
    expect(w.log('P')).toEqual([])
    await x.ok()
    expect(w.log('P')).toEqual(['P→ol@75'])
    await w.last('P').refuse(429, { after: 60 })
    expect([w.log('P'), p.running]).toEqual([['P→ol@75'], true])
    await w.pass(55 * SEC + 50)
    expect(w.log('P'), '原账号先歇完，回原账号').toEqual(['P→ol@75', 'P→go@130'])
    await clean(w)
  })
  it.each([
    [50, ['P→ol@75', 'P→go@110']],
    [51, ['P→ol@75', 'P→go@111']],
  ] as const)('官方关着，第 %i 秒被限流 60 秒：重试都等订阅，不再有几秒之差的分界', async (at, log) => {
    const { w, x, y } = await busy(OFF)
    await w.say('P')
    await w.pass(at * SEC)
    await w.failAndLeave(y, 429, { after: 60 })
    await w.pass((75 - at) * SEC)
    await x.ok()
    await w.last('P').refuse(503, { after: 60 })
    await w.pass(MIN)
    expect(w.log('P')).toEqual(log)
    await clean(w)
  })
})

describe('第 119 秒拿到席位，第 121 秒才失败', () => {
  it.each([
    ['发出后两秒才答 503', true], ['准备请求用了两秒，发出就答 503', true], ['发出后两秒才答 503', false], ['准备请求用了两秒，发出就答 503', false],
  ] as const)('%s（官方开着 %s）：开着就走官方，关着就歇完再发', async (how, on) => {
    const { w, y } = await busy(on ? {} : OFF)
    await w.say('P')
    await w.pass(119 * SEC)
    if (how !== '发出后两秒才答 503') w.wire.beforeGate = who => {
      if (who !== 'P') return
      w.wire.beforeGate = undefined
      return new Promise<void>(resolve => { setTimeout(resolve, 2 * SEC) })
    }
    await y.ok()
    await w.pass(2 * SEC)
    await w.last('P').refuse(503, { after: 60 })
    const first = how === '发出后两秒才答 503' ? 'P→go@119' : 'P→go@121'
    const paid = on ? ['P→pay@121 付费'] : []
    expect(w.log('P')).toEqual([first, ...paid])
    await w.pass(MIN + 50)
    expect(w.log('P')).toEqual([first, ...on ? paid : ['P→go@181']])
    await clean(w)
  })
  it('对照：第 121 秒别家有空位，走订阅，不付费', async () => {
    const { w, x, y } = await busy()
    await w.say('P')
    await w.pass(119 * SEC)
    await y.ok()
    await w.pass(2 * SEC)
    await x.ok()
    await w.last('P').refuse(503, { after: 60 })
    expect(w.log('P')).toEqual(['P→go@119', 'P→ol@121'])
    await officialWorks(w)
    await clean(w)
  })
})

describe('G 唯一的账号额度用完，几小时后恢复', () => {
  /** 用量读数告知：429 没说几点恢复，读数说了。只有 429 告知：429 说了，读数还没跟上，仍说有余量。 */
  const tell = async (w: World, y: Awaited<ReturnType<World['hold']>>, how: '用量读数' | '只有 429', hours: number) => {
    if (how === '用量读数') w.readings.go.spent = { back: Date.now() + hours * HOUR }
    await w.failAndLeave(y, 429, { quota: true, ...how === '用量读数' ? {} : { after: hours * 3_600 } })
  }
  const waitsForReset = (how: '用量读数' | '只有 429') => async () => {
    const w = await start({ lines: { go: 1 } })
    await w.settle('P', 'go')
    const y = await w.hold('y', 'go')
    w.zero()
    await tell(w, y, how, 3)
    await w.pass(SEC)
    const p = await w.say('P'), q = await w.say('Q')
    await w.pass(MIN)
    expect([p.running, p.text], '应该排队等额度恢复，不是当场报错').toEqual([true, undefined])
    expect(w.waiting('P')?.reason).toBe('quota_reset')
    await q.stop()
    expect([q.end, w.waiting('Q')], '等额度时可以停止').toEqual(['aborted', undefined])
    await w.pass(3 * HOUR - 2 * MIN)
    expect(w.log()).toEqual([])
    await w.pass(2 * MIN)
    expect(w.posts.map(x => [x.who, x.line]), '恢复后只发没停止的那一笔').toEqual([['P', 'go']])
    await clean(w)
  }
  it('对照：用量读数告知，排队等到第 3 小时', waitsForReset('用量读数'))
  it('G 目标：只有 429 告知，也排队等到第 3 小时', waitsForReset('只有 429'))

  const outMeanwhile = (how: '用量读数' | '只有 429', on: boolean) => async () => {
    const w = await start({ lines: { go: 1, ...on ? { pay: 2 } : {} } })
    await w.settle('P', 'go')
    const y = await w.hold('y', 'go')
    w.zero()
    const p = await w.say('P')
    await w.pass(30 * SEC)
    await tell(w, y, how, 3)
    await w.pass(MIN)
    expect([p.running, p.text]).toEqual([true, undefined])
    if (on) expect(w.log(), '额度读完就走官方').toEqual(['P→pay@30 付费'])
    else {
      await w.pass(3 * HOUR + MIN)
      expect(w.posts.map(x => [x.line, x.paid]), '恢复后回原账号').toEqual([['go', false]])
    }
    await clean(w)
  }
  for (const how of ['用量读数', '只有 429'] as const) {
    it(`官方关着，已在排队时${how}告知：等到恢复`, outMeanwhile(how, false))
    it(`官方开着，已在排队时${how}告知：走官方 1 笔`, outMeanwhile(how, true))
  }

  it.each(['用量读数', '只有 429'] as const)('%s 告知、7 小时后才恢复：当场报错，说明几点恢复', async how => {
    const w = await start({ lines: { go: 1 } })
    await w.settle('P', 'go')
    const y = await w.hold('y', 'go')
    w.zero()
    await tell(w, y, how, 7)
    await w.pass(SEC)
    const p = await w.say('P')
    expect(ended(p)).toEqual([false, 'error', 1])
    expect(p.text).toMatch(/额度.*\d{2}:\d{2} 恢复/)
    expect(w.log()).toEqual([])
    await clean(w)
  })
})

describe('已经付过费的一步，重做时等不等额度', () => {
  it.each([
    ['60 秒后', 'go', 60, ['P→pay@0 付费', 'P→go@60']],
    ['180 秒后', 'go', 180, ['P→pay@0 付费']],
    ['没说几点', 'ol', undefined, ['P→pay@0 付费']],
  ] as const)('额度%s恢复', async (_name, line, back, log) => {
    const w = await start({ lines: { [line]: 1, pay: 3 } })
    w.zero()
    w.readings[line].spent = back === undefined ? {} : { back: Date.now() + back * SEC }
    await w.rpc({ kind: 'refresh' })
    await w.say('P')
    await w.last('P').cut()
    // 官方断流后自己也歇一两秒：等它歇完再重做，才证明不付费是因为“这一步付过了”，不是因为官方恰好在歇。
    await w.pass(5 * SEC)
    const again = await w.redo('P')
    if (back === 60) {
      expect(again.running, '两分钟内会恢复：等').toBe(true)
      await officialWorks(w)
      await w.pass(55 * SEC + 50)
    } else {
      expect([again.end, again.code], '等不到：当场结束，让用户决定').toEqual(['error', 'STREAM_CLOSED'])
      await officialWorks(w)
      await w.pass(5 * MIN)
    }
    expect(w.log('P'), '同一步官方只有一笔').toEqual(log)
    await clean(w)
  })
  it('官方刚在这一次调用里答 500：剩下的重试只等订阅，等到第 600 秒恢复', async () => {
    const w = await start({ lines: { go: 1, pay: 3 } })
    w.zero()
    w.readings.go.spent = { back: Date.now() + 600 * SEC }
    await w.rpc({ kind: 'refresh' })
    const p = await w.say('P')
    await w.last('P').refuse(500)
    await w.pass(240 * SEC)
    expect([p.running, w.log('P')]).toEqual([true, ['P→pay@0 付费']])
    await officialWorks(w)
    await w.pass(360 * SEC + 50)
    expect(w.log('P')).toEqual(['P→pay@0 付费', 'P→go@600'])
    await clean(w)
  })
})

describe('排队时手选官方又切回自动', () => {
  async function queued() {
    const f = await busy({ pay: 1 })
    const n = await f.w.hold('N', 'pay')
    await f.w.say('P')
    await f.w.pick('P', 'official')
    expect(f.w.waiting('P'), '官方也满，还在排队').toBeDefined()
    return { ...f, n }
  }
  it('切回自动：原账号还好着，官方空出也先等它；它一被限流，走官方 1 笔', async () => {
    const { w, y, n } = await queued()
    await w.pick('P', 'auto')
    await n.ok()
    await w.pass(30 * SEC)
    expect(w.log('P')).toEqual([])
    await w.failAndLeave(y, 429, { after: 60 })
    expect(w.log('P')).toEqual(['P→pay@30 付费'])
    await clean(w)
  })
  it('对照：不切回，官方一空出就付费 1 笔', async () => {
    const { w, y, n } = await queued()
    await w.failAndLeave(y, 429, { after: 60 })
    await n.ok()
    expect(w.log('P')).toEqual(['P→pay@0 付费'])
    await clean(w)
  })
})

describe('在三个最容易漏的时刻停止', () => {
  /** P 和 Q 的原账号都是 go，P 排在前面。P 停止后，Q 必须照常被唤醒。 */
  async function pair(o: Partial<Options['lines']> = {}) {
    const w = await start({ lines: { go: 1, ol: 1, pay: 3, ...o } })
    await w.settle('P', 'go')
    await w.settle('Q', 'go')
    const x = await w.hold('x', 'ol'), y = await w.hold('y', 'go')
    w.zero()
    const p = await w.say('P')
    await w.say('Q')
    return { w, x, y, p }
  }
  it('冷却结束、正在重读额度时停止：读数回来也不发，Q 立刻顶上', async () => {
    const { w, y, p } = await pair(OFF)
    await w.failAndLeave(y, 429, { after: 60 })
    w.readings.go.hold = true
    await w.pass(61 * SEC)
    expect([w.reads.some(r => r.line === 'go' && r.ms >= MIN), w.log()], '额度正在读，谁都还没发').toEqual([true, []])
    await p.stop()
    expect([p.end, w.waiting('P')]).toEqual(['aborted', undefined])
    await w.answerReads()
    expect([w.log('P'), w.log('Q')]).toEqual([[], ['Q→go@61']])
    await clean(w)
  })
  it('刚拿到席位、还没发出时停止：席位退回，Q 立刻顶上', async () => {
    const { w, y, p } = await pair()
    let go!: () => void
    w.wire.beforeGate = who => who === 'P' ? new Promise<void>(resolve => { go = resolve }) : undefined
    await y.ok()
    expect([w.log(), w.waiting('P'), w.inFlight()], 'P 占着席位，还没发').toEqual([[], undefined, 2])
    await p.stop()
    expect(p.end).toBe('aborted')
    go()
    await w.pass()
    await officialWorks(w)
    expect([w.log('P'), w.log('Q')]).toEqual([[], ['Q→go@0']])
    expect(w.admitted.filter(a => a.who === 'P')).toEqual([])
    await clean(w)
  })
  it('同一条线连错两次、换线前短暂退避时停止：不再重试，Q 等线路恢复后照常发', async () => {
    const { w, y } = await busy()
    await w.pick('P', 'go')
    const p = await w.say('P')
    await y.ok()
    await w.last('P').refuse(503, { after: 1 })
    await w.pass(SEC + 50)
    expect(w.log('P'), '手选 go：同一条线再试一次').toEqual(['P→go@0', 'P→go@1'])
    await w.pick('Q', 'go')
    await w.say('Q')
    await w.last('P').refuse(503, { after: 1 })
    expect([p.running, w.waiting('P')], '退避中：没结束，也不在排队').toEqual([true, undefined])
    await p.stop()
    expect(p.end).toBe('aborted')
    await officialWorks(w)
    await w.pass(5 * SEC)
    expect([w.log('P').length, w.log('Q')]).toEqual([2, ['Q→go@2']])
    await clean(w)
  })
})

it.each([true, false])('等位拿到席位后、发出前这条线被停用（官方开着 %s）：开着就走官方，关着就等别的订阅', async on => {
  const { w, x, y } = await busy(on ? {} : OFF)
  await w.say('P')
  await w.pass(40 * SEC)
  w.wire.beforeGate = async (who, line) => {
    if (who !== 'P' || line !== 'go') return
    w.wire.beforeGate = undefined
    void w.edit(rows => { rows.get('go')!.enabled = false })
    await new Promise<void>(resolve => { setTimeout(resolve, 10) })
  }
  await y.ok()
  await w.pass(20)
  expect(w.admitted.filter(a => a.line === ('go' satisfies LineId))).toEqual([])
  expect(w.log('P')).toEqual(on ? ['P→pay@40 付费'] : [])
  await x.ok()
  expect(w.log('P')).toEqual([on ? 'P→pay@40 付费' : 'P→ol@40'])
  await clean(w)
})

/** 状态目录里能有的全部文件和各自的键。0.4.29、0.4.24、0.3.16 的真实入口跑同一段操作，写出的就是这一份（2026-12-21 实测）。 */
const STATE_FILES = {
  'activation.json': ['admitted', 'at', 'mode', 'panel', 'phase', 'pid', 'registered', 'version'],
  'compaction-preset.json': ['preset'],
  'endpoints.monthly-resets.json': ['groups', 'version'],
  'endpoints.sqlite': ['endpoint_config(singleton,rev,body)', 'endpoint_config_kept(at,rev,body)', 'endpoint_config_v2(singleton,rev,body)'],
  'keep-awake.json': ['enabled', 'version'],
  'limit-modes.json': ['endpoints', 'groups', 'totalLimit', 'version'],
  'lines.json': ['lines', 'version'],
  'logs/run-*.jsonl': [],
  'picks.json': ['picks', 'version'],
  'share-policy.json': ['counts', 'countsSince', 'mode', 'order', 'version', 'weights'],
}
it('24 换回旧版：等位、付费、手选、换绑、所有设置都用过一遍，状态目录只多一个 picks.json（旧版不读），没有新表、新字段', async () => {
  const { w, x, y } = await busy()
  await w.say('P')
  await w.pass(70 * SEC)
  await w.failAndLeave(y, 429, { after: 60 })
  await officialWorks(w)
  await w.pass(70 * SEC)
  await w.last('P').ok()
  await x.ok()
  await w.compact('P')
  await w.pick('P', 'official')
  for (const command of [
    { kind: 'setTotalLimit', limit: 5 }, { kind: 'setSharePolicy', policy: { mode: 'ratio', weights: { 'go-main': 70 } } },
    { kind: 'setLimitMode', groupId: 'go-main', mode: 'auto' }, { kind: 'setMonthlyResetDay', groupId: 'go-main', monthlyResetDay: 5 },
    { kind: 'setKeepAwake', enabled: false },
    { kind: 'setCompactionPreset', preset: 'full' },
  ] as const) await w.rpc(command as never)
  await w.edit(rows => { rows.get('go')!.providerRef = 'opencode-go-2' })
  await clean(w)
  await w.close(true)
  const root = join(w.home, 'state', 'smart-flash-subscriptions'), found: Record<string, string[]> = {}
  for (const name of readdirSync(root, { recursive: true }).map(String)) {
    const file = join(root, name), key = name.replaceAll('\\', '/').replace(/\d{4}-\d\d-\d\d/, '*')
    if (statSync(file).isDirectory()) continue
    if (key.endsWith('.bak') || key === 'paid-steps.jsonl') continue
    if (name.endsWith('.sqlite')) {
      const db = new DatabaseSync(file, { readOnly: true })
      const tables = db.prepare("select name from sqlite_master where type='table' order by name").all() as { name: string }[]
      found[key] = tables.map(t => `${t.name}(${(db.prepare(`pragma table_info(${t.name})`).all() as { name: string }[]).map(c => c.name).join()})`)
      db.close()
    } else found[key] = name.endsWith('.json') ? Object.keys(JSON.parse(readFileSync(file, 'utf8')) as object).sort() : []
  }
  expect(found).toEqual(STATE_FILES)
  expect(readdirSync(w.home), '目录外面也没有新东西').toEqual(['state'])
  rmSync(w.home, { recursive: true, force: true })
})
