import { describe, expect, it, vi } from 'vitest'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { Lines } from '../../../subscription/lines.ts'
import { CallScope, createLive } from '../../../subscription/live-state.ts'
import { confirmSubscription } from '../../../subscription/native.mjs'
import { getCatalogProfile } from '../../../subscription/profiles/catalog-0615.mjs'
import { msUntilNextUtc8Midnight, planQuotaRest } from '../../../subscription/retry-hint.ts'
import { installSendGate } from '../../../subscription/send-gate.ts'
import { judge } from '../../../subscription/send-helpers.ts'
import type { LiveAttempt } from '../../../subscription/live-state.ts'

describe('0900 host invariants: Command Code Session-Id across all send paths', () => {
  it('sets CommandCode-Session-Id on main chat, subagent, auxiliary, and keep-warm through send-gate', () => {
    const handlers: Array<(req: any, headers: Headers, next: () => Headers) => Headers> = []
    const ctx: any = {
      on(ev: string, fn: any) { if (ev === 'llm-pi-ai/request-headers') handlers.push(fn); return () => {} },
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    }
    const baseURL = 'https://api.commandcode.ai/provider/v1'
    const rows = { cmd: { api: 'openai-completions', baseURL, apiKeyEnv: 'CMD_KEY', models: [{ id: 'deepseek/deepseek-v4.1-flash-1214' }] } }
    const registry = createChannelRegistry(() => rows, () => [{ route: 'cmd', providerRef: 'cmd', baseURL }])
    const live = createLive(ctx, registry, undefined)
    installSendGate(live)

    for (const [label, sessionId, auxiliary] of [
      ['main', 'main-session-1', false],
      ['subagent', 'subagent-child-2', false],
      ['title-aux', 'aux-title-3', true],
      ['keep-warm', 'warm-session-4', true],
    ] as const) {
      const attempt: LiveAttempt = {
        key: JSON.stringify(['cmd', 'deepseek/deepseek-v4.1-flash-1214', sessionId]),
        sessionId,
        step: label,
        auxiliary,
        lease: {
          endpointId: 'cmd-1', provider: 'cmd', model: 'deepseek/deepseek-v4.1-flash-1214',
          route: 'cmd', baseURL, billing: 'subscription',
          verifyPlanKey: async () => true, admit: () => true, finish: vi.fn(),
        },
        signal: new AbortController().signal,
        stop: new AbortController(),
        scope: new CallScope(new AbortController().signal),
        authorize: () => true, approved: false, headerCalls: 0, settled: false,
      }
      live.attempts.add(attempt)
      const out = live.context.run(attempt, () =>
        handlers[0]!(
          { provider: 'cmd', model: 'deepseek/deepseek-v4.1-flash-1214', baseURL, sessionId },
          new Headers(),
          () => new Headers(),
        ),
      )
      live.attempts.delete(attempt)
      attempt.scope.close('done')
      expect(out.get('CommandCode-Session-Id'), label).toMatch(/^dsh-[0-9a-f]{32}$/)
    }
  })

  it('sets CommandCode-Session-Id during confirmSubscription key-check stream', async () => {
    const baseURL = 'https://api.commandcode.ai/provider/v1'
    const profile = { api: 'openai-completions', baseURL, apiKeyEnv: 'CMD_KEY', models: [{ id: 'deepseek/deepseek-v4.1-flash-1214' }] }
    const registry = createChannelRegistry(() => ({ cmd: profile }), () => [{ route: 'cmd', providerRef: 'cmd', baseURL }])
    const listeners: Array<(req: any, headers: Headers, next: () => Headers) => Headers> = []
    let seenHeader: string | null = null
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => Response.json(String(url).endsWith('/subscriptions') ? [{ status: 'active' }] : {
      credits: { monthlyCredits: 10, monthlyAllowance: 20 },
      windowLimits: { fiveHour: { used: 1, cap: 10, resetAt: new Date(Date.now() + 3_600_000).toISOString() } },
    }))
    try {
      const ctx: any = {
        credentials: { resolve: async () => ({ value: 'cmd-fixture-key' }) },
        on(ev: string, fn: any) {
          if (ev === 'llm-pi-ai/request-headers') listeners.push(fn)
          return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1) }
        },
        llm: {
          async prepareCall(req: any) {
            return {
              config: req,
              async *stream(opts: any) {
                let h = new Headers()
                for (const fn of listeners) h = fn({ provider: req.provider, model: req.model, baseURL, sessionId: opts.sessionId }, h, () => h)
                seenHeader = h.get('CommandCode-Session-Id')
                const text = String(opts.messages[0].content[0].text)
                const challenge = text.slice(text.lastIndexOf(' ') + 1)
                yield { type: 'text-delta', text: challenge }
                yield { type: 'finish', reason: { kind: 'stop' } }
              },
            }
          },
        },
      }
      const report: any = { attempts: 1 }
      await confirmSubscription(ctx, profile, 'cmd', 'cmd', report, true, registry)
      expect(report.phase).toBe('verified')
      expect(seenHeader).toMatch(/^dsh-[0-9a-f]{32}$/)
      expect(listeners).toHaveLength(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })
})

describe('0900 host invariants: StepFun 10% DeepSeek cap daily rest & Tencent 20097 quota rest', () => {
  it('msUntilNextUtc8Midnight computes exact remaining time until next 00:00 UTC+8', () => {
    // 2027-01-10 15:00:00 UTC === 2027-01-10 23:00:00 UTC+8 -> 1 hour left
    const t = Date.UTC(2027, 0, 10, 15, 0, 0)
    expect(msUntilNextUtc8Midnight(t)).toBe(3_600_000)
    // 2027-01-10 16:00:00 UTC === 2027-01-11 00:00:00 UTC+8 -> 24 hours left
    expect(msUntilNextUtc8Midnight(Date.UTC(2027, 0, 10, 16, 0, 0))).toBe(86_400_000)
  })

  it('StepFun Flash 1214 402/429 credit cap triggers daily rest & does not hammer even after /usage refresh', async () => {
    const registry = createChannelRegistry()
    const attempt: any = {
      approved: true, headerCalls: 1,
      scope: { signal: new AbortController().signal },
      lease: { route: 'stepfun-step-plan-cn', endpointId: 'sf-1', model: 'deepseek-v4.1-flash' },
    }
    const j402 = judge({ registry } as any, attempt, { code: 'PAYMENT_REQUIRED', status: 402, message: 'DeepSeek monthly 10% credit cap exceeded' }, false, false, false)
    expect(j402.state).toBe('refused')
    expect(j402.reason).toBe('quota')
    expect(j402.exclude).toBe(true)
    expect(j402.retryMs).toBeGreaterThan(0)
    expect(j402.retryMs).toBeLessThanOrEqual(86_400_000)

    // Plain 429 rate-limit (not quota/credit) does NOT trigger 24h daily cap rest
    const rate = planQuotaRest({ registry }, attempt, { code: 'RATE_LIMIT', status: 429, message: 'Too many requests per minute' })
    expect(rate).toBeUndefined()

    // End-to-end Lines: resting until UTC+8 midnight survives /usage refresh showing 90% total credits left
    const p = getCatalogProfile('stepfun-step-plan-cn')!
    const base = p.exactBases[0]!
    const target = { route: p.id, baseURL: base, model: 'deepseek-v4.1-flash', provider: p.defaultProvider }
    const store = {
      unreadable: false,
      read: () => ({
        revision: 1,
        groups: [{ id: 'g1', route: p.id, label: 'StepFun', limit: 2 }],
        endpoints: [{ id: 'sf-1', group: 'g1', route: p.id, label: 'StepFun', limit: 2, enabled: true, providerRef: p.defaultProvider }],
      }),
      save: (x: any) => x,
    }
    const lines = new Lines({
      store: store as any, registry, target: () => target,
      check: async () => ({
        ...target, account: 'g1', checkedAt: Date.now(), eligible: true,
        windows: [{ key: 'monthly', percent: 10, status: 'ok', resetsAt: new Date(Date.now() + 20 * 86_400_000).toISOString() }],
      }),
    })
    try {
      const seat = await lines.acquire('s1', new AbortController().signal)
      seat.finish({ state: 'refused', reason: 'quota', retryMs: 6 * 3_600_000 })
      // Even after refreshing /usage with 90% total credits remaining, account stays resting for the day
      await lines.seen()
      await expect(lines.acquire('s2', new AbortController().signal, undefined, undefined, { until: Date.now() }))
        .rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
    } finally {
      lines.dispose()
    }
  })

  it('Tencent TokenHub 20097 hard-stop rests account as quota exhausted instead of retrying', () => {
    const registry = createChannelRegistry()
    const attempt: any = {
      approved: true, headerCalls: 1,
      scope: { signal: new AbortController().signal },
      lease: { route: 'tencent-tokenhub-personal', endpointId: 'th-1', model: 'deepseek-v4.1-flash-1214' },
    }
    for (const failure of [
      { code: '20097', status: 429, message: '20097 month allocated quota exceeded' },
      { code: 'UPSTREAM_ERROR', status: 400, message: '{"error":{"code":"20097","message":"month allocated quota exceeded"}}' },
    ]) {
      const judged = judge({ registry } as any, attempt, failure, false, false, false)
      expect(judged.state).toBe('refused')
      expect(judged.reason).toBe('quota')
      expect(judged.exclude).toBe(true)
      expect(judged.retryMs).toBeGreaterThan(0)
    }
  })
})
