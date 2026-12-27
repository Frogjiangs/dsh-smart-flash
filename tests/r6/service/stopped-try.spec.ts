/** 账号停住了（密钥无效、没权限、找不到模型），我们叫他“改好后再发一次”：他再发，就真的去试一次。
 * 来自真窗席 a2-51：服务商的 401 只抖了 24 秒，他 12 分钟里发 8 句，句句当场报“密钥无效”，一次都没去试，直到点了刷新。
 * 真实插件入口、本地假上游、模拟时钟。 */
import { afterEach, describe, expect, it } from 'vitest'
import { MIN, SEC, world, type Post, type World } from './seat-decision-rig.ts'

let w: World | undefined
afterEach(async () => { await w?.close(); w = undefined })
const clean = async (w: World) => expect(await w.afterStop(), '停止后没有再发，占用和排队归零').toEqual([])
const STOPS = [[401, '密钥无效'], [403, '没权限'], [404, '找不到模型']] as const

/** me 的账号是 Go，他发的一句刚被 `status` 拒绝，停住了。从现在起重新记账。 */
async function stopped(status = 401) {
  w = await world({ lines: { go: 2 } })
  await w.settle('me', 'go')
  const job = await w.say('me')
  await w.last('me').refuse(status)
  expect(job.end).toBe('error')
  w.zero()
  return { w, job }
}
const goRow = async (w: World) => (await w.panel('me')).endpoints.find(e => e.route === 'go')

describe('他再发一句', () => {
  it('401 只抖了 24 秒：再发就成，不用点刷新；任务也跟着能用了', async () => {
    const { w } = await stopped()
    await w.pass(24 * SEC)
    const again = await w.say('me')
    expect(w.log()).toEqual(['me→go@24'])
    await w.last('me').ok()
    expect(again.end).toBe('stop')
    expect(await goRow(w)).toMatchObject({ state: 'ready' })
    w.child('sub', 'me')
    await w.auto('sub', 'agent-message')
    expect(w.last('sub').line).toBe('go')
    await clean(w)
  })

  it.each(STOPS)('真的坏了（%i %s）：每句只多一次请求，话和第一次一样，照旧停着', async (status, word) => {
    const { w, job } = await stopped(status)
    expect(job.text).toContain(word)
    for (let n = 1; n <= 8; n++) {
      await w.pass(90 * SEC)
      const again = await w.say('me')
      expect(w.posts.length).toBe(n)
      await w.last('me').refuse(status)
      expect([again.end, again.text]).toEqual(['error', job.text])
      expect(await goRow(w)).toMatchObject({ state: 'cooldown', reason: expect.stringContaining(word) })
    }
    await w.pass(10 * MIN)
    expect(w.posts.length).toBe(8)
    await clean(w)
  })

  it('两个账号都停住：一句只试一个，先试他自己的那个', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('me', 'ol')
    await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').refuse(401)
    w.zero()
    const again = await w.say('me')
    await w.last('me').refuse(401)
    expect(again.end).toBe('error')
    expect(w.log()).toEqual(['me→ol@0'])
    await clean(w)
  })

  it('还有别的账号能用：不去碰停住的', async () => {
    w = await world({ lines: { go: 1, ol: 1 } })
    await w.settle('me', 'go')
    await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').ok()
    w.zero()
    for (const who of ['me', 'new']) {
      await w.say(who)
      await w.last(who).ok()
    }
    expect(w.log()).toEqual(['me→ol@0', 'new→ol@0'])
    await clean(w)
  })

  it('试的时候他按停止：不再发，那条照旧停着', async () => {
    const { w } = await stopped()
    const again = await w.say('me')
    await again.stop()
    expect(again.end).toBe('aborted')
    expect(await goRow(w)).toMatchObject({ state: 'cooldown' })
    await w.pass(5 * MIN)
    expect(w.posts.length).toBe(1)
    await clean(w)
  })

  it('试到的是别的毛病，就照别的毛病办：503 歇一下再来；连不上就说网断了', async () => {
    const { w } = await stopped()
    const again = await w.say('me')
    await w.last('me').refuse(503)
    expect(again.running).toBe(true)
    await w.pass(5 * SEC)
    await w.last('me').ok()
    expect(again.end).toBe('stop')

    await w.say('me')
    await w.last('me').refuse(401)
    const offline = await w.say('me')
    for (let i = 0; i < 30 && offline.running; i++) {
      if (w.last('me').open) await w.last('me').drop()
      await w.pass(SEC)
    }
    expect(offline.text).toMatch(/^连不上服务商，可能是网络断了/)
    await clean(w)
  })
})

describe('不是他新发的，一次都不多敲', () => {
  it('子任务、目标、T3、工具后的下一步、起标题、压缩；他那句正在试的时候也一样', async () => {
    w = await world({ lines: { go: 3 } })
    await w.settle('me', 'go')
    await w.settle('long', 'go')
    await w.say('long')
    await w.last('long').tool()
    await w.say('me')
    await w.last('me').refuse(401)
    w.child('sub', 'me')
    w.t3('t3-a')
    w.zero()
    const others = async () => {
      const jobs = [await w!.auto('sub', 'agent-message'), await w!.auto('aim'), await w!.auto('t3-a', 'agent-message'), await w!.next('long'),
        await w!.aux('me'), await w!.aux('me', 'compaction')]
      expect(jobs.map(j => j.end)).toEqual(jobs.map(() => 'error'))
    }
    await others()
    expect(w.log()).toEqual([])
    await w.say('me')
    await others()
    expect(w.log()).toEqual(['me→go@0'])
    await clean(w)
  })

  it('答到一半断开，DSH 自己重做的那一步：不去试', async () => {
    w = await world({ lines: { go: 2 } })
    await w.settle('me', 'go')
    await w.say('me')
    await w.say('other')
    await w.last('me').part()
    await w.last('me').cut()
    await w.last('other').refuse(401)
    w.zero()
    const redo = await w.redo('me')
    expect(redo.end).toBe('error')
    expect(w.log()).toEqual([])
    await clean(w)
  })
})

describe('钱', () => {
  it('官方自己也停住了：只试订阅，官方一笔不发', async () => {
    w = await world({ lines: { go: 1, pay: 1 } })
    await w.settle('me', 'go')
    await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').refuse(401)
    w.zero()
    for (let n = 1; n <= 3; n++) {
      const again = await w.say('me')
      await w.last('me').refuse(401)
      expect(again.end).toBe('error')
    }
    expect(w.log()).toEqual(['me→go@0', 'me→go@0', 'me→go@0'])
    await clean(w)
  })
  it('停住的那条没有空位了：当场说，不等，也不去官方', async () => {
    w = await world({ lines: { go: 2, pay: 1 } })
    await w.settle('me', 'go')
    await w.hold('long', 'go')
    await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').refuse(401)
    w.zero()
    await w.say('me')
    const second = await w.say('me2')
    expect(second.end).toBe('error')
    expect(w.log()).toEqual(['me→go@0'])
    await clean(w)
  })
  it('手选了 Go、官方开着：试一次 Go，不行就说，不付费', async () => {
    w = await world({ lines: { go: 1, pay: 1 } })
    await w.settle('me', 'go')
    await w.pick('me', 'go')
    await w.say('me')
    await w.last('me').refuse(401)
    w.zero()
    const again = await w.say('me')
    await w.last('me').refuse(401)
    expect(again.end).toBe('error')
    expect(w.log()).toEqual(['me→go@0'])
    await clean(w)
  })
  it('欠费的照旧：再发也不去敲', async () => {
    const { w } = await stopped(402)
    expect((await w.say('me')).end).toBe('error')
    expect(w.posts).toEqual([])
    await clean(w)
  })
})

/** 0.4.41 只在一条能接的都没有时才去试。官方开着就总有一条能接：密钥早好了，他还是一句一笔钱，直到自己去点刷新。 */
describe('官方开着，订阅停住了', () => {
  /** me 的账号是 Go，刚被 `status` 拒绝，那一句已经改走官方答完。从现在起重新记账。 */
  async function paying(status = 401, lines: Parameters<typeof world>[0]['lines'] = { go: 2, pay: 2 }) {
    w = await world({ lines })
    await w.settle('me', 'go')
    await w.say('me')
    await w.last('me').refuse(status)
    return w
  }
  const answered = async (status = 401, lines?: Parameters<typeof world>[0]['lines']) => {
    const w = await paying(status, lines)
    await w.last('me').ok()
    w.zero()
    return w
  }

  it('401 只抖了 24 秒：接着发 5 句，一笔官方都没有，任务也回到订阅', async () => {
    const w = await answered()
    await w.pass(24 * SEC)
    for (let n = 1; n <= 5; n++) {
      await w.say('me')
      await w.last('me').ok()
    }
    w.child('sub', 'me')
    await w.auto('sub', 'agent-message')
    await w.last('sub').ok()
    expect(w.log()).toEqual([...Array(5).fill('me→go@24'), 'sub→go@24'])
    expect(await goRow(w)).toMatchObject({ state: 'ready' })
    await clean(w)
  })

  it.each(STOPS)('真的坏了（%i %s）：5 句还是 5 笔官方，每句先敲一次订阅，被拒的那一刻就转官方，话和面板跟第一次一样', async (status, word) => {
    const w = await paying(status)
    /** 他看得到的：对话里的字、面板上这条线的样子、最近两条记录、有没有在排队。 */
    const seen = async () => {
      const view = await w.panel('me'), job = w.jobs.findLast(j => j.who === 'me')!, go = view.endpoints.find(e => e.route === 'go')!
      return { said: job.said, end: job.end, text: job.text, state: go.state, reason: go.reason, pick: view.pick, message: view.message, waiting: w.waiting('me'),
        rows: view.receipts.slice(-2).map(r => [r.route, r.state, r.refusal, r.routeReason]) }
    }
    const during = await seen()
    await w.last('me').ok()
    const first = await seen()
    expect(first).toMatchObject({ said: 'answer', end: 'stop', state: 'cooldown', reason: expect.stringContaining(word) })
    w.zero()
    for (let n = 1; n <= 5; n++) {
      await w.pass(90 * SEC)
      await w.say('me')
      await w.pass(300)
      const at = w.now()
      await w.last('me').refuse(status)
      expect([w.last('me').line, w.last('me').ms - at]).toEqual(['pay', 0])
      expect(await seen()).toEqual(during)
      await w.last('me').ok()
      expect(await seen()).toEqual(first)
      expect([w.posts.length, w.paid()]).toEqual([2 * n, n])
    }
    expect(w.posts.map(p => p.line)).toEqual(Array(5).fill(['go', 'pay']).flat())
    await clean(w)
  })

  it('手选了官方：5 句 5 笔，一次都不敲订阅', async () => {
    const w = await answered()
    await w.pick('me', 'official')
    for (let n = 1; n <= 5; n++) {
      await w.say('me')
      await w.last('me').ok()
    }
    expect(w.log()).toEqual(Array(5).fill('me→pay@0 付费'))
    await clean(w)
  })

  it.each([
    ['满着', undefined],
    ['在歇', (p: Post) => p.refuse(429, { after: 3_600 })],
    ['用完了', (p: Post) => p.refuse(429, { quota: true, after: 3_600 })],
    ['欠费', (p: Post) => p.refuse(402)],
  ] as const)('另一条订阅没停住，只是%s：照旧直接走官方，不敲停住的', async (_, then) => {
    w = await world({ lines: { go: 1, ol: 1, pay: 3 } })
    await w.settle('me', 'go')
    const other = await w.hold('long', 'ol')
    await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').ok()
    if (then) {
      await then(other)
      await other.job!.stop()
    }
    w.zero()
    for (let n = 1; n <= 2; n++) {
      await w.say('me')
      await w.last('me').ok()
    }
    expect(w.log()).toEqual(['me→pay@0 付费', 'me→pay@0 付费'])
    await clean(w)
  })

  it('不是他新发的（子任务、目标、T3、工具后的下一步、起标题、压缩）：不多敲订阅，且 T3 绝不溢向官方（INV-04.3）', async () => {
    w = await world({ lines: { go: 3, pay: 9 } })
    await w.settle('me', 'go')
    await w.settle('long', 'go')
    await w.say('long')
    await w.last('long').tool()
    await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').ok()
    w.child('sub', 'me')
    w.t3('t3-a')
    w.zero()
    await w.auto('sub', 'agent-message')
    await w.auto('aim')
    const t3Job = await w.auto('t3-a', 'agent-message')
    await w.next('long')
    expect(t3Job.end).toBe('error')
    for (const purpose of ['session-title', 'compaction']) expect((await w.aux('me', purpose)).end).toBe('error')
    expect(w.log()).toEqual(['sub→pay@0 付费', 'aim→pay@0 付费', 'long→pay@0 付费'])
    await clean(w)
  })

  it('试过、付过的那一步断在半路，DSH 重做：不再敲，也不再付', async () => {
    const w = await answered()
    await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').part()
    await w.last('me').cut()
    const redo = await w.redo('me')
    expect(redo.end).toBe('error')
    expect(w.log()).toEqual(['me→go@0', 'me→pay@0 付费'])
    await clean(w)
  })

  it('试的时候他按停止：官方一笔不发，那条照旧停着', async () => {
    const w = await answered()
    const again = await w.say('me')
    await again.stop()
    await w.pass(5 * MIN)
    expect([again.end, w.log()]).toEqual(['aborted', ['me→go@0']])
    expect(await goRow(w)).toMatchObject({ state: 'cooldown' })
    await clean(w)
  })

  it.each([['连不上', false], ['一直不回话', true]] as const)('试的时候%s：和好账号碰到时走得一样，官方最多一笔', async (_, silent) => {
    const run = async (stop: boolean) => {
      w = await world({ lines: { go: 2, pay: 2 }, watchdogs: true })
      await w.settle('me', 'go')
      if (stop) {
        await w.say('me')
        await w.last('me').refuse(401)
        await w.last('me').ok()
      }
      w.zero()
      const job = await w.say('me')
      if (!silent) await w.last('me').drop()
      for (let i = 0; i < 120 && !w.last('me').paid; i++) await w.pass(SEC)
      await w.last('me').ok()
      const out = { end: job.end, log: w.log() }
      await clean(w)
      await w.close()
      return out
    }
    const well = await run(false), stopped = await run(true)
    expect(stopped).toEqual(well)
    expect(stopped.log.filter(l => l.endsWith('付费')).length).toBe(1)
    expect(stopped.log[0]).toBe('me→go@0')
  })

  it('两条订阅都停住：一句只试他自己的那条，再付一次', async () => {
    w = await world({ lines: { go: 1, ol: 1, pay: 1 } })
    await w.settle('me', 'ol')
    await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').refuse(401)
    await w.last('me').ok()
    w.zero()
    await w.say('me')
    await w.last('me').refuse(401)
    await w.last('me').ok()
    expect(w.log()).toEqual(['me→ol@0', 'me→pay@0 付费'])
    await clean(w)
  })

  it('欠费的订阅：照旧直接走官方，不去敲', async () => {
    const w = await answered(402)
    for (let n = 1; n <= 2; n++) {
      await w.say('me')
      await w.last('me').ok()
    }
    expect(w.log()).toEqual(['me→pay@0 付费', 'me→pay@0 付费'])
    await clean(w)
  })
})
