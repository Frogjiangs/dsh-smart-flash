/** atk032 · Claude 席 · 面板先等窗口最多 2 秒（index.ts waitAtMost）：DSH 的模型列表迟迟不回时，关开关、停止、卸载、订阅请求各会怎样。
 * 真实 DSH 里 resolveModel 第一次要等账号的 /models 列表；这里用替身把它挂住。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../../clock.ts'
import { closeOpenHosts, holdMessagesSse, makeAccountHost, settle, type CountingDouble } from './harness.ts'

afterEach(closeOpenHosts)

const ms = async (work: Promise<unknown>) => { const took = stopwatch(); await work.catch(() => {}); return Math.round(took()) }
async function hungHost(officialOnly = false) {
  const h = await makeAccountHost()
  await h.waitAccount()
  await h.enableOfficial(officialOnly)
  await h.waitOfficialReady()
  const double = h.double as CountingDouble
  let free!: () => void
  double.hang = new Promise<void>(r => { free = r })
  // A settings change in DSH: the cached windows are out of date, the next look-up asks the account line again.
  h.host.ctx.emit('credentials/reference-updated', 'TEST_ONLY' as never)
  const before = double.resolveSignals.length
  return { h, double, free, waiting: () => double.resolveSignals.slice(before) }
}

describe('账号的模型列表一直不回', () => {
  it('关官方：当场生效（不等那 2 秒）；面板的回答最多晚 2 秒', async () => {
    const { h, free } = await hungHost()
    const v = h.host.ctx.get('smartFlashSubscriptions')!.view(h.sid)
    const plan = { ...v.endpointPlan, endpoints: v.endpointPlan.endpoints.map(e => e.route === 'deepseek-api' ? { ...e, enabled: false } : e) }
    const took = stopwatch()
    void plan
    /* 0.3.5: 只有 setOfficial 能动官方开关 */ const reply = h.invoke({ kind: 'setOfficial', on: false })
    while (h.service().officialBalanceEnabled() && took() < 3000) await new Promise(r => setTimeout(r, 5))
    const offAt = Math.round(took())
    await reply
    const repliedAt = Math.round(took())
    console.log('[claude][off-while-hung]', JSON.stringify({ offAt, repliedAt }))
    free()
    expect(offAt).toBeLessThan(300)
    expect(repliedAt).toBeLessThan(2600)
  })

  it('打开官方：宿主当场就算开着，面板却要等满 2 秒才回答；这 2 秒里面板的开关是锁着的（panel-switch.spec 的「反悔」）', async () => {
    const h = await makeAccountHost()
    await h.waitAccount()
    const double = h.double as CountingDouble
    double.hang = new Promise(() => {})
    const took = stopwatch()
    const reply = h.enableOfficial(false)
    while (!h.service().officialBalanceEnabled() && took() < 3000) await new Promise(r => setTimeout(r, 5))
    const onAt = Math.round(took())
    await reply
    const repliedAt = Math.round(took())
    console.log('[claude][on-while-hung]', JSON.stringify({ onAt, repliedAt }))
    expect(onAt).toBeLessThan(300)
    expect(repliedAt).toBeLessThan(2600)
  })

  it('开着官方时：订阅有空位的请求不该被账号的模型列表拖住', async () => {
    const { h, free } = await hungHost()
    const t = performance.now()
    let done: number | undefined
    const sending = h.send({ timeoutMs: 3000 }).then(r => { done = Math.round(performance.now() - t); return r })
    await new Promise(r => setTimeout(r, 1500))
    const at1500 = { done: done ?? null, subscriptionSends: h.host.requests.length }
    free()
    const r = await sending
    console.log('[claude][sub-blocked]', JSON.stringify({ at1500, done, last: (r.last as never as { reason?: unknown })?.reason }))
    expect(h.counters.messages).toBe(0)
    expect(at1500.subscriptionSends, '1.5 秒时订阅请求应该已经发出').toBe(1)
  })

  // 订阅开着时请求不再等官方的模型列表（F5），只有「只开官方」还要等它：停止就打在这里。
  it('只开官方、等官方模型列表的时候用户点停止：马上停，0 发', async () => {
    const { h, free } = await hungHost(true)
    const took = await ms(h.send({ timeoutMs: 100 }))
    free()
    await settle()
    console.log('[claude][stop-while-hung]', took)
    expect(took).toBeLessThan(600)
    expect(h.counters.messages + h.host.requests.length).toBe(0)
  })

  it('等的时候卸载插件：卸载不等它；等待要跟着卸载一起结束，不留到 2 秒', async () => {
    const { h, waiting, free } = await hungHost()
    const services = h.host.ctx.get('smartFlashSubscriptions')
    expect(services).toBeDefined()
    const reading = h.invoke().then(() => 'answered', e => 'refused: ' + String((e as Error).message).slice(0, 80))
    await vi.waitFor(() => expect(waiting().length).toBeGreaterThan(0))
    const took = stopwatch()
    const unload = ms(h.unloadFlash())
    const abortedAt = new Promise<number>(resolve => {
      const look = () => {
        if (waiting().every(s => s?.aborted)) return resolve(Math.round(took()))
        if (took() > 4000) return resolve(Infinity)
        setTimeout(look, 10)
      }
      look()
    })
    const out = { unloadMs: await unload, waitEndedMs: await abortedAt, panel: await reading }
    console.log('[claude][unload-while-hung]', JSON.stringify(out))
    free()
    expect(h.counters.messages).toBe(0)
    expect(out.unloadMs, '卸载本身').toBeLessThan(1000)
    expect(out.waitEndedMs, '卸载后那次等待（和它挂着的模型列表查询）').toBeLessThan(500)
  })

  it('卸载后 Smart Flash 自己的定时器全部收掉（官方在答、有请求排队、保温开着、面板在等窗口）', async () => {
    // Every timer whose creation stack is in subscription/ or src/, until it fires or is cleared.
    const open = new Map<unknown, string>()
    const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout, every: globalThis.setInterval, stop: globalThis.clearInterval }
    const from = () => {
      const at = (new Error().stack ?? '').split('\n').slice(3).find(l => /[\\/](subscription|src)[\\/][a-z-]+\.(ts|mjs)/.test(l) && !l.includes('node_modules'))
      return at === undefined ? undefined : at.replace(/^.*[\\/](subscription|src)[\\/]/, '$1/').replace(/\)$/, '')
    }
    vi.stubGlobal('setTimeout', ((fn: (...a: unknown[]) => void, t?: number, ...rest: unknown[]) => {
      const where = from()
      const id = real.set((...a: unknown[]) => { open.delete(id); fn(...a) }, t, ...rest)
      if (where !== undefined) open.set(id, `${where} (${t} ms)`)
      return id
    }) as never)
    vi.stubGlobal('clearTimeout', ((id: never) => { open.delete(id); real.clear(id) }) as never)
    vi.stubGlobal('setInterval', ((fn: () => void, t?: number) => {
      const where = from()
      const id = real.every(fn, t)
      if (where !== undefined) open.set(id, `${where} (every ${t} ms)`)
      return id
    }) as never)
    vi.stubGlobal('clearInterval', ((id: never) => { open.delete(id); real.stop(id) }) as never)

    const h = await makeAccountHost({ messagesReply: () => holdMessagesSse('HOLD') })
    await h.waitAccount()
    await h.invoke({ kind: 'setLimitMode', groupId: 'deepseek-api-main', mode: 'fixed', limit: 1 })
    await h.enableOfficial(true)
    await h.waitOfficialReady()
    const answering = h.send({ timeoutMs: 8000 })
    await vi.waitFor(() => expect(h.counters.messages).toBe(1))
    await h.host.create('queued')
    const queued = h.send({ sessionId: 'queued', timeoutMs: 8000 })
    await vi.waitFor(async () => expect((await h.invoke({ kind: 'read' }, 'queued')).projection?.waiting).toBeDefined())
    const double = h.double as CountingDouble
    double.hang = new Promise(() => {})
    h.host.ctx.emit('credentials/reference-updated', 'TEST_ONLY' as never)
    const reading = h.invoke().catch(() => undefined)
    await settle()
    const before = [...open.values()]
    await h.unloadFlash()
    await settle()
    const left = [...open.values()]
    const ends = await Promise.all([answering, queued])
    await reading
    await new Promise(r => real.set(r, 100))
    const late = [...open.values()]
    console.log('[claude][timers]', JSON.stringify({ before, left, late, ends: ends.map(e => (e.last as never as { reason?: { kind?: string } })?.reason?.kind) }))
    expect(h.counters.messages).toBe(1)
    expect(late, '2 秒后').toEqual([])
    expect(left, '卸载当场').toEqual([])
  })
})
