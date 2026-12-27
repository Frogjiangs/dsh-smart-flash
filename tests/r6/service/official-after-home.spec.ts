/** 官方余额开着、自动选线：订阅优先，满或不可用时走官方。
 * 原账号好着、只是满着，先等它，最多两分钟，这段时间不付费；过了两分钟，或者它歇着、坏了、额度用完，就是一条普通请求：
 * 别的订阅在前，官方最后。排过队不留任何“不许付费”的记号。官方关着时只等订阅。真实插件入口、本地假上游、模拟时钟。 */
import { afterEach, describe, expect, it } from 'vitest'
import { asLiveView, clock, formatWaitingText } from '../../../subscription/client-live.tsx'
import { HOUR, MIN, SEC, world, type World } from './seat-decision-rig.ts'

const open: World[] = []
afterEach(async () => { for (const w of open.splice(0)) await w.close() })
type Lines = Parameters<typeof world>[0]['lines']
/** P 的原账号是 go（一席，被 y 占着）；`pay` 不写就是官方关着。 */
async function start(lines: Lines = {}, watchdogs = false) {
  const w = await world({ lines: { go: 1, ...lines }, watchdogs })
  open.push(w)
  await w.settle('P', 'go')
  return w
}
const clean = async (w: World) => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])

describe('排过队，原账号后来坏了', () => {
  /** “忙一整天”第 11 局：原账号满，排队拿到，随后它挂住，另一家一直限流。旧版从此不走官方，干等 31 分钟。 */
  const queuedThenLost = async (lines: Lines, how: 'hang' | 'refuse') => {
    const w = await start({ ol: 1, ...lines }, how === 'hang')
    await w.failAndLeave(await w.hold('x', 'ol'), 429, { after: HOUR / SEC })
    const y = await w.hold('y', 'go')
    w.zero()
    await w.say('P')
    await w.pass(20 * SEC)
    await y.ok()
    expect(w.log('P'), '排到了原账号').toEqual(['P→go@20'])
    if (how === 'refuse') await w.last('P').refuse(503)
    else for (let i = 0; i < 18 && w.posts.length < 2; i++) await w.pass(10 * SEC)
    return w
  }
  it.each(['refuse', 'hang'] as const)('%s：官方有空位，这一步马上走官方，只付一笔', async how => {
    const w = await queuedThenLost({ pay: 1 }, how)
    expect(w.posts.map(p => p.line)).toEqual(['go', 'pay'])
    if (how === 'refuse') expect(w.log()).toEqual(['P→go@20', 'P→pay@20 付费'])
    await w.last('P').refuse(500)
    await w.pass(MIN)
    expect(w.paid(), '同一步最多付一次').toBe(1)
    await clean(w)
  })
  it('官方关着：一笔不付，等订阅恢复', async () => {
    const w = await queuedThenLost({}, 'refuse')
    await w.pass(5 * MIN)
    expect(w.paid()).toBe(0)
    expect(w.posts.map(p => p.line)).toEqual(['go', 'go'])
    await clean(w)
  })
  it('等着的时候原账号歇了，别家也没有空位：当场走官方', async () => {
    const w = await start({ ol: 1, pay: 1 })
    await w.hold('x', 'ol')
    const y = await w.hold('y', 'go')
    w.zero()
    await w.say('P')
    await w.pass(30 * SEC)
    expect(w.log()).toEqual([])
    await w.failAndLeave(y, 429, { after: 600 })
    expect(w.log()).toEqual(['P→pay@30 付费'])
    await clean(w)
  })
})

describe('原账号一直满着', () => {
  it.each(['say', 'next'] as const)('%s：两分钟里不付费；满两分钟、别家没位、官方空着，走官方', async kind => {
    const w = await start({ ol: 1, pay: 1 })
    await w.hold('x', 'ol')
    if (kind === 'next') { await w.say('P'); await w.last('P').tool() }
    await w.hold('y', 'go')
    w.zero()
    await w[kind]('P')
    await w.pass(120 * SEC - 50)
    expect(w.log()).toEqual([])
    await w.pass(100)
    expect(w.log()).toEqual(['P→pay@120 付费'])
    await clean(w)
  })
  it('满两分钟时别家有空位：走别家，不付费', async () => {
    const w = await start({ ol: 1, pay: 1 })
    await w.hold('y', 'go')
    w.zero()
    await w.say('P')
    await w.pass(121 * SEC)
    expect(w.log()).toEqual(['P→ol@120'])
    await clean(w)
  })
  it('官方关着：过了两分钟还是只等订阅，空出来才发', async () => {
    const w = await start({ ol: 1 })
    await w.hold('x', 'ol')
    const y = await w.hold('y', 'go')
    w.zero()
    await w.say('P')
    await w.pass(10 * MIN)
    expect(w.log()).toEqual([])
    await y.ok()
    expect(w.log()).toEqual(['P→go@600'])
    await clean(w)
  })
  it('换到的那家又限流：这一步已经等过两分钟，不再重等一遍，走官方', async () => {
    const w = await start({ ol: 1, pay: 1 })
    await w.hold('y', 'go')
    w.zero()
    await w.say('P')
    await w.pass(121 * SEC)
    await w.last('P').refuse(429, { after: 60 })
    expect(w.log()).toEqual(['P→ol@120', 'P→pay@121 付费'])
    await clean(w)
  })
  it('等的时候关掉官方：到点不付费；第 119 秒停止：到点也不付费', async () => {
    const w = await start({ ol: 1, pay: 2 })
    await w.settle('Q', 'go')
    await w.hold('x', 'ol')
    await w.hold('y', 'go')
    w.zero()
    const stopped = await w.say('Q')
    await w.say('P')
    await w.pass(60 * SEC)
    await w.switchOfficial(false)
    await w.pass(59 * SEC)
    await stopped.stop()
    await w.switchOfficial(true)
    await w.switchOfficial(false)
    await w.pass(10 * MIN)
    expect(w.log()).toEqual([])
    await clean(w)
  })
  it('T3 的子任务、只旁观的 T3：官方空着，过了两分钟也不付费', async () => {
    const w = await start({ pay: 2 })
    w.session('t3-a')
    w.child('kid', 't3-a')
    for (const who of ['t3-a', 'kid']) {
      await w.auto(who, 'agent-message')
      expect(w.last(who).line).toBe('go')
      await w.last(who).ok()
    }
    await w.hold('y', 'go')
    w.zero()
    await w.auto('t3-a', 'agent-message')
    await w.auto('kid', 'agent-message')
    await w.pass(10 * MIN)
    expect(w.log()).toEqual([])
    await w.say('N')
    expect(w.log(), '对照：官方确实能用').toEqual(['N→pay@600 付费'])
    await clean(w)
  })
})

describe('面板说的就是它会做的', () => {
  const says = async (w: World) => {
    const v = asLiveView(await w.panel('P'))!
    return formatWaitingText(v.projection!.waiting!, v.projection!.waitDetail, v, Date.now())
  }
  it.each([
    ['有别家，官方开着', { ol: 1, pay: 1 }, '可能扣费：到 {by} 还没空位，就换有空位的订阅，都没有就用官方余额'],
    ['有别家，官方关着', { ol: 1 }, '到 {by} 还没空位，就换有空位的订阅'],
    ['只有它，官方开着', { pay: 1 }, '可能扣费：到 {by} 还没空位，就用官方余额'],
    ['只有它，官方关着', {}, undefined],
  ] as const)('%s', async (_, lines, then) => {
    const w = await start(lines)
    if ('ol' in lines) await w.hold('x', 'ol')
    await w.hold('y', 'go')
    w.zero()
    await w.say('P')
    const by = clock(Date.now() + 2 * MIN, true)
    await w.pass(30 * SEC)
    const text = await says(w)
    if (then) expect(text.endsWith('。' + then.replace('{by}', by)), text).toBe(true)
    else expect(text).not.toMatch(/还没空位|就换|就用|官方/)
    await w.pass(90 * SEC)
    expect(w.log()).toEqual('pay' in lines ? ['P→pay@120 付费'] : [])
    if (!('pay' in lines)) expect(await says(w), '到点以后不再许诺').not.toMatch(/还没空位|就换|就用|官方/)
    await clean(w)
  })
})
