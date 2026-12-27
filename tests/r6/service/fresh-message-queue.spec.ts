/** 用户亲自发的新消息一直排到有空位，随时能停；真的没什么可等、或者断网，才结束。
 * 真实插件入口、本地假上游、模拟时钟，台子见 seat-decision-rig.ts。时间从 zero() 起算。 */
import { afterEach, describe, expect, it } from 'vitest'
import { asLiveView, formatWaitingText } from '../../../subscription/client-live.tsx'
import { HOUR, MIN, SEC, world, type World } from './seat-decision-rig.ts'

const open: World[] = []
afterEach(async () => { for (const w of open.splice(0)) await w.close() })
async function start(o: Parameters<typeof world>[0]): Promise<World> {
  const w = await world(o)
  open.push(w)
  return w
}
const clean = async (w: World) => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])
const ended = (job: { running: boolean; end?: string; endMs?: number }) => [job.running, job.end, Math.round((job.endMs ?? -1) / SEC)]
const NETWORK = '所有线路都没有回应，可能是网络断了或代理不通。请检查网络后点右下角的 ▶（继续生成）；没有 ▶ 就再发一句。'

describe('一直排，直到有空位', () => {
  it('一个账号 3 路全被占着，每步 5 分钟：第 3 分钟有空位，当场发出，只发一次', async () => {
    const w = await start({ lines: { go: 3 } })
    const a = await w.hold('a', 'go'), b = await w.hold('b', 'go'), c = await w.hold('c', 'go')
    w.zero()
    await w.auto('G')
    await w.pass(10 * SEC)
    const p = await w.say('P')
    await w.pass(170 * SEC - 20)
    expect([p.running, p.text, w.log()], '过了两分钟还在排').toEqual([true, undefined, []])
    expect(w.waiting('P')?.reason).toBe('capacity')
    await w.pass(20)
    await a.ok()
    expect(w.log(), '比它先来的目标也让它先走').toEqual(['P→go@180'])
    await w.pass(2 * MIN)
    await b.ok()
    await c.ok()
    await w.last('P').ok()
    expect([p.end, w.log('P')]).toEqual(['stop', ['P→go@180']])
    await clean(w)
  })
  it('排到第 10 分钟按停止：立刻离开队伍，之后空出来也不发', async () => {
    const w = await start({ lines: { go: 1 } })
    const y = await w.hold('y', 'go')
    w.zero()
    const p = await w.say('P')
    await w.pass(10 * MIN)
    expect(w.waiting('P'), '还在排').toBeDefined()
    await p.stop()
    expect([ended(p), w.waiting('P')]).toEqual([[false, 'aborted', 600], undefined])
    await y.ok()
    await w.pass(HOUR)
    expect(w.log()).toEqual([])
    await clean(w)
  })
  it.each(['先发消息，再被限流', '先被限流，再发消息'] as const)('全部线路限流 5 分钟（%s）：到点自动发出', async order => {
    const w = await start({ lines: { go: 1, ol: 1 } })
    const x = await w.hold('x', 'ol'), y = await w.hold('y', 'go')
    w.zero()
    const early = order === '先发消息，再被限流' ? await w.say('P') : undefined
    await w.failAndLeave(y, 429, { after: 300 })
    await w.failAndLeave(x, 429, { after: 302 })
    const p = early ?? await w.say('P')
    await w.pass(5 * MIN - 50)
    expect([p.running, w.log()]).toEqual([true, []])
    await w.pass(100)
    expect(w.log()).toEqual(['P→go@300'])
    await clean(w)
  })
  it('自己的第一次发送被限流 5 分钟：接着排，到点自动再发', async () => {
    const w = await start({ lines: { go: 1 } })
    w.zero()
    await w.say('P')
    await w.last('P').refuse(429, { after: 300 })
    await w.pass(5 * MIN + 50)
    expect(w.log()).toEqual(['P→go@0', 'P→go@300'])
    await clean(w)
  })
  it.each(['读数', '限流答复'] as const)('几条新消息一起等额度恢复（%s说的），恢复时只有一个空位：依次发出，不报“都满着”', async how => {
    const w = await start({ lines: { go: 1 } })
    if (how === '读数') {
      w.readings.go.spent = { back: Date.now() + HOUR }
      await w.rpc({ kind: 'refresh' })
      w.zero()
    } else {
      const y = await w.hold('y', 'go')
      w.zero()
      await w.failAndLeave(y, 429, { quota: true, after: 3_600 })
    }
    const jobs = [await w.say('P'), await w.say('Q'), await w.say('R')]
    await w.pass(10 * MIN)
    for (const who of ['P', 'Q', 'R']) {
      const v = asLiveView(await w.panel(who))!, { waiting, waitDetail } = v.projection!
      expect(formatWaitingText(waiting!, waitDetail, v, Date.now())).toMatch(/^正在排队，不用重发。OpenCode Go 额度用完，约 \d\d:\d\d 恢复/)
    }
    await w.pass(50 * MIN + 100)
    expect([w.log(), jobs.map(j => j.running)]).toEqual([['P→go@3600'], [true, true, true]])
    expect(w.waiting('Q')?.reason, '现在等的是空位').toBe('capacity')
    for (const next of ['Q→go@3900', 'R→go@4200', undefined]) {
      await w.pass(5 * MIN - 100)
      await w.posts.at(-1)!.ok()
      expect(w.log().at(-1)).toBe(next ?? 'R→go@4200')
      await w.pass(100)
    }
    expect(jobs.map(j => j.end)).toEqual(['stop', 'stop', 'stop'])
    await clean(w)
  })
  it('等着的时候账号要人去修：没什么可等了，当场结束并说明', async () => {
    const w = await start({ lines: { go: 1 } })
    const y = await w.hold('y', 'go')
    w.zero()
    const p = await w.say('P')
    await w.pass(3 * MIN)
    await w.failAndLeave(y, 401)
    expect(ended(p)).toEqual([false, 'error', 180])
    expect(p.text).toMatch(/密钥无效/)
    await clean(w)
  })
})

describe('没什么可等：当场结束并说明，不白排', () => {
  it('唯一的账号余额不足：第一条、一小时后的第二条都当场说明', async () => {
    const w = await start({ lines: { go: 1 } })
    w.zero()
    const one = await w.say('P')
    await w.pass(SEC)
    await w.last('P').refuse(402)
    await w.pass(HOUR)
    const two = await w.say('P')
    await w.pass(SEC)
    expect([ended(one), ended(two), w.log()]).toEqual([[false, 'error', 1], [false, 'error', 3601], ['P→go@0']])
    expect(two.text).toMatch(/余额不足/)
    await clean(w)
  })
  it('额度用完、查不到几点恢复：读一次额度，还是用完就说明；目标照旧等下去', async () => {
    const w = await start({ lines: { ol: 1 } })
    w.readings.ol.spent = {}
    await w.rpc({ kind: 'refresh' })
    w.zero()
    const goal = await w.auto('G'), p = await w.say('P')
    await w.pass(SEC)
    expect(ended(p)).toEqual([false, 'error', 0])
    expect(p.text).toMatch(/额度都?用完了，不知几点恢复/)
    await w.pass(10 * MIN)
    expect(goal.running).toBe(true)
    // 恢复了但还没读到：新消息先等这一次读数，不当场报错。
    w.readings.ol = { left: 50, hold: true }
    await w.pass(MIN)
    const again = await w.say('P')
    await w.pass(3 * SEC)
    expect(again.running).toBe(true)
    const at = Math.round(w.now() / SEC)
    await w.answerReads()
    expect(w.log(), '读到恢复了，同一刻新消息先走').toEqual([`P→ol@${at}`])
    await clean(w)
  })
})

describe('不是用户本人在看的，和以前一样', () => {
  const full = async () => {
    const w = await start({ lines: { go: 1 } })
    await w.hold('y', 'go')
    w.child('C', 'M')
    w.zero()
    return w
  }
  it('桥接器替 T3 发的一轮、发给子任务的话、压缩：满两分钟结束；起标题：当场放弃', async () => {
    const w = await full()
    w.t3('t3-a')
    const jobs = [await w.say('t3-a'), await w.say('C'), await w.aux('M', 'compaction'), await w.aux('M')]
    await w.pass(2 * MIN + 50)
    expect(jobs.map(ended)).toEqual([[false, 'error', 120], [false, 'error', 120], [false, 'error', 120], [false, 'error', 0]])
    expect(w.log()).toEqual([])
    await clean(w)
  })
  it.each([[10, true], [3_600, true], [10, false], [3_600, false]] as const)('桥接器替 T3 发的一轮，排队时原账号额度用完、%i 秒后恢复（官方开着 %s）：无论官方开关，T3 一律零付费并等到订阅恢复（INV-04.3）', async (after, on) => {
    const w = await start({ lines: { go: 1, ...on ? { pay: 2 } : {} } })
    const marks = w.t3('t3-a')
    await w.settle('t3-a', 'go')
    const y = await w.hold('y', 'go')
    w.zero()
    await w.say('t3-a')
    await w.pass(SEC)
    await w.failAndLeave(y, 429, { quota: true, after })
    expect([w.log('t3-a'), w.paid('t3-a')]).toEqual([[], 0])
    if (on) {
      await w.say('U')
      expect(w.log('U'), '正对照：普通前台会话同一刻走官方').toEqual(['U→pay@1 付费'])
    }
    await w.pass(after * SEC + 100)
    expect(w.log('t3-a')).toEqual([`t3-a→go@${after + 1}`])
    await w.last('t3-a').refuse(429, { after: 300 })
    await w.pass(SEC)
    expect(w.paid('t3-a')).toBe(0)
    marks.unwatch(); marks.unmark()
    await clean(w)
  })
  it('T3 接着往下跑的一步：等到有空位', async () => {
    const w = await full()
    w.t3('t3-a')
    const job = await w.auto('t3-a', 'agent-message')
    await w.pass(10 * MIN)
    expect(job.running).toBe(true)
    await clean(w)
  })
})

describe('断网：从真正发出去开始算，很快说清楚', () => {
  const offline = (w: World) => { for (const r of Object.values(w.readings)) r.broken = true }
  it('一发出去就没有任何回应：12 秒', async () => {
    const w = await start({ lines: { go: 1, ol: 1 } })
    w.zero()
    offline(w)
    const p = await w.say('P')
    await w.pass(13 * SEC)
    expect([ended(p), p.text]).toEqual([[false, 'error', 12], NETWORK])
    await clean(w)
  })
  it('消息很长，要多等一会儿才下结论：说的话一样，不报一个对不上的秒数', async () => {
    const w = await start({ lines: { go: 1, ol: 1 } })
    w.zero()
    offline(w)
    const p = await w.ask('P', [{ ...w.message('user'), content: [{ type: 'text', text: '长'.repeat(32_000) }] }])
    await w.pass(20 * SEC)
    expect([ended(p), p.text]).toEqual([[false, 'error', 16], NETWORK])
    await clean(w)
  })
  it('排队时别的对话一直有回应，轮到它时网断了：从发出起 12 秒', async () => {
    const w = await start({ lines: { go: 1 } })
    const y = await w.hold('y', 'go')
    w.zero()
    const p = await w.say('P')
    await w.pass(110 * SEC)
    await y.ok()
    offline(w)
    await w.pass(13 * SEC)
    expect([w.log('P')[0], ended(p), p.text]).toEqual(['P→go@110', [false, 'error', 122], NETWORK])
    await clean(w)
  })
  it('先被限流，歇完再发时网断了：从再发起 12 秒，不会一直排', async () => {
    const w = await start({ lines: { go: 1 } })
    w.zero()
    const p = await w.say('P')
    await w.last('P').refuse(429, { after: 60 })
    offline(w)
    await w.pass(73 * SEC)
    expect([w.log('P').slice(0, 2), ended(p), p.text]).toEqual([['P→go@0', 'P→go@60'], [false, 'error', 72], NETWORK])
    await clean(w)
  })
  it.each([
    ['先限流，再没回应', 0, true], ['先没回应，再限流', 1, true], ['先限流，再没回应', 0, false], ['先没回应，再限流', 1, false],
  ] as const)('两条线路一条刚限流 60 秒、一条没回应（%s）：等歇着的那条再试过才下结论', async (_name, nth, back) => {
    const w = await start({ lines: { go: 1, ol: 1 } })
    w.zero()
    offline(w)
    const p = await w.say('P')
    if (nth) await w.pass(7 * SEC)
    const limited = w.last('P').line, from = w.now()
    await w.last('P').refuse(429, { after: 60 })
    expect(w.posts.filter(x => x.who === 'P').length, '两条都试过').toBeGreaterThan(nth)
    const again = () => w.posts.filter(x => x.who === 'P' && x.line === limited)[1]
    for (let i = 0; i < 160 && !again(); i++) await w.pass(500)
    expect([p.running, p.text], '限流的那条还在歇，不能说断网').toEqual([true, undefined])
    expect(again()!.ms - from).toBeGreaterThanOrEqual(60 * SEC)
    if (back) await again()!.ok()
    else await w.pass(13 * SEC)
    expect([p.end, p.text]).toEqual(back ? ['stop', undefined] : ['error', NETWORK])
    if (!back) expect(p.endMs! - again()!.ms).toBeLessThanOrEqual(12.1 * SEC)
    await clean(w)
  })
  it('只是这一条线没回应、别的对话正常：不算断网，接着排', async () => {
    const w = await start({ lines: { go: 1, ol: 1 } })
    const x = await w.hold('x', 'ol')
    for (const who of ['P', 'Q']) await w.pick(who, 'go')
    await w.pass(10 * SEC)
    w.zero()
    offline(w)
    const p = await w.say('P')
    await w.say('Q')
    // 9 秒时这条线被放弃，歇完让排在前面的 Q 拿走。
    await w.pass(11.9 * SEC)
    await x.ok()
    await w.pass(MIN)
    expect([p.running, p.text, w.log('P').length]).toEqual([true, undefined, 1])
    await clean(w)
  })
})
