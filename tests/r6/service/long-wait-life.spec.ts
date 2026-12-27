/** 一条消息能排 6 小时，一晚上会碰到的事：电脑睡着、系统时间被校正、防睡眠、插件热重载和重启、到点。
 * 真实插件入口、本地假上游、模拟时钟，台子见 seat-decision-rig.ts。时间从 zero() 起算。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asLiveView, formatWaitingText } from '../../../subscription/client-live.tsx'
import { HOUR, MIN, SEC, world, type World } from './seat-decision-rig.ts'

/** 防睡眠：真实控制器，只把 Windows 那一下调用换成记账。 */
const power = vi.hoisted(() => ({ held: false }))
vi.mock('../../../subscription/keep-awake.ts', async load => {
  const real = await load<typeof import('../../../subscription/keep-awake.ts')>()
  const driver = { hold: () => { power.held = true; return 'active' as const }, release: () => { power.held = false } }
  return { ...real, createKeepAwake: (o: object) => real.createKeepAwake({ ...o, platform: 'win32', driver }) }
})

/** 睡着时时钟照走，程序一步不走。醒来后到点的定时器怎么补，取决于系统：
 *  一起补   睡的时间算在定时器里，醒来那一刻全部到点（Windows 的 QPC）；
 *  接着数   睡的时间不算，定时器从剩下的时间接着走（Windows 8 起等待超时的算法；系统时间被校正时也是这样）。 */
type Wake = '一起补' | '接着数'
const live = new Map<unknown, { due: number; run: () => void }>()
let unwatch = () => {}
function watchTimers() {
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout
  unwatch = () => { Object.assign(globalThis, { setTimeout: set, clearTimeout: clear }); live.clear(); unwatch = () => {} }
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
    const run = () => { live.delete(handle); fn(...args) }
    const handle = set(run, ms)
    live.set(handle, { due: Date.now() + (ms || 0), run })
    return handle
  }) as typeof setTimeout
  globalThis.clearTimeout = (h => { live.delete(h); clear(h) }) as typeof clearTimeout
}
async function sleep(w: World, ms: number, wake: Wake) {
  // 醒来后的第一次额度读数要一点时间才回来。
  w.readings.go.hold = true
  vi.setSystemTime(Date.now() + ms)
  if (wake === '一起补') {
    const due = [...live].filter(([, t]) => t.due <= Date.now()).sort((a, b) => a[1].due - b[1].due)
    for (const [handle, t] of due) if (live.has(handle)) {
      globalThis.clearTimeout(handle as never)
      t.run()
      await w.pass()
    }
  }
  await w.pass(800)
  await w.answerReads()
}

const open: World[] = []
beforeEach(() => { power.held = false })
afterEach(async () => {
  unwatch()
  for (const w of open.splice(0)) await w.close()
})
async function start(o: Parameters<typeof world>[0]): Promise<World> {
  const w = await world(o)
  open.push(w)
  watchTimers()
  return w
}
const clean = async (w: World) => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])
const said = async (w: World, who: string) => {
  const v = asLiveView(await w.panel(who))!, { waiting, waitDetail } = v.projection!
  return waiting ? formatWaitingText(waiting, waitDetail, v, Date.now()) : undefined
}
const WAKES = ['一起补', '接着数'] as const

describe('排队时电脑睡着', () => {
  it.each(WAKES)('等空位，睡 3 小时，醒来别的对话那一步已经断了（%s）：一分钟内发出，只发一次', async wake => {
    const w = await start({ lines: { go: 1 } })
    const y = await w.hold('y', 'go')
    w.zero()
    const p = await w.say('P')
    await w.pass(5 * MIN)
    await sleep(w, 3 * HOUR, wake)
    expect([p.running, p.text]).toEqual([true, undefined])
    if (y.open) await y.quit()
    await w.pass(MIN)
    expect(w.log('P')).toHaveLength(1)
    await w.last('P').ok()
    await w.pass(10 * MIN)
    expect([p.end, w.log('P').length]).toEqual(['stop', 1])
    await clean(w)
  })
  it.each(WAKES)('等额度一小时后恢复，睡 3 小时（%s）：醒来一分钟内发出，只发一次', async wake => {
    const w = await start({ lines: { go: 1 } })
    w.readings.go.spent = { back: Date.now() + HOUR }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    const p = await w.say('P')
    await w.pass(5 * MIN)
    await sleep(w, 3 * HOUR, wake)
    await w.pass(MIN)
    expect([p.text, w.log('P').length]).toEqual([undefined, 1])
    await w.last('P').ok()
    await w.pass(HOUR)
    expect(w.log('P')).toHaveLength(1)
    await clean(w)
  })
  /** 晚上发的，等的是凌晨恢复的额度；电脑一直睡到第二天早上，超过 6 小时。 */
  describe.each(WAKES)('睡过了 6 小时（%s）', wake => {
    it('等的额度早就恢复了：醒来一分钟内发出，不报“排了 6 小时”', async () => {
      const w = await start({ lines: { go: 1 } })
      w.readings.go.spent = { back: Date.now() + 4 * HOUR }
      await w.rpc({ kind: 'refresh' })
      w.zero()
      const p = await w.say('P')
      await w.pass(5 * MIN)
      await sleep(w, 8 * HOUR, wake)
      await w.pass(MIN)
      expect([p.text, w.log('P').length]).toEqual([undefined, 1])
      await clean(w)
    })
    it('刚醒来网还没接上，额度第一次没读到：十几秒后读到了就发出', async () => {
      const w = await start({ lines: { go: 1 } })
      w.readings.go.spent = { back: Date.now() + 4 * HOUR }
      await w.rpc({ kind: 'refresh' })
      w.zero()
      const p = await w.say('P')
      await w.pass(5 * MIN)
      w.readings.go.broken = true
      await sleep(w, 8 * HOUR, wake)
      await w.pass(5 * SEC)
      w.readings.go.broken = false
      await w.pass(MIN)
      expect([p.text, w.log('P').length]).toEqual([undefined, 1])
      await clean(w)
    })
    it('限流两小时早就过了：醒来一分钟内发出', async () => {
      const w = await start({ lines: { go: 1 } })
      const y = await w.hold('y', 'go')
      w.zero()
      await w.failAndLeave(y, 429, { after: 7_200 })
      const p = await w.say('P')
      await w.pass(5 * MIN)
      await sleep(w, 8 * HOUR, wake)
      await w.pass(MIN)
      expect([p.text, w.log('P').length]).toEqual([undefined, 1])
      await clean(w)
    })
    it('额度到早上还是没恢复：醒来一两分钟内说清楚，不再接着排', async () => {
      const w = await start({ lines: { go: 1 } })
      w.readings.go.spent = { back: Date.now() + 4 * HOUR }
      await w.rpc({ kind: 'refresh' })
      w.zero()
      const p = await w.say('P')
      await w.pass(5 * MIN)
      w.readings.go.spent = { back: Date.now() + 40 * HOUR }
      await sleep(w, 8 * HOUR, wake)
      await w.pass(2 * MIN)
      expect([p.running, w.log('P')]).toEqual([false, []])
      expect(p.text).toMatch(/等了 8 小时/)
      await clean(w)
    })
  })
})

describe('正在发或正在出字时电脑睡着', () => {
  it.each(WAKES)('刚发出 3 秒、还没出字就合上电脑（%s）：醒来自己重新发，不说“12 秒没有回应、网络断了”', async wake => {
    const w = await start({ lines: { go: 1 } })
    w.zero()
    const p = await w.say('P')
    await w.pass(3 * SEC)
    await sleep(w, 3 * HOUR, wake)
    await w.pass(20 * SEC)
    expect([p.running, p.text]).toEqual([true, undefined])
    await w.last('P').ok()
    expect(p.end).toBe('stop')
    await clean(w)
  })
  it('出字出到一半睡着，醒来连接断了：说回答断了；插件自己不重发，等 DSH 重来这一步', async () => {
    const w = await start({ lines: { go: 2 } })
    w.zero()
    const p = await w.say('P')
    await w.pass(3 * SEC)
    await sleep(w, 3 * HOUR, '接着数')
    await w.last('P').cut()
    await w.pass(HOUR)
    expect([p.end, w.log('P').length]).toEqual(['error', 1])
    expect(p.text).toMatch(/^回答到一半断开了。会自动重来这一步/)
    const again = await w.redo('P')
    await w.last('P').ok()
    expect([again.end, w.log('P').length]).toEqual(['stop', 2])
    await clean(w)
  })
})

describe('系统时间被校正', () => {
  it.each([['往后 5 分钟', 5], ['往前 5 分钟', -5]] as const)('%s：等空位的照样排，空出来当场发；“已等”不出负数', async (_name, minutes) => {
    const w = await start({ lines: { go: 1 } })
    const y = await w.hold('y', 'go')
    w.zero()
    const p = await w.say('P')
    await w.pass(MIN)
    vi.setSystemTime(Date.now() + minutes * MIN)
    const text = await said(w, 'P')
    expect(text).not.toMatch(/-|NaN/)
    if (minutes > 0) expect(text).toMatch(/已等 6 分钟/)
    else expect(text).not.toMatch(/已等/)
    await w.pass(10 * MIN)
    expect([p.running, p.text]).toEqual([true, undefined])
    await y.ok()
    expect(w.log('P')).toHaveLength(1)
    await clean(w)
  })
  it('往后 5 分钟：按钟点恢复的限流，钟点到了一分钟内就发，不多等 5 分钟', async () => {
    const w = await start({ lines: { go: 1 } })
    const y = await w.hold('y', 'go')
    w.zero()
    await w.failAndLeave(y, 429, { after: 600 })
    await w.say('P')
    await w.pass(MIN)
    vi.setSystemTime(Date.now() + 5 * MIN)
    await w.pass(5 * MIN)
    expect(w.log('P')).toHaveLength(1)
    await clean(w)
  })
  it('往前 5 分钟：最多多等这 5 分钟，不卡住', async () => {
    const w = await start({ lines: { go: 1 } })
    const y = await w.hold('y', 'go')
    w.zero()
    await w.failAndLeave(y, 429, { after: 600 })
    await w.say('P')
    await w.pass(MIN)
    vi.setSystemTime(Date.now() - 5 * MIN)
    await w.pass(15 * MIN)
    expect(w.log('P')).toHaveLength(1)
    await clean(w)
  })
})

describe('防睡眠', () => {
  it('只在排队时也不让电脑自动睡着，轮到时才能真的发出去；停止或到点立刻放开', async () => {
    const w = await start({ lines: { go: 1 } })
    w.readings.go.spent = { back: Date.now() + 3 * HOUR }
    await w.rpc({ kind: 'refresh' })
    w.zero()
    expect(power.held).toBe(false)
    const p = await w.say('P')
    for (let i = 0; i < 5; i++) {
      await w.pass(30 * MIN)
      expect(power.held, `第 ${i + 1} 个半小时`).toBe(true)
    }
    await p.stop()
    expect(power.held).toBe(false)
    const again = await w.say('P')
    await w.pass(31 * MIN)
    expect([w.log('P').length, power.held]).toEqual([1, true])
    await w.last('P').ok()
    await w.pass(11 * MIN)
    expect([again.end, power.held], '答完十分钟后放开').toEqual(['stop', false])
    await clean(w)
  })
})

describe('排队时插件没了', () => {
  it('热重载或停用：当场结束并说清楚，不再发；重新启用后不假装还在排，再发就能走', async () => {
    const w = await start({ lines: { go: 1 } })
    await w.hold('y', 'go')
    w.zero()
    const p = await w.say('P')
    await w.pass(HOUR)
    await w.unload()
    expect([p.running, p.text]).toEqual([false, '智能订阅刚被停用或更新，这一条停下了，不会再自动发。插件打开后请再发一次。'])
    expect(power.held).toBe(false)
    await w.pass(7 * HOUR)
    expect(w.log('P')).toEqual([])
    unwatch()
    open.splice(0)
    await w.close(true)
    const again = await start({ lines: { go: 1 }, home: w.home })
    again.session('P')
    expect(await said(again, 'P')).toBeUndefined()
    await again.say('P')
    expect(again.log('P')).toHaveLength(1)
    await clean(again)
  })
})

describe('排满 6 小时那一刻', () => {
  it('说清楚等了多久、该做什么；队伍、占用、防睡眠都清干净，之后空出来也不再发', async () => {
    const w = await start({ lines: { go: 1 } })
    const y = await w.hold('y', 'go')
    w.zero()
    const p = await w.say('P')
    await w.pass(6 * HOUR - 100)
    expect(p.running).toBe(true)
    expect(await said(w, 'P')).toMatch(/已等 6 小时/)
    await w.pass(200)
    expect([p.running, p.end, Math.round(p.endMs! / SEC)]).toEqual([false, 'error', 21_600])
    expect(p.text).toMatch(/^等了 6 小时，/)
    expect(w.waiting('P')).toBeUndefined()
    await y.ok()
    await w.pass(11 * MIN)
    expect([w.inFlight(), w.log('P'), power.held]).toEqual([0, [], false])
    await clean(w)
  })
})
