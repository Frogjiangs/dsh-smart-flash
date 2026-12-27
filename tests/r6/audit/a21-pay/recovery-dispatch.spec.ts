/** A21-PAY · Rule C (ASSIGN C3):
 *  After line recovery, limit increase, rate-limit expiry, quota reset, or 404 recovery:
 *  - With push notification (`onLinesChanged` / `onCapacity`): queued T3 tasks fill new slots within <= 1,000 ms!
 *  - Without push notification (legacy Flash): queued T3 tasks still fill new slots within <= 10,000 ms!
 *  - Zero duplicates, zero dropped tasks, zero payg hits. */
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { bootJoint, textReply } from './helpers.ts'
import { RememberedClient } from '../../../../../harness-bridge/src/remembered-client.ts'
import * as Bridge from '../../../../../harness-bridge/src/live-index.ts'
import { createDesktopHost } from '../../../../../harness-bridge/src/desktop.ts'
import { createLiveDesktopPort } from '../../../../../harness-bridge/src/live-desktop.ts'
import { enrollDevice } from '../../../../../harness-bridge/src/remembered-device.ts'
import { JobStore } from '../../../../../harness-bridge/src/store.ts'
import { hostFixture, type WireCall } from '../../service/host-fixture.ts'

function assertNoDupNoDrop(
  tags: string[],
  subs: Array<Record<string, any>>,
  res: { done: Map<string, Record<string, any>>; pending: string[] },
  wire: Array<{ tag?: string; status?: number }>,
) {
  expect(res.pending, 'no dropped/hanging tasks').toEqual([])
  expect(res.done.size).toBe(tags.length)
  for (let i = 0; i < tags.length; i++) {
    const tag = tags[i]!
    const j = res.done.get(subs[i]!.id)
    expect(j?.state, `job ${tag} state`).toBe('completed')
    expect(j?.result, `job ${tag} exact answer`).toBe(`ANS:${tag}`)
    expect(wire.filter(w => w.tag === tag && w.status === 200), `${tag} must run once (no duplicates)`).toHaveLength(1)
  }
}

const FAKE_CLOCK = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] as ('setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'Date' | 'performance')[] }
const realSetTimeout = globalThis.setTimeout
const ioYield = (ms = 2) => new Promise<void>(r => { realSetTimeout(r, ms) })
async function waitUntil(check: () => boolean | Promise<boolean>, maxMs: number, stepMs = 50): Promise<number> {
  const t0 = Date.now()
  await ioYield(2)
  while (!(await check()) && Date.now() - t0 < maxMs) {
    await vi.advanceTimersByTimeAsync(stepMs)
    await ioYield(2)
  }
  return Date.now() - t0
}
async function drive<T>(work: Promise<T>, maxMs = 30_000, stepMs = 200): Promise<T> {
  let done = false
  const p = work.finally(() => { done = true })
  await ioYield(5)
  let advanced = 0
  while (!done && advanced < maxMs) {
    await vi.advanceTimersByTimeAsync(stepMs)
    advanced += stepMs
    await ioYield(2)
  }
  return await p
}
async function pauseRoute429Fake(env: Awaited<ReturnType<typeof bootJoint>>, sid: string, route: 'go' | 'ollama', probeName: string) {
  const probeSid = `${sid}-probe-${probeName}`
  await env.host.create(probeSid)
  env.svc().pick(probeSid, route)
  const ac = new AbortController()
  const call = await env.host.ctx.llm.prepareCall({ provider: 'smart-flash-live', model: 'flash-1214', maxTokens: 16 })
  const run = (async () => {
    for await (const _e of call.stream({
      ...call.config, sessionId: probeSid as any, signal: ac.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: `PROBE:${probeName}` }] }],
    })) { /* consume */ }
  })().catch(() => {})
  await waitUntil(() => env.svc().view(sid).endpoints.find((e: any) => e.route === route)?.checkState === 'cooldown', 5_000, 20)
  expect(env.svc().view(sid).endpoints.find((e: any) => e.route === route)?.checkState).toBe('cooldown')
  ac.abort()
  await run
}

describe('A21-PAY · Rule C (Fast <= 1s recovery/limit dispatch + <= 10s legacy fallback)', () => {
  beforeEach(() => { vi.useFakeTimers(FAKE_CLOCK) })
  afterEach(() => { vi.useRealTimers() })

  it('C1 · 上限调高/启用后（0→5），排队任务 1 秒内补上到满并发 4，不重复不丢', async () => {
    const sid = 'a21-rec-limit'
    let go429 = true
    let holdWave = true
    const releaseWave = Promise.withResolvers<void>()
    const env = await bootJoint(sid, async (rec, { body }) => {
      if (rec.route === 'go' && go429) {
        return Response.json({ error: { message: 'rate limited' } }, { status: 429, headers: { 'retry-after': '30' } })
      }
      if (rec.isT3Work) {
        if (holdWave) await releaseWave.promise
        else await new Promise(r => setTimeout(r, 40))
      }
      return textReply(body.model, `ANS:${rec.tag}`)
    }, { goLimit: 1, ollamaLimit: 1, optInPayg: false })

    try {
      // Verify push hook contract exists on Flash service.
      const svc = env.svc()
      expect(typeof svc.onLinesChanged, 'Flash service should expose optional onLinesChanged(cb) for <=1s dispatch').toBe('function')
      let pushCount = 0
      const unsub = typeof svc.onLinesChanged === 'function' ? svc.onLinesChanged(() => { pushCount++ }) : () => {}

      // Pause Go (30s) and disable Ollama so Flash has 0 active leases and Bridge degrades to max=1 (1 waiting in Flash, 5 queued in Bridge).
      await pauseRoute429Fake(env, sid, 'go', 'lim-go')
      const planRead = (await env.panel(sid, { kind: 'read' })).endpointPlan
      const disabledPlan = structuredClone(planRead)
      disabledPlan.endpoints.find((e: any) => e.id === 'ollama-1').enabled = false
      const afterDisable = await env.panel(sid, { kind: 'saveEndpoints', plan: disabledPlan })
      expect(env.svc().project(sid).lines ?? 0).toBe(0)

      // Submit 6 tasks: 1 enters Flash waiter (0 active leases!), 5 stay queued in Bridge.
      const tags = Array.from({ length: 6 }, (_, i) => `T3W:lim-${i}`)
      const subs = await Promise.all(tags.map(t => env.submitNew(t, t)))
      await vi.advanceTimersByTimeAsync(300)
      await ioYield(5)
      expect(env.inFlightWork).toBe(0)
      expect(env.t3NonSubCalls()).toHaveLength(0)

      // User enables Ollama and raises its limit to 5 (total usable 0 -> 5 -> Bridge max = 4).
      const enabledPlan = structuredClone(afterDisable.endpointPlan)
      enabledPlan.groups.find((g: any) => g.id === 'ollama-main').limit = 5
      const olEp = enabledPlan.endpoints.find((e: any) => e.id === 'ollama-1')
      olEp.enabled = true
      olEp.limit = 5
      const t0 = Date.now()
      await env.panel(sid, { kind: 'saveEndpoints', plan: enabledPlan })
      // 0.3.0: no quota check gates a line, so the save alone makes Ollama usable. A ↻ refresh here would also lift
      // Go's 30 s rate-limit rest (lines.ts refresh() clears every rest), which is not this scenario: Go stays limited.
      expect(env.svc().project(sid).lines).toBe(5)

      await waitUntil(() => env.inFlightWork === 4, 1_000, 25)
      expect(env.inFlightWork).toBe(4)
      const rampMs = Date.now() - t0
      expect(rampMs, `limit raise/enable must dispatch queued tasks within <= 1000 ms (actual ${rampMs} ms)`).toBeLessThanOrEqual(1_000)
      expect(pushCount, 'onLinesChanged must fire on limit change').toBeGreaterThan(0)

      go429 = false
      holdWave = false
      releaseWave.resolve()
      const res = await drive(env.waitAll(subs.map(s => s.id), 25_000))
      assertNoDupNoDrop(tags, subs, res, env.wire)
      expect(env.t3NonSubCalls()).toHaveLength(0)

      // Verify unsubscribe stops further callbacks.
      const beforeUnsub = pushCount
      unsub()
      await env.panel(sid, { kind: 'setLimitMode', groupId: 'ollama-main', mode: 'fixed', limit: 3 })
      expect(pushCount, 'unsubscribed listener must stop firing').toBe(beforeUnsub)
    } finally {
      vi.useRealTimers()
      holdWave = false
      releaseWave.resolve()
      await env.close()
    }
  }, 45_000)

  it('C2 · 限流到期后，排队任务在恢复 1 秒内补上到满并发，不重复不丢', async () => {
    const sid = 'a21-rec-429'
    let subsPaused = true
    let holdRecovered = true
    const releaseRecovered = Promise.withResolvers<void>()
    const env = await bootJoint(sid, async (rec, { body }) => {
      if (subsPaused && rec.billing === 'subscription') {
        return Response.json({ error: { message: 'rate limited' } }, { status: 429, headers: { 'retry-after': '2' } })
      }
      if (rec.isT3Work) {
        if (holdRecovered) await releaseRecovered.promise
        else await new Promise(r => setTimeout(r, 40))
      }
      return textReply(body.model, `ANS:${rec.tag}`)
    }, { goLimit: 2, ollamaLimit: 3, optInPayg: false })

    try {
      await Promise.all([
        pauseRoute429Fake(env, sid, 'go', 'c2-go'),
        pauseRoute429Fake(env, sid, 'ollama', 'c2-ol'),
      ])
      expect((await env.health()).parallel?.max).toBe(1)

      const tags = Array.from({ length: 6 }, (_, i) => `T3W:rl-${i}`)
      const subs = await Promise.all(tags.map(t => env.submitNew(t, t)))
      await vi.advanceTimersByTimeAsync(300)
      await ioYield(5)
      expect(env.t3NonSubCalls()).toHaveLength(0)

      subsPaused = false
      await waitUntil(() => env.svc().project(sid).lines === 5, 12_000, 100)
      expect(env.svc().project(sid).lines).toBe(5)
      const rampMs = await waitUntil(() => env.inFlightWork === 4, 1_000, 25)
      expect(env.inFlightWork).toBe(4)
      expect(rampMs, `after 429 cooldown recovery, queued tasks must ramp to 4 within <= 1000 ms (actual ${rampMs} ms)`).toBeLessThanOrEqual(1_000)

      holdRecovered = false
      releaseRecovered.resolve()
      const res = await drive(env.waitAll(subs.map(s => s.id), 25_000))
      assertNoDupNoDrop(tags, subs, res, env.wire)
      expect(env.t3NonSubCalls()).toHaveLength(0)
    } finally {
      vi.useRealTimers()
      holdRecovered = false
      releaseRecovered.resolve()
      await env.close()
    }
  }, 50_000)

  it('C3 · 额度窗口到期重置后，排队任务在恢复 1 秒内补上，不重复不丢', async () => {
    const sid = 'a21-rec-quota'
    let holdWave = true
    const releaseWave = Promise.withResolvers<void>()
    // Go starts exhausted with window resetting in 2.5 seconds!
    const env = await bootJoint(sid, async (rec, { body }) => {
      if (rec.isT3Work) {
        if (holdWave) await releaseWave.promise
        else await new Promise(r => setTimeout(r, 40))
      }
      return textReply(body.model, `ANS:${rec.tag}`)
    }, { goLimit: 3, ollamaLimit: 2, goExhausted: true, goResetAfterMs: 2_500, optInPayg: false })

    try {
      // Initially Go is exhausted, only Ollama(2) is usable -> Bridge parallel.max = 1.
      expect(env.svc().project(sid).lines).toBe(2)
      expect((await env.health()).parallel?.max).toBe(1)

      const tags = Array.from({ length: 6 }, (_, i) => `T3W:qr-${i}`)
      const subs = await Promise.all(tags.map(t => env.submitNew(t, t)))
      await waitUntil(() => env.inFlightWork === 1, 5_000, 25)
      expect(env.inFlightWork).toBe(1)

      // Wait until Go's quota window resets and refresh sees Go usable again (lines 2 -> 5; allow CHECK.refreshGapMs=15s).
      await waitUntil(async () => {
        if (env.svc().project(sid).lines < 5) await env.panel(sid, { kind: 'refresh' }).catch(() => {})
        return env.svc().project(sid).lines === 5
      }, 18_000, 400)
      expect(env.svc().project(sid).lines).toBe(5)
      const rampMs = await waitUntil(() => env.inFlightWork === 4, 1_000, 25)
      expect(env.inFlightWork).toBe(4)
      expect(rampMs, `after quota reset, queued tasks must ramp to 4 within <= 1000 ms (actual ${rampMs} ms)`).toBeLessThanOrEqual(1_000)

      holdWave = false
      releaseWave.resolve()
      const res = await drive(env.waitAll(subs.map(s => s.id), 25_000))
      assertNoDupNoDrop(tags, subs, res, env.wire)
      expect(env.t3NonSubCalls()).toHaveLength(0)
    } finally {
      vi.useRealTimers()
      holdWave = false
      releaseWave.resolve()
      await env.close()
    }
  }, 45_000)

  it('C4 · 404 暂停恢复（改好+点刷新）后，排队任务 1 秒内补上，不重复不丢', async () => {
    const sid = 'a21-rec-404'
    let goReturns404 = true
    let holdWave = true
    const releaseWave = Promise.withResolvers<void>()
    const env = await bootJoint(sid, async (rec, { body }) => {
      if (rec.route === 'go' && goReturns404) {
        return Response.json({ error: { message: 'Model not found' } }, { status: 404 })
      }
      if (rec.isT3Work) {
        if (holdWave) await releaseWave.promise
        else await new Promise(r => setTimeout(r, 40))
      }
      return textReply(body.model, `ANS:${rec.tag}`)
    }, { goLimit: 3, ollamaLimit: 2, optInPayg: false })

    try {
      // Trigger 404 pause on Go via a probe session.
      const probeSid = `${sid}-probe-404`
      await env.host.create(probeSid)
      env.svc().pick(probeSid, 'go')
      const call = await env.host.ctx.llm.prepareCall({ provider: 'smart-flash-live', model: 'flash-1214', maxTokens: 16 })
      for await (const _e of call.stream({
        ...call.config,
        sessionId: probeSid as any,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'PROBE:404' }] }],
      })) { /* consume */ }
      expect(env.svc().view(sid).endpoints.find((e: any) => e.id === 'go-1')?.state).not.toBe('ready')
      expect(env.svc().project(sid).lines).toBe(2)

      // Submit 6 tasks: 1 runs on Ollama, 5 queued.
      const tags = Array.from({ length: 6 }, (_, i) => `T3W:m404-${i}`)
      const subs = await Promise.all(tags.map(t => env.submitNew(t, t)))
      await waitUntil(() => env.inFlightWork === 1, 5_000, 25)
      expect(env.inFlightWork).toBe(1)

      // Upstream model fixed -> user clicks Refresh -> Go immediately recovers (lines 2 -> 5) and Bridge ramps to 4 within 1s!
      goReturns404 = false
      const t0 = Date.now()
      await env.panel(sid, { kind: 'refresh' })
      expect(env.svc().project(sid).lines).toBe(5)

      await waitUntil(() => env.inFlightWork === 4, 1_000, 25)
      expect(env.inFlightWork).toBe(4)
      const rampMs = Date.now() - t0
      expect(rampMs, `after 404 fix + refresh, queued tasks must ramp within <= 1000 ms (actual ${rampMs} ms)`).toBeLessThanOrEqual(1_000)

      holdWave = false
      releaseWave.resolve()
      const res = await drive(env.waitAll(subs.map(s => s.id), 25_000))
      assertNoDupNoDrop(tags, subs, res, env.wire)
      expect(env.t3NonSubCalls()).toHaveLength(0)
    } finally {
      vi.useRealTimers()
      holdWave = false
      releaseWave.resolve()
      await env.close()
    }
  }, 45_000)

  it('C5 · 旧版无通知（去掉 onLinesChanged）时，恢复后最多 10 秒补上，不重复不丢', async () => {
    const sid = 'a21-rec-legacy'
    let subsPaused = true
    let holdWave = true
    const releaseWave = Promise.withResolvers<void>()
    let inFlight = 0
    const wire: Array<{ tag?: string; status?: number }> = []

    const host = await hostFixture(async (call: WireCall) => {
      const m = JSON.stringify(call.body.messages).match(/(?:T3W|PROBE):[\w-]+/g)
      const tag = m?.at(-1)
      if (subsPaused) {
        return Response.json({ error: { message: 'rate limited' } }, { status: 429, headers: { 'retry-after': '2' } })
      }
      const rec = { tag, status: 200 }
      wire.push(rec)
      if (tag?.startsWith('T3W:')) {
        inFlight++
        try {
          if (holdWave) await releaseWave.promise
          else await new Promise(r => setTimeout(r, 40))
        } finally {
          inFlight--
        }
      }
      return textReply(call.body.model, `ANS:${tag}`)
    })

    const dir = join(host.home, 'state', 'harness-bridge')
    enrollDevice(dir, sid, true)
    const db = new JobStore(join(dir, Bridge.LIVE_JOBS_FILE), { maxEventsPerJob: 50 })
    const client = new RememberedClient(dir)
    const origHome = process.env.HOME
    const origUp = process.env.USERPROFILE
    process.env.HOME = host.home
    process.env.USERPROFILE = host.home

    try {
      const sandbox = new URL('../../../../../harness-bridge/node_modules/.pnpm/node_modules/@deepseek-ai/dsh-sandbox-policy/lib/index.js', import.meta.url).href
      const { SandboxPolicyService } = await import(/* @vite-ignore */ sandbox)
      await host.ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: host.home })

      await host.ctx.plugin(await import('../../../../subscription/index.ts'))
      const svc = (host.ctx as any).get('smartFlashSubscriptions')

      // Install Bridge with a legacy port that omits `onCapacity` (simulating old Flash / port without push notification).
      const fullPort = createLiveDesktopPort(host.ctx, Date.now)
      const { onCapacity: _omitted, ...legacyPort } = fullPort
      expect((legacyPort as Record<string, unknown>).onCapacity).toBeUndefined()
      createDesktopHost(host.ctx, legacyPort, db, Date.now, dir)
      await host.create(sid)
      const panel = (command: Record<string, unknown>) =>
        host.ctx.typertGateway.invoke({
          peer: host.ctx.connection.browserPeer,
          namespace: 'smartFlashSimulation',
          method: 'request',
          args: { sessionId: sid, command },
        })
      await panel({ kind: 'setLimitMode', groupId: 'go-main', mode: 'fixed', limit: 2 })
      await panel({ kind: 'setLimitMode', groupId: 'ollama-main', mode: 'fixed', limit: 3 })
      await panel({ kind: 'refresh' })

      // Pause both routes via 429 probes.
      for (const route of ['go', 'ollama'] as const) {
        const ps = `${sid}-p-${route}`
        await host.create(ps)
        svc.pick(ps, route)
        const ac = new AbortController()
        const call = await host.ctx.llm.prepareCall({ provider: 'smart-flash-live', model: 'flash-1214', maxTokens: 16 })
        const run = (async () => {
          for await (const _e of call.stream({
            ...call.config, sessionId: ps as any, signal: ac.signal,
            messages: [{ role: 'user', content: [{ type: 'text', text: `PROBE:${route}` }] }],
          })) { /* consume */ }
        })().catch(() => {})
        await waitUntil(() => svc.view(sid).endpoints.find((e: any) => e.route === route)?.state === 'cooldown', 5_000, 20)
        expect(svc.view(sid).endpoints.find((e: any) => e.route === route)?.state).toBe('cooldown')
        ac.abort()
        await run
      }

      const tags = Array.from({ length: 5 }, (_, i) => `T3W:leg-${i}`)
      const subs = await Promise.all(tags.map(t => client.handle({ kind: 'submit', requestId: t, text: t, sessionId: 'new' }) as Promise<Record<string, any>>))

      subsPaused = false
      await waitUntil(() => svc.project(sid).lines === 5, 12_000, 100)
      expect(svc.project(sid).lines).toBe(5)
      const t0 = Date.now()

      // Without push notifications, legacy fallback (<= 10s poll) must still ramp to 4 within ~10 seconds.
      await waitUntil(() => inFlight === 4, 11_500, 100)
      expect(inFlight).toBe(4)
      const rampMs = Date.now() - t0
      expect(rampMs, `legacy fallback without onLinesChanged must still dispatch within <= 10.5s (actual ${rampMs} ms)`).toBeLessThanOrEqual(10_500)

      holdWave = false
      releaseWave.resolve()
      const pending = new Set(subs.map(s => s.id as string))
      const done = new Map<string, Record<string, any>>()
      const deadline = Date.now() + 20_000
      while (pending.size > 0 && Date.now() < deadline) {
        const r = await drive(client.handle({ kind: 'wait', ids: [...pending], until: 'any', timeoutMs: 4_000 }) as Promise<any>, 6_000, 100)
        for (const j of r.done ?? []) { done.set(j.id, j); pending.delete(j.id) }
      }
      assertNoDupNoDrop(tags, subs, { done, pending: [...pending] }, wire)
    } finally {
      vi.useRealTimers()
      holdWave = false
      releaseWave.resolve()
      if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome
      if (origUp === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origUp
      client.close()
      db.close()
      await host.close()
    }
  }, 55_000)
})
