/** F03/D04 · confirmSubscription, the check script's entry (scripts/check-subscription.mjs `usage` and
 * `check`). The entitlement is recorded first and decides alone: an exhausted, expired or unknown reading
 * never reaches the LLM seam, so it can cost nothing. Expired is reported apart from exhausted. The LLM
 * here is a scripted stand-in: no model is called. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmSubscription, type ConfirmReport } from '../../../subscription/native.mjs'
import {
  GO, GO_PROFILE, HOUR, OLLAMA_PROFILE, OLLAMA_REF, T0, catalog, codeOf, goRoutes, goUsage, host, iso, json, network,
  ollamaRoutes, useClock, window, CATALOG_URL, USAGE_URL, type LlmScript, type StreamRequest,
} from './fixture.ts'

const fresh = (): ConfirmReport => ({ attempts: 0, phase: 'configuration', simulation: false })
const echo = (request: StreamRequest) => {
  const challenge = request.messages[0]!.content[0]!.text.split(': ').pop()!
  return [
    { type: 'text-delta', text: challenge },
    { type: 'usage', usage: { inputTokens: 21, outputTokens: 7 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

beforeEach(() => useClock())
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('entitlement gate (action "usage" and the first half of "check")', () => {
  const refused: [string, () => void, 'go' | 'ollama', string][] = [
    ['Go window full (100 %)', () => network(goRoutes(goUsage({ weekly: window(100, 10 * HOUR) }))), 'go', 'INSUFFICIENT_INCLUDED_ALLOWANCE'],
    ['Go window rate-limited', () => network(goRoutes(goUsage({ rolling: window(40, HOUR, 'rate-limited') }))), 'go', 'INSUFFICIENT_INCLUDED_ALLOWANCE'],
    ['Ollama included balance 0', () => network(ollamaRoutes({ included: { balance_usd: 0, allowance_usd: 20 } })), 'ollama', 'INSUFFICIENT_INCLUDED_ALLOWANCE'],
    ['Go window expired (stale reading)', () => network(goRoutes(goUsage({ monthly: { percent: 2, status: 'ok', resetsAt: iso(T0 - 60_000) } }))), 'go', 'METER_EXPIRED'],
    ['Go window expired and rate-limited', () => network(goRoutes(goUsage({ rolling: { percent: 100, status: 'rate-limited', resetsAt: iso(T0) } }))), 'go', 'METER_EXPIRED'],
  ]
  for (const [label, answer, route, expected] of refused) {
    it(`${label}: ${expected}, entitlement recorded, no model call even when "check" was asked`, async () => {
      answer()
      const h = host(undefined, { chunks: echo })
      const report = fresh()
      const provider = route === 'go' ? GO : OLLAMA_REF
      expect(await codeOf(confirmSubscription(h.ctx, route === 'go' ? GO_PROFILE : OLLAMA_PROFILE, route, provider, report, true))).toBe(expected)
      expect(report.phase).toBe('check-entitlement')
      expect(report.entitlement?.eligible).toBe(false)
      expect(h.prepared).toEqual([])
      expect(h.streams).toEqual([])
    })
  }

  it('Ollama balance 0 is recorded as 0, not as unknown', async () => {
    network(ollamaRoutes({ included: { balance_usd: 0 } }))
    const report = fresh()
    await confirmSubscription(host().ctx, OLLAMA_PROFILE, 'ollama', OLLAMA_REF, report, false).catch(() => undefined)
    expect(report.entitlement?.includedUsd).toBe(0)
  })

  const unknown: [string, () => void, 'go' | 'ollama', string][] = [
    ['Go window missing', () => network(goRoutes(goUsage({ weekly: undefined }))), 'go', 'METER_UNAVAILABLE'],
    ['Go body null', () => network(goRoutes(null)), 'go', 'METER_UNAVAILABLE'],
    ['Ollama balance missing', () => network(ollamaRoutes({ included: {} })), 'ollama', 'INCLUDED_USAGE_UNKNOWN'],
    ['Ollama body null', () => network(ollamaRoutes(null)), 'ollama', 'INCLUDED_USAGE_UNKNOWN'],
    ['catalog not confirming Flash 1214', () => network(goRoutes(goUsage(), catalog('deepseek/other'))), 'go', 'FLASH_1214_NOT_CONFIRMED'],
    ['usage service 401', () => network({ [CATALOG_URL]: json(catalog()), [USAGE_URL]: json({}, 401) }), 'go', 'SERVICE_HTTP_401'],
  ]
  for (const [label, answer, route, expected] of unknown) {
    it(`${label}: ${expected}, no entitlement, no model call`, async () => {
      answer()
      const h = host(undefined, { chunks: echo })
      const report = fresh()
      const provider = route === 'go' ? GO : OLLAMA_REF
      expect(await codeOf(confirmSubscription(h.ctx, route === 'go' ? GO_PROFILE : OLLAMA_PROFILE, route, provider, report, true))).toBe(expected)
      expect(report.phase).toBe('check-entitlement')
      expect(report.entitlement).toBeUndefined()
      expect(h.prepared).toEqual([])
    })
  }

  it('usage only: an eligible reading ends at entitlement-ok without touching the LLM seam', async () => {
    network(goRoutes())
    const h = host()
    const report = fresh()
    await confirmSubscription(h.ctx, GO_PROFILE, 'go', GO, report, false)
    expect(report).toMatchObject({ provider: GO, model: 'deepseek-v4.1-flash', phase: 'entitlement-ok', attempts: 0 })
    expect(report.entitlement?.eligible).toBe(true)
    expect(report.entitlement?.windows).toHaveLength(3)
    expect(h.prepared).toEqual([])
  })
})

describe('explicit check: one tiny text turn after the gate (scripted LLM)', () => {
  it('prepares exactly {provider, model, maxTokens: 64} with reasoning off, streams once and verifies the echo', async () => {
    network(ollamaRoutes({ included: { balance_usd: 15, allowance_usd: 20 } }))
    const report = fresh()
    const llm: LlmScript = { chunks: echo, onStream: () => { report.attempts++ } }
    const h = host(undefined, llm)
    await confirmSubscription(h.ctx, OLLAMA_PROFILE, 'ollama', OLLAMA_REF, report, true)
    expect(h.prepared).toEqual([{ provider: OLLAMA_REF, model: 'deepseek-v4.1-flash:1214', maxTokens: 64 }])
    expect(h.streams).toHaveLength(1)
    const request = h.streams[0] as StreamRequest
    expect(request.reasoningEffort).toBe('off')
    expect(request.messages).toHaveLength(1)
    expect(request.messages[0]!.role).toBe('user')
    expect(report).toMatchObject({ phase: 'verified', stop: 'stop', challengeMatched: true, attempts: 1 })
    expect(report.echo).toMatch(/^SF-[0-9a-f]{8}$/)
    expect(report.usage).toMatchObject({ input: 21, output: 7 })
  })

  it('a prepared call that differs from the request is refused before streaming', async () => {
    network(goRoutes())
    const report = fresh()
    const h = host(undefined, { config: { maxTokens: 4096 }, chunks: echo, onStream: () => { report.attempts++ } })
    expect(await codeOf(confirmSubscription(h.ctx, GO_PROFILE, 'go', GO, report, true))).toBe('UNEXPECTED_PREPARED_CALL')
    expect(h.streams).toEqual([])
  })

  it('no verified response unless exactly one attempt went out', async () => {
    for (const attempts of [0, 2]) {
      network(goRoutes())
      const report = fresh()
      const h = host(undefined, { chunks: echo, onStream: () => { report.attempts += attempts } })
      expect(await codeOf(confirmSubscription(h.ctx, GO_PROFILE, 'go', GO, report, true))).toBe('NO_VERIFIED_RESPONSE')
    }
  })
})
