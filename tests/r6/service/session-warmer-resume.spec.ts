import { expect, it, vi } from 'vitest'
import type { LiveViewExt } from '../../../subscription/client-live-helpers.ts'
import type { LiveCommand } from '../../../subscription/contracts.ts'
import * as Flash from '../../../subscription/index.ts'
import { Lines } from '../../../subscription/lines.ts'
import { DEFAULT_WARM_INTERVAL_MS as interval } from '../../../subscription/session-warmer.ts'
import { settle } from '../clock.ts'
import { held, sse } from '../history/fixture.ts'
import { followup, hostFixture } from './host-fixture.ts'

it('保温发到一半让给追问，下一次从别的会话关掉再开，只续保最新一轮，回执各归原主', async () => {
  const main = 'warm-main', other = 'short-other'
  let attempts = 0
  const inputs = [8_000, 9_000, 120, 10_000]
  const host = await hostFixture(({ body }) => {
    const warm = 'max_tokens' in body && body.max_tokens === 1
    if (warm && ++attempts <= 2) return held(body.model, [{ delta: { role: 'assistant', content: '半' } }])
    return sse(body.model, [
      { delta: { role: 'assistant', content: warm ? '温' : '答复' } }, { delta: {}, finish: 'stop' },
    ], warm ? { prompt: 9_000, cached: 8_100, completion: 1 } : { prompt: inputs.shift()!, completion: 2 })
  })
  const acquire = vi.spyOn(Lines.prototype, 'acquire')
  try {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const { ctx } = host
    await ctx.plugin(Flash, { keepAwake: { platform: 'linux' } })
    const a = await host.create(main), b = await host.create(other)
    const view = (sessionId: string, command: LiveCommand = { kind: 'read' }) => ctx.typertGateway.invoke({
      peer: ctx.connection.browserPeer, namespace: 'smartFlashSimulation', method: 'request', args: { sessionId, command },
    }) as Promise<LiveViewExt>
    await view(main, { kind: 'pick', value: 'go' })
    await view(other, { kind: 'pick', value: 'ollama' })
    const inProgress = async (n: number) => {
      await vi.advanceTimersByTimeAsync(interval)
      await settle(() => attempts < n)
      expect((await view(main)).capacity.totalInFlight).toBe(1)
      const req = host.prepared.at(-1)!
      expect(req).toMatchObject({ sessionId: main, maxTokens: 1, signal: { aborted: false } })
      return req.signal!
    }

    await followup(a, '这是一段长上下文。'.repeat(500))
    const first = await inProgress(1)
    await followup(a, '接着讲第二段')
    expect(first.aborted).toBe(true)
    const continued = await view(main)
    expect(continued.capacity.totalInFlight).toBe(0)
    expect(continued.receipts).toMatchObject([{ input: 8_000 }, { input: 9_000, state: 'ok' }])
    const latest = host.requests.at(-1)!.body.messages

    const second = await inProgress(2)
    await view(other, { kind: 'setKeepWarm', on: false })
    await settle()
    expect(second.aborted).toBe(true)
    const off = await view(main)
    expect(off.capacity.totalInFlight).toBe(0)
    expect(off.keepWarm).toMatchObject({ on: false, warms: 0, skipped: { yield: 2 } })
    expect(off.keepWarm?.usage).toBeUndefined()
    await followup(b, '另一件事')
    await vi.advanceTimersByTimeAsync(interval)
    expect(attempts).toBe(2)

    await view(other, { kind: 'setKeepWarm', on: true })
    await vi.advanceTimersByTimeAsync(1)
    await settle(() => attempts < 3)
    const resumed = await view(main), elsewhere = await view(other)
    expect(resumed.keepWarm).toMatchObject({ on: true, here: true, sessions: 1, warms: 1, lastHit: 0.9,
      usage: { samples: 1, cacheSamples: 1, input: 9_000, cacheRead: 8_100, output: 1 } })
    expect(resumed.capacity.totalInFlight).toBe(0)
    expect(resumed.receipts).toEqual(continued.receipts)
    expect(resumed.projection.lastReceipt).toEqual(continued.projection.lastReceipt)
    expect(resumed.projection.auxiliary).toEqual(continued.projection.auxiliary)
    expect(elsewhere.keepWarm?.here).toBeUndefined()
    expect(elsewhere.projection.lastReceipt).toMatchObject({ route: 'ollama', state: 'ok', input: 120 })
    expect(host.requests.at(-1)!.body.messages).toEqual(latest)
    const warms = acquire.mock.calls.filter(c => c[3] === 'cache-warm')
    expect(warms).toHaveLength(3)
    for (const [id, , , , opts] of warms) {
      expect(id).toBe(main)
      expect(opts).toMatchObject({ subscriptionOnly: true, background: true })
    }

    await followup(a, '现在总结一下')
    const done = await view(main)
    expect(done.receipts.map(r => [r.route, r.state, r.input])).toEqual([8_000, 9_000, 10_000].map(n => ['go', 'ok', n]))
    expect(done.projection.lastReceipt).toMatchObject({ route: 'go', state: 'ok', input: 10_000 })
    expect(done.keepWarm?.usage).toEqual(resumed.keepWarm?.usage)
    expect(done.capacity.totalInFlight).toBe(0)
    expect((await view(other)).receipts).toEqual(elsewhere.receipts)
  } finally {
    acquire.mockRestore()
    vi.useRealTimers()
    await host.close()
  }
})
