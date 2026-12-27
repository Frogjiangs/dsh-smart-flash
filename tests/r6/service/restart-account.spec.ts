/** 0.4.36 · 重启或升级以后，老对话按自己的记录回到原账号：等多久、付不付费、停止以后还发不发。
 * 真实插件入口，假上游，模拟时钟。重启＝插件卸载后用同一个状态目录重新加载，对话记录还是原来那份。
 * 哪个账号算原账号，用真实 DSH 对话循环另测（home-account.spec.ts）。 */
import { afterEach, describe, expect, it } from 'vitest'
import { MIN, SEC, world, type World } from './seat-decision-rig.ts'

const open: World[] = []
afterEach(async () => { for (const w of open.splice(0)) await w.close() })
/** P 上次由 go 答完，然后重启（`restart` 为假是对照）。之后两家订阅都满，官方开着、有空位。 */
async function restarted(before: (w: World) => Promise<void> = async () => {}, restart = true) {
  const w = await world({ lines: { go: 1, ol: 1, pay: 3 } })
  open.push(w)
  await w.settle('P', 'go')
  await before(w)
  if (restart) await w.restart()
  const x = await w.hold('x', 'ol'), y = await w.hold('y', 'go')
  w.zero()
  return { w, x, y }
}
const why = async (w: World, who: string) => (await w.panel(who)).receipts.filter(r => !r.auxiliary).map(r => r.routeReason)
const clean = async (w: World) => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])

describe('原账号满着', () => {
  it.each([
    ['你的新消息', (w: World) => w.say('P')],
    ['自动继续的目标', (w: World) => w.auto('P', 'goal')],
  ] as const)('%s：等它，不走官方；空出就回去，写“沿用原账号”', async (_name, send) => {
    const { w, x, y } = await restarted()
    await send(w)
    await w.pass(90 * SEC)
    expect(w.log()).toEqual([])
    expect(w.waiting('P')).toMatchObject({ accountWait: true })
    await w.say('new')
    expect(w.log(), '对照：没有原账号的新对话此刻会走官方').toEqual(['new→pay@90 付费'])
    await y.quit()
    expect(w.log('P')).toEqual(['P→go@90'])
    await w.last('P').ok()
    expect(await why(w, 'P')).toEqual(['retained'])
    await x.quit()
    await clean(w)
  })

  it('等过两分钟由别的订阅接手，它又失败：每一笔都和没重启时一样', async () => {
    const seen = []
    for (const restart of [true, false]) {
      const { w, x } = await restarted(undefined, restart)
      await w.say('P')
      await w.pass(60 * SEC)
      await x.quit()
      await w.pass(59 * SEC)
      expect(w.log('P')).toEqual([])
      await w.pass(2 * SEC)
      expect(w.log('P')).toEqual(['P→ol@120'])
      expect((await why(w, 'P')).at(-1)).toBe('wait-expired')
      await w.last('P').refuse(503, { after: 300 })
      await w.pass(MIN)
      seen.push(w.log('P'))
      await clean(w)
      await w.close()
      open.pop()
    }
    expect(seen[0]).toEqual(seen[1])
  })

  it('等位时停止：不发，也不付费', async () => {
    const { w, y } = await restarted()
    const p = await w.say('P')
    await p.stop()
    await y.quit()
    await w.pass(10 * MIN)
    expect([p.end, w.log('P')]).toEqual(['aborted', []])
    await clean(w)
  })
})

it('做了一半（工具刚跑完）时重启：下一步回原账号，不付费', async () => {
  const { w, y } = await restarted(async w => {
    await w.say('P')
    await w.last('P').tool()
  })
  await w.next('P')
  await w.pass(30 * SEC)
  await y.quit()
  expect(w.log('P')).toEqual(['P→go@30'])
  await clean(w)
})

it('最近一条是官方答的，没有手选：回更早那条订阅，等它，不接着付费', async () => {
  const { w, y } = await restarted(async w => {
    await w.pick('P', 'official')
    await w.say('P')
    await w.last('P').ok()
    expect(w.last('P').line).toBe('pay')
    await w.pick('P', 'auto')
  })
  await w.say('P')
  await w.pass(30 * SEC)
  await y.quit()
  expect(w.log('P')).toEqual(['P→go@30'])
  await clean(w)
})

describe('压缩过的对话', () => {
  it('压缩后还没答过就重启：记录里没有回执了，照新对话选', async () => {
    const { w } = await restarted(w => w.compact('P'))
    await w.say('P')
    expect(w.log('P')).toEqual(['P→pay@0 付费'])
    await clean(w)
  })
  it('压缩后由另一家答过再重启：回压缩后用的那个', async () => {
    const { w, x } = await restarted(async w => {
      await w.compact('P')
      await w.settle('P', 'ol')
    })
    await w.say('P')
    await w.pass(30 * SEC)
    await x.quit()
    expect(w.log('P')).toEqual(['P→ol@30'])
    expect(await why(w, 'P')).toEqual(['retained'])
    await clean(w)
  })
  it('重启后第一件事就是压缩：要重读整段对话，也去原账号', async () => {
    const w = await world({ lines: { go: 1, ol: 1 }, left: { go: 10, ol: 90 } })
    open.push(w)
    await w.settle('P', 'go')
    await w.restart()
    await w.rpc({ kind: 'refresh' })
    w.zero()
    await w.aux('P', 'compaction', w.talk('P').history)
    expect(w.log('P'), '余额多的是 ol').toEqual(['P→go@0'])
    await clean(w)
  })
})

it('起标题、自动审查、时间线这些请求不会给对话记下账号', async () => {
  const w = await world({ lines: { go: 1, ol: 1 }, left: { go: 10, ol: 90 } })
  open.push(w)
  await w.settle('P', 'go')
  await w.restart()
  for (const purpose of ['session-title', 'timeline-report', 'auto-review']) {
    await w.aux('P', purpose)
    await w.last('P').ok()
  }
  expect((await w.panel('P')).preferredEndpoint).toBeUndefined()
  w.zero()
  await w.say('P')
  expect(w.log('P')).toEqual(['P→go@0'])
  await clean(w)
})

describe('后台小结：带着整段前文，去缓存所在的账号；没有空位就照旧', () => {
  /** P 由余额少的 go 答完；照平时的分法，新的活都去余额多的 ol。 */
  const start = async (lines: Parameters<typeof world>[0]['lines']) => {
    const w = await world({ lines, left: { go: 10, ol: 90 } })
    open.push(w)
    await w.settle('P', 'go')
    await w.rpc({ kind: 'refresh' })
    w.zero()
    return w
  }
  const report = (w: World) => w.aux('P', 'timeline-report', w.talk('P').history)
  it.each([['没有重启', false], ['重启后头一件事就是它', true]] as const)('%s：去原账号', async (_name, restart) => {
    const w = await start({ go: 2, ol: 2 })
    if (restart) { await w.restart(); await w.rpc({ kind: 'refresh' }); w.zero() }
    await report(w)
    expect(w.log()).toEqual(['P→go@0'])
    await w.last('P').ok()
    await w.say('P')
    expect(w.last('P').line).toBe('go')
    await clean(w)
  })
  it('不带前文的（上卷合并、改格式、起标题）照旧按平时的分法', async () => {
    const w = await start({ go: 2, ol: 2 })
    await w.aux('P', 'timeline-report')
    await w.last('P').ok()
    await w.aux('P', 'session-title')
    expect(w.log()).toEqual(['P→ol@0', 'P→ol@0'])
    await clean(w)
  })
  it('原账号满着：马上去别的账号，不等；都满着：马上放弃，不付费', async () => {
    const w = await start({ go: 1, ol: 2, pay: 2 })
    await w.hold('y', 'go')
    const n = w.posts.length
    await report(w)
    expect(w.log('P')).toEqual(['P→ol@0'])
    await w.hold('x', 'ol')
    const late = await report(w)
    expect([late.running, late.end, w.posts.length]).toEqual([false, 'error', n + 2])
    expect(w.paid()).toBe(0)
    await clean(w)
  })
})
