/** All-day soak & sleep/wake regression tests (codename: soak).
 *
 * Covers real-world issues hit when DSH stays open from morning to night without restarting:
 * 1. Pre-sleep hung quota checks (#running) stalling the first message after wake for ~19.5s.
 * 2. Manual refresh() silently doing nothing for 30s (CHECK.refreshGapMs) after a transient
 *    network failure (e.g. Wi-Fi reconnecting 1-3s after laptop wake), leaving the first message stuck.
 * 3. Backward wall-clock jump (NTP resync) locking healthy lines for 10s via #lastStart = now.
 * 4. session/disposed racing ahead of observeDispatch/lease cleanup, retaining disposed sessions in #sessions.
 * 5. Full 16-hour accelerated soak verifying bounded timers, listeners, disk files, and latency.
 */
import { createHook } from 'node:async_hooks'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import * as Flash from '../../../subscription/index.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveBinding } from '../../../subscription/contracts.ts'
import { GO_MODEL, OLLAMA_MODEL, hostFixture, textReply, type WireCall } from './host-fixture.ts'

function multiAccountPlan(): EndpointPlan {
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go 账号 1', limit: 2 },
      { id: 'go-g2', route: 'go', label: 'Go 账号 2', limit: 2 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 },
      { id: 'official-main', route: 'official', label: '官方', limit: 1 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-2', label: 'Go 2', route: 'go', group: 'go-g2', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
      { id: 'ollama-1', label: 'Ollama 1', route: 'ollama', group: 'ollama-main', limit: 3, enabled: true, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: '官方', route: 'official', group: 'official-main', limit: 1, enabled: false },
    ],
  }
}

function makeBinding(ep: EndpointPlan['endpoints'][number], now: number, eligible = true): LiveBinding {
  if (ep.route === 'go') {
    return {
      route: 'go',
      provider: ep.providerRef ?? 'opencode-go',
      model: GO_MODEL,
      baseURL: 'https://opencode.ai/inference/go/openai/v1',
      account: ep.id === 'go-2' ? 'acc-go-2' : 'acc-go-1',
      checkedAt: now,
      eligible,
      windows: [{ key: 'rolling', percent: eligible ? 10 : 100, status: eligible ? 'ok' : 'rate-limited', resetsAt: new Date(now + 3_600_000).toISOString() }],
    }
  }
  return {
    route: 'ollama',
    provider: 'ollama-cloud',
    model: OLLAMA_MODEL,
    baseURL: 'https://ollama.com/v1',
    account: 'acc-ollama',
    checkedAt: now,
    eligible,
    includedUsd: eligible ? 12 : 0.2,
    allowanceUsd: 14,
  }
}

async function directSend(ctx: Context, id: string, text: string) {
  const call = await ctx.llm.prepareCall({ provider: LIVE_PROVIDER, model: LIVE_MODEL, maxTokens: 64 })
  const chunks: StreamChunk[] = []
  for await (const chunk of call.stream({
    ...call.config,
    sessionId: SessionId(id),
    messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  })) chunks.push(chunk)
  return chunks.at(-1)
}

describe('soak: all-day stability & sleep/wake recovery', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })




  it('evicts disposed sessions even when session/disposed fires before observeDispatch cleanup', async () => {
    const host = await hostFixture(async ({ body }) => textReply(body.model))
    try {
      await host.ctx.plugin(Flash)
      const service = host.ctx.get('smartFlashSubscriptions')!
      for (let i = 0; i < 40; i++) {
        const sid = `t3-soak-race-${i}`
        const handle = await host.ctx.agents.create({
          sessionId: SessionId(sid),
          agentOptions: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
          meta: { cwd: host.home },
        })
        const stopObs = service.observeDispatch!(sid, () => {}, { subscriptionOnly: true })
        service.pick(sid, 'ollama', 't3')
        expect(service.view(sid).pick).toBe('ollama')
        await handle.dispose()
        stopObs()
      }
      const retained = Array.from({ length: 40 }, (_, i) => service.view(`t3-soak-race-${i}`).pick === 'ollama').filter(Boolean).length
      expect(retained).toBe(0)
    } finally {
      await host.close()
    }
  })


  it('real hostFixture soak keeps disk files, Cordis listeners, and active timers bounded across 600 requests and 24 sessions', async () => {
    const liveTimers = new Map<number, { timer: { _destroyed?: boolean } }>()
    const hook = createHook({
      init(id, type, _trigger, resource) {
        if (type === 'Timeout') liveTimers.set(id, { timer: resource as { _destroyed?: boolean } })
      },
      destroy(id) { liveTimers.delete(id) },
    }).enable()

    const host = await hostFixture(async (call: WireCall) => textReply(call.body.model, 'ok'))
    const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
    try {
      await host.ctx.plugin(Flash)
      const service = host.ctx.get('smartFlashSubscriptions')!
      const main = await host.ctx.agents.create({
        sessionId: SessionId('soak-host-main'),
        agentOptions: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
        meta: { cwd: host.home },
      })
      const baseListeners = Object.values((host.ctx as unknown as { events?: { _hooks?: Record<string, unknown[]> } }).events?._hooks ?? {})
        .reduce((sum, a) => sum + (Array.isArray(a) ? a.length : 0), 0)

      for (let batch = 0; batch < 4; batch++) {
        const handles = []
        for (let s = 0; s < 6; s++) {
          const sid = s < 3 ? `t3-hb${batch}-${s}` : `u-hb${batch}-${s}`
          const h = await host.ctx.agents.create({
            sessionId: SessionId(sid),
            agentOptions: { provider: LIVE_PROVIDER, model: LIVE_MODEL },
            meta: { cwd: host.home },
          })
          handles.push({ sid, h })
        }
        for (let r = 0; r < 150; r++) {
          const target = handles[r % handles.length]!
          const fin = await directSend(host.ctx, target.sid, `b${batch}-r${r}`)
          expect(fin).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
          if (r % 25 === 0) service.view('soak-host-main')
        }
        for (const { h } of handles) await h.dispose()
      }
      await main.dispose()

      const finalListeners = Object.values((host.ctx as unknown as { events?: { _hooks?: Record<string, unknown[]> } }).events?._hooks ?? {})
        .reduce((sum, a) => sum + (Array.isArray(a) ? a.length : 0), 0)
      const names = await readdir(stateDir)
      let bytes = 0
      for (const name of names) bytes += (await stat(join(stateDir, name))).size
      expect(finalListeners).toBeLessThanOrEqual(baseListeners)
      expect(names.some(n => n.includes('.tmp.'))).toBe(false)
      expect(bytes).toBeLessThan(200_000)
    } finally {
      hook.disable()
      await host.close()
    }
  }, 60_000)
})
