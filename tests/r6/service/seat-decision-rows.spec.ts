/** 0.4.33 重写“等位决策”之前的补题：报告第 4 节标“已有”的各行，旧题没覆盖到的项补在这里，行号对应那张表。
 * 旧题常见的缺口有三种：方案里没有官方线路，“不付费”是空的；用假路由，没有真的选路；没有测停止以后还发不发。
 * 这里一律走真实插件入口，官方多数开着，四项都查：哪个账号、有没有付费、几时发、停止后有没有再发。 */
import { afterEach, describe, expect, it } from 'vitest'
import { HOUR, MIN, SEC, world, type World } from './seat-decision-rig.ts'

const open: World[] = []
afterEach(async () => { for (const w of open.splice(0)) await w.close() })
type Options = Parameters<typeof world>[0]
async function start(o: Options): Promise<World> {
  const w = await world(o)
  open.push(w)
  return w
}
const OFF = { pay: undefined }
/** P 的原账号是 go（一席，被 y 占着），另一家 ol 也满（被 x 占着），官方开着、有空位；`OFF` 是官方关着。 */
async function busy(o: Partial<Options['lines']> = {}) {
  const w = await start({ lines: { go: 1, ol: 1, pay: 3, ...o } })
  await w.settle('P', 'go')
  const x = await w.hold('x', 'ol'), y = await w.hold('y', 'go')
  w.zero()
  return { w, x, y }
}
async function officialWorks(w: World, who = 'N') {
  const at = w.now()
  await w.say(who)
  expect(w.log(who), '正对照：同一时刻官方确实能用').toEqual([`${who}→pay@${Math.round(at / SEC)} 付费`])
}
const clean = async (w: World) => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])
const ended = (job: { running: boolean; end?: string; endMs?: number }) => [job.running, job.end, Math.round((job.endMs ?? -1) / SEC)]

it('1 没有原账号、订阅全满：同一刻走官方 1 笔；答到一半停止，不补发', async () => {
  const { w, x, y } = await busy()
  const n = await w.say('N')
  expect(w.posts.map(p => [p.who, p.line, p.ms])).toEqual([['N', 'pay', 0]])
  await n.stop()
  await x.ok()
  await y.ok()
  await w.pass(10 * MIN)
  expect([n.end, w.log()]).toEqual(['aborted', ['N→pay@0 付费']])
  await clean(w)
})

it('2 同一会话连发：工具步之间、隔 31 分钟，都立刻回同一个账号；中途停止不补发', async () => {
  const w = await start({ lines: { go: 2, ol: 2, pay: 2 }, left: { go: 20, ol: 90 } })
  await w.settle('P', 'go')
  w.zero()
  await w.say('P')
  await w.last('P').tool()
  await w.say('other')
  await w.next('P')
  await w.last('P').ok()
  await w.pass(31 * MIN)
  const p = await w.say('P')
  expect(w.log('P'), 'ol 余额更多、一直有空位，也不换').toEqual(['P→go@0', 'P→go@0', 'P→go@1860'])
  expect(w.log('other'), '对照：新对话去余额多的 ol').toEqual(['other→ol@0'])
  await p.stop()
  await w.pass(10 * MIN)
  expect([w.log('P').length, w.paid()]).toEqual([3, 0])
  await clean(w)
})

describe('3 原账号满，别的订阅空着', () => {
  it('第 120 秒换到空着的订阅，不付费；原账号空出后也不跳回去', async () => {
    const { w, x, y } = await busy()
    await x.ok()
    await w.say('P')
    await w.pass(2 * MIN - 20)
    expect(w.log('P')).toEqual([])
    await w.pass(40)
    expect(w.log('P')).toEqual(['P→ol@120'])
    await officialWorks(w)
    await y.ok()
    await w.last('P').ok()
    await w.say('P')
    expect(w.log('P')).toEqual(['P→ol@120', 'P→ol@120'])
    await clean(w)
  })
  it('没人盯着的一步：同样第 120 秒换过去，不等别人叫醒', async () => {
    const w = await start({ lines: { go: 1, ol: 2, pay: 2 } })
    await w.settle('P', 'go')
    await w.hold('y', 'go')
    w.zero()
    await w.auto('P')
    await w.pass(2 * MIN - 20)
    expect(w.log('P'), '别家空着两席，还是先等原账号').toEqual([])
    await w.pass(40)
    expect(w.log('P')).toEqual(['P→ol@120'])
    await w.hold('x', 'ol')
    await officialWorks(w)
    await clean(w)
  })
  it('第 119 秒停止：到点不换、空出也不发', async () => {
    const { w, x, y } = await busy()
    await x.ok()
    const p = await w.say('P')
    await w.pass(119 * SEC)
    await p.stop()
    await w.pass(2 * SEC)
    await y.ok()
    await w.pass(5 * MIN)
    expect([p.end, w.log('P')]).toEqual(['aborted', []])
    await clean(w)
  })
})

describe('4 官方关着，原账号和别家都满，没人盯着的一步', () => {
  it('过了两分钟继续等；第 600 秒空出一席，哪怕是最后一席也立刻就用', async () => {
    const { w, y } = await busy(OFF)
    const p = await w.auto('P')
    await w.pass(600 * SEC)
    expect([p.running, w.log('P')]).toEqual([true, []])
    await y.quit()
    expect(w.log('P')).toEqual(['P→go@600'])
    await clean(w)
  })
  it('第 300 秒停止：之后两家都空出也不发', async () => {
    const { w, x, y } = await busy(OFF)
    const p = await w.auto('P')
    await w.pass(300 * SEC)
    await p.stop()
    await x.ok()
    await y.ok()
    await w.pass(6 * HOUR)
    expect([p.end, w.log('P')]).toEqual(['aborted', []])
    await clean(w)
  })
})

describe('6 等位中原账号出错', () => {
  it.each([['限流', 429], ['故障', 503]] as const)('官方开着，%s：别家也满，当场走官方 1 笔；停掉的那个不发', async (_name, status) => {
    const { w, y } = await busy()
    await w.say('P')
    await w.pass(10 * SEC)
    expect(w.log('P'), '只是满着：先等').toEqual([])
    await w.failAndLeave(y, status, { after: 60 })
    expect(w.log()).toEqual(['P→pay@10 付费'])
    await clean(w)
  })
  it.each([['限流', 429], ['故障', 503]] as const)('官方关着，%s 60 秒：恢复那一刻回原账号；停掉的那个不发，后面的顶上', async (_name, status) => {
    const { w, x, y } = await busy(OFF)
    // Q 的原账号也是 go，排在 P 后面。
    await x.ok()
    await y.ok()
    await w.settle('Q', 'go')
    await w.hold('x2', 'ol')
    const again = await w.hold('y2', 'go')
    w.zero()
    const p = await w.say('P')
    await w.say('Q')
    await w.failAndLeave(again, status, { after: 60 })
    await w.pass(30 * SEC)
    await p.stop()
    await w.pass(30 * SEC - 20)
    expect([w.log('P'), w.log('Q')]).toEqual([[], []])
    await w.pass(40)
    expect([w.log('P'), w.log('Q')]).toEqual([[], ['Q→go@60']])
    await clean(w)
  })
})

describe('8 官方关着，冷却跨过两分钟：一直等到恢复', () => {
  it.each([
    ['119 秒起冷却 120 秒：第 239 秒回原账号', 120, ['P→go@239']],
    ['119 秒起冷却 122 秒：超过第 4 分钟，照样等，第 241 秒回原账号', 122, ['P→go@241']],
  ] as const)('%s', async (_name, after, log) => {
    const { w, y } = await busy(OFF)
    await w.say('P')
    await w.pass(119 * SEC)
    await w.failAndLeave(y, 429, { after })
    await w.pass(3 * MIN)
    expect(w.log('P')).toEqual(log)
    await clean(w)
  })
  it('原账号歇完又歇，过了第 4 分钟：接着等到恢复', async () => {
    const w = await start({ lines: { go: 1, ol: 1 } })
    await w.settle('P', 'go')
    await w.settle('Q', 'go')
    await w.hold('x', 'ol')
    const y = await w.hold('y', 'go')
    w.zero()
    // Q 先排队：原账号第一次恢复时被 Q 拿走，P 接着等。
    await w.say('Q')
    const p = await w.say('P')
    await w.pass(100 * SEC)
    await w.failAndLeave(y, 429, { after: 60 })
    await w.pass(62 * SEC)
    expect([w.log('Q'), p.running], 'P 还在等').toEqual([['Q→go@160'], true])
    await w.failAndLeave(w.last('Q'), 429, { after: 90 })
    await w.pass(2 * MIN)
    expect([w.log('P'), p.running], '第 252 秒恢复').toEqual([['P→go@252'], true])
    await clean(w)
  })
})

it('11 官方开着，为原账号排过队的一步断流：重做照常走官方 1 笔；官方又断，再重做只用订阅', async () => {
  const { w, y } = await busy()
  await w.say('P')
  await w.pass(70 * SEC)
  await y.ok()
  await w.last('P').cut()
  expect(w.jobs.findLast(j => j.who === 'P')!.code).toBe('SMART_FLASH_LIVE_BROKEN')
  await w.redo('P')
  expect(w.log('P'), 'go 刚断、ol 满').toEqual(['P→go@70', 'P→pay@70 付费'])
  await w.last('P').cut()
  await w.pass(5 * SEC)
  await w.hold('y2', 'go')
  await officialWorks(w)
  await w.redo('P')
  await w.pass(10 * SEC)
  expect(w.log('P'), '付过一次：订阅都满也只等订阅').toEqual(['P→go@70', 'P→pay@70 付费'])
  await clean(w)
})

it('11 官方关着，为原账号排过队的一步断流：重做等订阅', async () => {
  const { w, y } = await busy(OFF)
  await w.say('P')
  await w.pass(70 * SEC)
  await w.failAndLeave(y, 429, { after: 60 })
  await w.pass(MIN + 50)
  expect(w.log('P')).toEqual(['P→go@130'])
  await w.last('P').cut()
  expect(w.jobs.findLast(j => j.who === 'P')!.code).toBe('SMART_FLASH_LIVE_BROKEN')
  await w.redo('P')
  expect(w.log('P'), 'go 刚断、ol 满：重做等订阅').toEqual(['P→go@130'])
  await w.pass(10 * SEC)
  expect(w.posts.filter(p => p.who === 'P').map(p => p.line)).toEqual(['go', 'go'])
  await clean(w)
})

describe('15 限流歇完、正在重读额度', () => {
  async function reading() {
    const w = await start({ lines: { go: 1, pay: 2 } })
    const y = await w.hold('y', 'go')
    w.zero()
    await w.failAndLeave(y, 429, { after: 60 })
    await w.pass(61 * SEC)
    w.readings.go.hold = true
    const n = await w.say('N')
    await w.pass(3 * SEC)
    expect([w.log(), n.running], '读数没回来：官方不抢先').toEqual([[], true])
    return { w, n }
  }
  it('读数说还有余量：走订阅，不付费', async () => {
    const { w } = await reading()
    await w.answerReads()
    expect(w.log()).toEqual(['N→go@64'])
    await clean(w)
  })
  it('读数说用完了：同一刻走官方 1 笔', async () => {
    const { w } = await reading()
    w.readings.go.spent = { back: Date.now() + HOUR }
    await w.answerReads()
    expect(w.log()).toEqual(['N→pay@64 付费'])
    await clean(w)
  })
  it('等读数时停止：读数回来，订阅和官方都不发', async () => {
    const { w, n } = await reading()
    await n.stop()
    await w.answerReads()
    await w.pass(10 * MIN)
    expect([n.end, w.log()]).toEqual(['aborted', []])
    await clean(w)
  })
})

describe('16 子任务释放后再派', () => {
  /** C 上次在 ol 上成功，之后被 DSH 放掉；现在两家订阅全满，官方开着。后台要空出两席才轮得到。 */
  async function released() {
    const w = await start({ lines: { go: 1, ol: 1, pay: 3 } })
    w.child('C', 'M')
    await w.settle('C', 'ol')
    await w.release('C')
    const x = await w.hold('x', 'ol'), y = await w.hold('y', 'go')
    w.zero()
    return { w, x, y }
  }
  it('真身：等原账号，不付费；第 90 秒空出立刻回去；再派一次后停止，不补发', async () => {
    const { w, x, y } = await released()
    w.child('C', 'M')
    await w.auto('C', 'agent-message')
    await w.pass(90 * SEC)
    expect(w.log('C')).toEqual([])
    await y.quit()
    await x.quit()
    expect(w.log('C')).toEqual(['C→ol@90'])
    const more = w.last('C')
    await more.ok()
    const z = await w.hold('z', 'ol'), c = await w.auto('C', 'agent-message')
    await c.stop()
    await z.quit()
    await w.pass(HOUR)
    expect([c.end, w.log('C').length]).toEqual(['aborted', 1])
    await clean(w)
  })
  it.each([['换了父会话', 'M2', 1], ['创建时间不同', 'M', 2]] as const)('同名但%s：不是真身，不等那个账号，同一刻走官方（也是上一题的正对照）', async (_name, parent, at) => {
    const { w } = await released()
    w.child('C', parent, at)
    await w.auto('C', 'agent-message')
    expect(w.log('C')).toEqual(['C→pay@0 付费'])
    await clean(w)
  })
})

describe('19 排队时改选官方', () => {
  it('主会话改选：自己和跟随的子任务各付 1 笔，同一刻发；停止后不补发', async () => {
    const { w, x, y } = await busy()
    w.child('C', 'P')
    await x.ok()
    await y.ok()
    await w.settle('P', 'go')
    await w.auto('C', 'agent-message')
    const line = w.last('C').line
    await w.last('C').ok()
    expect(['go', 'ol']).toContain(line)
    await w.hold('x2', 'ol')
    await w.hold('y2', 'go')
    w.zero()
    const p = await w.say('P'), c = await w.auto('C', 'agent-message')
    await w.pass(30 * SEC)
    expect(w.log()).toEqual([])
    await w.pick('P', 'official')
    expect(w.log().sort()).toEqual(['C→pay@30 付费', 'P→pay@30 付费'])
    await p.stop()
    await c.stop()
    await w.pass(HOUR)
    expect(w.paid()).toBe(2)
    await clean(w)
  })
})

describe('20 T3 的工作', () => {
  async function full(pay = 2) {
    const w = await start({ lines: { go: 1, pay } })
    const y = await w.hold('y', 'go')
    w.zero()
    return { w, y }
  }
  it('桥接器没在发：官方空着也不付费，等到订阅空出立刻发', async () => {
    const { w, y } = await full()
    await w.auto('t3-a', 'agent-message')
    await w.pass(5 * MIN)
    expect(w.log('t3-a')).toEqual([])
    await officialWorks(w)
    await y.ok()
    expect(w.log('t3-a')).toEqual(['t3-a→go@300'])
    await clean(w)
  })
  it('桥接器正在发（0.5.0 INV-04.3）：订阅满也不付费，只等订阅；停止后不补发', async () => {
    const { w, y } = await full()
    const marks = w.t3('t3-a')
    const job = await w.auto('t3-a', 'agent-message')
    await w.pass(5 * MIN)
    expect([w.log('t3-a'), w.paid('t3-a')]).toEqual([[], 0])
    await officialWorks(w)
    await job.stop()
    await y.ok()
    await w.pass(HOUR)
    expect([job.end, w.log('t3-a'), w.paid('t3-a')]).toEqual(['aborted', [], 0])
    marks.unwatch(); marks.unmark()
    await clean(w)
  })
  it.each(['unmark', 'unwatch'] as const)('排队时桥接器放手（%s）：官方空出也不付费，始终只等订阅', async how => {
    const { w, y } = await full(1)
    const n = await w.hold('N', 'pay'), marks = w.t3('t3-a')
    const job = await w.auto('t3-a', 'agent-message')
    await w.pass(10 * SEC)
    marks[how]()
    await n.ok()
    await w.pass(SEC)
    expect([w.log('t3-a'), job.running]).toEqual([[], true])
    await officialWorks(w, 'N2')
    await y.ok()
    expect(w.log('t3-a'), '只等订阅').toEqual(['t3-a→go@11'])
    expect(w.paid('t3-a')).toBe(0)
    marks.unwatch(); marks.unmark()
    await clean(w)
  })
})

it('21 只剩给用户留的一席，正好是子任务的原账号：两子任务都等、不付费（INV-04.2a）；用户占满后无原账号子任务才走官方，别家空出才轮到有原账号子任务', async () => {
  const w = await start({ lines: { go: 1, ol: 1, pay: 3 } })
  w.child('C', 'M')
  w.child('D', 'M')
  await w.settle('C', 'go')
  const x = await w.hold('x', 'ol')
  w.zero()
  await w.auto('C', 'agent-message')
  await w.auto('D', 'agent-message')
  expect([w.log('C'), w.log('D'), w.paid()], 'INV-04.2a：健康订阅尚有 1 空席，末席留位闭合于订阅集内，零付费').toEqual([[], [], 0])
  await w.pass(30 * SEC)
  await w.say('U')
  expect(w.log('U')).toEqual(['U→go@30'])
  expect([w.log('C'), w.log('D')], '订阅真正全满后，无原账号的子任务 D 才走官方，有原账号的 C 仍等原账号').toEqual([[], ['D→pay@30 付费']])
  await w.last('U').ok()
  expect(w.log('C'), '又回到只剩一席').toEqual([])
  await w.pass(30 * SEC)
  await x.quit()
  expect(w.log('C')).toEqual(['C→go@60'])
  await clean(w)
})

it('21 目标（0.4.31 起）：原账号空着一席就直接用，哪怕那是最后一个好位；不等，也不换到差的那家', async () => {
  const w = await start({ lines: { go: 3, ol: 3, pay: 2 } })
  await w.failAndLeave(await w.hold('z', 'ol'), 503)
  await w.pass(5 * MIN)
  await w.hold('a', 'go')
  await w.hold('b', 'go')
  await w.settle('P', 'go')
  await w.hold('P', 'go')
  await w.last('P').tool()
  w.zero()
  await w.next('P')
  expect(w.log('P'), '工具后的下一步').toEqual(['P→go@0'])
  await w.say('U')
  expect(w.log('U'), '用户的新消息仍马上有位子').toEqual(['U→ol@0'])
  expect(w.paid()).toBe(0)
  await clean(w)
})

describe('23 同一行换绑到别的账号', () => {
  it.each([true, false])('等位中换绑（官方开着 %s）：原账号没了，开着就走官方；关着就等旧账号的席位还回来，用新账号', async on => {
    const { w, y } = await busy(on ? {} : OFF)
    await w.say('P')
    await w.pass(10 * SEC)
    expect(w.log('P')).toEqual([])
    await w.edit(rows => { rows.get('go')!.providerRef = 'opencode-go-2' })
    expect(w.log('P'), '旧席位还占着这一行').toEqual(on ? ['P→pay@10 付费'] : [])
    await y.ok()
    expect(w.log('P')).toEqual([on ? 'P→pay@10 付费' : 'P→go2@10'])
    await clean(w)
  })
  it('拿到席位、发出前换绑：旧账号一笔都没发，立刻改用新账号，不付费', async () => {
    const { w, y } = await busy()
    await w.say('P')
    w.wire.beforeGate = async who => {
      if (who !== 'P') return
      w.wire.beforeGate = undefined
      void w.edit(rows => { rows.get('go')!.providerRef = 'opencode-go-2' })
      await new Promise<void>(resolve => { setTimeout(resolve, 10) })
    }
    await y.ok()
    await w.pass(20)
    expect(w.admitted.filter(a => a.who === 'P').map(a => a.line)).toEqual(['go2'])
    expect(w.log('P')).toEqual(['P→go2@0'])
    await officialWorks(w)
    await clean(w)
  })
})
