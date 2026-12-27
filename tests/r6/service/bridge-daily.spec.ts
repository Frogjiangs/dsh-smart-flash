/** T3 每天走的路，台子见 bridge-daily-rig.ts。 */
import { describe, expect, it } from 'vitest'
import { stopwatch } from '../clock.ts'
import { WAIT } from '../../../subscription/lines.ts'
import { day, GO2, ok, paid, pollFake, refuse } from './bridge-daily-rig.ts'

describe('桥接器不动、只换插件：T3 的日常路径', { timeout: 60_000 }, () => {
  it('指定线路：只发一次，走指定的那条，做完把占用还回来', () => day('pick', (_r, c) => ok(c), {}, async e => {
    const picked = await e.route('ollama')
    expect(picked).toMatchObject({ mode: 'ollama', picked: { by: 't3' } })
    const { id } = await e.submitMain('pick')
    expect(await e.end(id)).toMatchObject({ state: 'completed' })
    expect(e.t3().map(w => w.route)).toEqual(['ollama'])
    const view = await e.route()
    e.note('route', view)
    expect(view).toMatchObject({ mode: 'ollama', lastReceipt: { route: 'ollama', state: 'ok' }, subscriptionRoutes: ['go', 'ollama'] })
    expect(view.meters.go).toMatchObject({ eligible: true })
    expect(view.accounts).toHaveLength(2)
    expect(await e.busy()).toBe(0)
  }))

  it('新开的工作会话跟着用户主会话的线路走，用户中途改线也跟', () => day('follow', (_r, c) => ok(c), {}, async e => {
    for (const [i, line] of (['go', 'ollama'] as const).entries()) {
      await e.panel(e.sid, { kind: 'pick', value: line })
      const { id } = await e.submitNew(`follow-${i}`)
      expect(await e.end(id)).toMatchObject({ state: 'completed' })
      expect(e.t3().at(-1)!.route).toBe(line)
    }
    expect(e.t3()).toHaveLength(2)
  }))

  it('都满着：T3 看得到在等名额，空出来自动接着发，只发一次', () => {
    const gate = Promise.withResolvers<void>()
    return day('full', async (r, c) => { if (r.isOwner) await gate.promise; return ok(c) }, { goLimit: 1, ollamaLimit: 1 }, async e => {
      WAIT.attendedMs = 20_000
      const own = [e.own('go', 'go'), e.own('ollama', 'ollama')]
      await expect.poll(() => e.wire.length, { timeout: 8_000 }).toBe(2)
      const { id } = await e.submitMain('full')
      await expect.poll(async () => (await e.route()).waiting?.reason, { timeout: 5_000 }).toBe('capacity')
      const seen = await e.job(id)
      e.note('waiting', { state: seen.state, message: seen.message, wait: (await e.route()).waiting })
      expect(e.t3()).toHaveLength(0)
      gate.resolve()
      expect(await e.end(id)).toMatchObject({ state: 'completed' })
      await Promise.all(own.map(o => o.done))
      expect(e.t3()).toHaveLength(1)
      expect(await e.busy()).toBe(0)
    })
  })

  it('一直满着：等到点说没有可用线路，一次都没发；同一笔不会再冒出来', () => {
    const gate = Promise.withResolvers<void>()
    return day('full-out', async (r, c) => { if (r.isOwner) await gate.promise; return ok(c) }, { goLimit: 1, ollamaLimit: 1, fakeClock: true }, async e => {
      const own = [e.own('go', 'go'), e.own('ollama', 'ollama')]
      await pollFake(() => e.wire.length, 2)
      const { id } = await e.submitMain('full-out')
      expect(await e.end(id)).toMatchObject({ state: 'failed', error: 'SMART_FLASH_LIVE_NO_ROUTE' })
      gate.resolve()
      await Promise.all(own.map(o => o.done))
      await e.agent.whenIdle()
      expect(e.t3()).toHaveLength(0)
      expect(await e.busy()).toBe(0)
    })
  })

  it('一直满着，另有一个账号欠费在歇：说的还是没有可用线路，不说成余额不足', () => {
    const gate = Promise.withResolvers<void>()
    return day('full-unpaid', async (r, c) => {
      if (r.auth === GO2) return refuse(402, 'Payment required')
      if (r.isOwner) await gate.promise
      return ok(c)
    }, { goLimit: 1, ollamaLimit: 1, extraGo2: { limit: 1 }, fakeClock: true }, async e => {
      const own = [e.own('go', 'go'), e.own('ollama', 'ollama')]
      await pollFake(() => e.wire.filter(w => w.auth !== GO2 && w.finishedAt === undefined).length, 2)
      // The user's next conversation finds the third account unpaid.
      const third = e.own('third', 'go')
      await pollFake(() => e.wire.some(w => w.auth === GO2 && w.status === 402), true)
      third.stop()
      const { id } = await e.submitMain('full-unpaid')
      expect(await e.end(id)).toMatchObject({ state: 'failed', error: 'SMART_FLASH_LIVE_NO_ROUTE' })
      gate.resolve()
      await Promise.all([...own, third].map(o => o.done))
      expect(e.t3()).toHaveLength(0)
    })
  })

  it('限流：T3 看得到在歇，到点自动再试，两次发送都在同一条订阅线路', () => day('rate', (r, c) =>
    r.index === 0 ? refuse(429, 'Too many requests', { 'retry-after': '2' }) : ok(c), { fakeClock: true }, async e => {
    WAIT.attendedMs = 20_000
    await e.route('go')
    const { id } = await e.submitMain('rate')
    await pollFake(async () => (await e.route()).waiting?.reason, 'rate_limited', 5_000)
    const seen = await e.job(id)
    e.note('waiting', { state: seen.state, message: seen.message, wait: (await e.route()).waiting })
    expect(await e.end(id)).toMatchObject({ state: 'completed' })
    expect(e.t3().map(w => w.route)).toEqual(['go', 'go'])
  }))

  it('额度全用完：发之前就说用完了，一次都不发', () => day('spent', (_r, c) => ok(c), { goExhausted: true, ollamaBalanceUsd: 0 }, async e => {
    const out = await e.submitMain('spent').then(async j => j.id ? e.end(j.id) : j, (err: Error) => ({ thrown: err.message, ...err }))
    e.note('spent', { out, health: await e.health(), meters: (await e.route()).meters })
    expect(JSON.stringify(out)).toContain('SUBSCRIPTION_EXHAUSTED')
    expect(e.wire).toHaveLength(0)
  }))

  it('要重新登录：说清是密钥的事；没有好线路时下一笔当场失败，不干等', () => day('login', () => refuse(401, 'Invalid API key'), {}, async e => {
    WAIT.attendedMs = 20_000
    const first = await e.end((await e.submitMain('login')).id)
    expect(first).toMatchObject({ state: 'failed', error: 'HTTP_401' })
    const sends = e.wire.length
    const took = stopwatch()
    const second = await e.end((await e.submitMain('login-2')).id)
    expect(second).toMatchObject({ state: 'failed', error: 'SMART_FLASH_LIVE_NO_ROUTE' })
    expect(took()).toBeLessThan(6_000)
    expect(e.wire).toHaveLength(sends)
    const view = await e.route()
    e.note('route', { meters: view.meters, accounts: view.accounts })
    expect(view.accounts.every((a: { usable: boolean }) => !a.usable)).toBe(true)
  }))

  it('中途停止：确认停下，占用还回来，不重发', () => day('stop', () => new Promise<Response>(() => {}), {}, async e => {
    const { id } = await e.submitMain('stop')
    await expect.poll(() => e.wire.length, { timeout: 8_000 }).toBe(1)
    expect(await e.busy()).toBe(1)
    await e.client.handle({ kind: 'cancel', id })
    expect(await e.end(id)).toMatchObject({ state: 'cancelled' })
    await expect.poll(() => e.busy(), { timeout: 5_000 }).toBe(0)
    expect(e.wire).toHaveLength(1)
  }))

  it('排队时停止：一次都没发，也不会再发', () => {
    const gate = Promise.withResolvers<void>()
    return day('stop-wait', async (r, c) => { if (r.isOwner) await gate.promise; return ok(c) }, { goLimit: 1, ollamaLimit: 1 }, async e => {
      WAIT.attendedMs = 20_000
      const own = [e.own('go', 'go'), e.own('ollama', 'ollama')]
      await expect.poll(() => e.wire.length, { timeout: 8_000 }).toBe(2)
      const { id } = await e.submitMain('stop-wait')
      await expect.poll(async () => (await e.route()).waiting?.reason, { timeout: 5_000 }).toBe('capacity')
      await e.client.handle({ kind: 'cancel', id })
      expect(await e.end(id)).toMatchObject({ state: 'cancelled' })
      gate.resolve()
      await Promise.all(own.map(o => o.done))
      await e.agent.whenIdle()
      expect(e.t3()).toHaveLength(0)
      expect(await e.busy()).toBe(0)
    })
  })

  it('主会话选了官方：T3 在主会话里的一轮不付费，走订阅', () => day('official-main', (_r, c) => ok(c), { official: true }, async e => {
    await e.panel(e.sid, { kind: 'pick', value: 'deepseek-api' })
    const view = await e.route()
    e.note('route', { mode: view.mode, official: view.officialBalanceEnabled, routes: view.subscriptionRoutes })
    expect(view).toMatchObject({ mode: 'deepseek-api', officialBalanceEnabled: true })
    expect(await e.end((await e.submitMain('official-main')).id)).toMatchObject({ state: 'completed' })
    expect(e.t3()).toHaveLength(1)
    expect(paid(e)).toBe(0)
  }))

  it('主会话选了官方：T3 新开的工作会话', () => day('official-new', (_r, c) => ok(c), { official: true }, async e => {
    await e.panel(e.sid, { kind: 'pick', value: 'deepseek-api' })
    expect(await e.end((await e.submitNew('official-new')).id)).toMatchObject({ state: 'completed' })
    e.note('paid', paid(e))
    expect(e.t3()).toHaveLength(1)
  }))
})
