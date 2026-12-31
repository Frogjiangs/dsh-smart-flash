// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runStatus } from '../../../scripts/cli/status-cmd.mjs'
import { choose, type Ask, type LineNow, type Rule } from '../../../subscription/choose.ts'
import { resetLocaleForTests, setLocale } from '../../../subscription/client-i18n.ts'
import { recentReceipts, routeReasonName, sessionFacts } from '../../../subscription/client-live-sections.tsx'
import { OffNote } from '../../../subscription/client-off.tsx'
import { quotaLines } from '../../../subscription/client-quota.ts'
import { PlanConsent } from '../../../subscription/plan-consent.ts'
import { makeView } from '../subscription-ui/fixture.tsx'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const dirs: string[] = []
afterEach(() => {
  resetLocaleForTests()
  document.body.replaceChildren()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('0.9.4 deep audit P3 polishes', () => {
  it('OffNote shows checking and updates to back once a stale subscription quota refresh completes (manual MiMo + stale StepFun)', async () => {
    for (const initialStatus of [{ kind: 'model' as const, manual: 'tick' as const }, { kind: 'stale' as const, reading: true as const }]) {
      let calls = 0
      const model = { provider: 'xiaomi-token-plan-cn', model: 'mimo-v2.6-flash' }
      const read = async () => {
        calls++
        return makeView({
          whenOff: calls === 1 ? { kind: 'paid', model } : { kind: 'back', model },
          channels: [{
            id: 'mimo-cn-personal', name: 'MiMo CN', shortName: 'MiMo', defaultProvider: 'xiaomi-token-plan-cn',
            billing: 'subscription', quota: 'mimo', enabled: true, limit: 2, limitSource: 'default', usable: calls === 1 ? 0 : 2,
          }],
          endpoints: [{
            id: 'mimo-1', label: 'MiMo CN', route: 'mimo-cn-personal', group: 'mimo-main', limit: 2, enabled: true,
            providerRef: 'xiaomi-token-plan-cn', inFlight: 0, groupInFlight: 0, groupLimit: 2,
            state: calls === 1 ? 'cooldown' : 'ready', checkState: calls === 1 ? 'cooldown' : 'ok',
            status: calls === 1 ? initialStatus : { kind: 'ok' },
          }],
        })
      }
      const models = async () => ({ ok: true as const, value: { groups: [{ id: model.provider, models: [{ id: model.model, name: 'MiMo V2.6 Flash' }] }] } })
      const el = document.body.appendChild(document.createElement('div'))
      const root = createRoot(el)
      setLocale('zh')
      await act(async () => {
        root.render(<OffNote read={read as never} models={models} />)
        await Promise.resolve()
      })
      expect(el.querySelector('[data-sfl="off-paid"]')).toBeNull()
      expect(el.querySelector('[data-sfl="off-checking"]')).not.toBeNull()
      await act(async () => { await new Promise(r => setTimeout(r, 250)) })
      expect(el.querySelector('[data-sfl="off-back"]')?.textContent).toContain('自动换回')
      act(() => root.unmount())
      el.remove()
    }
  })

  it('keeps newest receipt first and preserves refusal reason across backward clock jumps', () => {
    const t = Date.parse('2026-12-29T03:00:00Z')
    const older = Array.from({ length: 12 }, (_, i) => ({
      route: 'go', endpointId: 'go-1', provider: 'opencode-go', label: 'Go', at: t + i * 1000,
      sentAt: t + i * 1000, endedAt: t + i * 1000 + 500, localSequence: i + 1, state: 'ok', input: 100 + i, output: 10,
    }))
    const jumped = {
      route: 'go', endpointId: 'go-1', provider: 'opencode-go', label: 'Go', at: t - 3_600_000,
      sentAt: t - 3_600_000, endedAt: t - 3_600_000 - 50, localSequence: 13, state: 'refused', refusal: 'auth' as const,
    }
    const view = makeView({
      receipts: [...older, jumped] as never,
      projection: {
        lastReceipt: {
          route: 'go', endpointId: 'go-1', provider: 'opencode-go', model: 'deepseek-v4.1-flash',
          admittedAt: t - 3_600_000 + 100, state: 'refused',
        },
      } as never,
    })
    const top10 = recentReceipts(view, 10)
    expect(top10[0]?.localSequence).toBe(13)
    expect(sessionFacts(view).lastUsed?.refusal).toBe('auth')
  })

  it('PlanConsent.recheck picks up another window approval while requiring key verification before holds()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sf-consent-reload-'))
    dirs.push(dir)
    const file = join(dir, 'plan-consent.json')
    const stampA = async () => 'stamp-secret-1'
    const a = new PlanConsent(file, stampA)
    const b = new PlanConsent(file, stampA)
    expect(b.has('ep-1')).toBe(false)
    expect(await a.give('ep-1', () => a.write())).toBe('given')
    expect(b.has('ep-1')).toBe(false)
    b.recheck(['ep-1'])
    expect(b.has('ep-1')).toBe(true)
    expect(b.holds('ep-1')).toBe(false)
    await b.check('ep-1')
    expect(b.holds('ep-1')).toBe(true)
  })

  it('status command redacts rogue SYN, CMD, and OpenCode Go keys returned as model IDs', async () => {
    const token = 'a'.repeat(43)
    const rogueKeys = [['syn', '1234567890abcdef'].join('_'), ['cmd', '9876543210fedcba'].join('_'), ['oc', 'sk', 'abcdef1234567890'].join('_')]
    for (const fakeKey of rogueKeys) {
      const fetchImpl = async (_url: string, opts: { headers?: Record<string, string> }) => {
        if (!opts.headers?.authorization) {
          return { status: 401, text: async () => JSON.stringify({ error: { code: 'UNAUTHORIZED' } }) }
        }
        return { status: 200, text: async () => JSON.stringify({ object: 'list', data: [{ id: fakeKey }] }) }
      }
      const res = await runStatus({ port: 43123, token, json: true, fetchImpl: fetchImpl as never })
      expect(JSON.stringify(res)).not.toContain(fakeKey)
    }
  })

  it('choose reports peak routeReason when breaking 2x peak stickiness to a 1x subscription, with ZH and EN copy', () => {
    // 2026-12-29 (Tuesday) 02:00 UTC is inside OpenCode Go 2x peak (01:00-04:00 UTC) and outside Ollama peak (12:00-18:00 UTC).
    const now = Date.parse('2026-12-29T02:00:00Z')
    const go: LineNow = {
      id: 'go-1', group: 'g-go', groupAt: 0, route: 'go', paid: false, on: true, at: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      limit: 2, busy: 0, restUntil: 0, strikes: 0, window: 200_000, sees: false, reading: false, speedAt: now,
    }
    const ol: LineNow = {
      id: 'ol-1', group: 'g-ol', groupAt: 1, route: 'ollama', paid: false, on: true, at: { provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214' },
      limit: 2, busy: 0, restUntil: 0, strikes: 0, window: 200_000, sees: false, reading: false, speedAt: now,
    }
    const ask: Ask = {
      rank: 0, quick: false, aux: false, primary: true, compare: false, pay: 'never', image: false, reads: false,
      exclude: new Set(), avoid: new Set(), pick: 'auto', since: now, asked: now,
      account: { id: 'go-1', provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
      inputTokens: 10_000, limit: { seat: now + 60_000, quota: 0, undated: false },
    }
    const rule: Rule = { mode: 'balance', order: ['g-go', 'g-ol'], weights: {}, counts: {}, attendedMs: 120_000 }
    const d = choose(ask, [go, ol], rule, now)
    expect(d.kind).toBe('take')
    if (d.kind === 'take') {
      expect(d.line.id).toBe('ol-1')
      expect(d.why).toBe('peak')
    }
    setLocale('zh')
    expect(routeReasonName('peak')).toContain('峰时')
    setLocale('en')
    expect(routeReasonName('peak')).toContain('peak')
  })

  it('custom route inheriting verified Command Code peak hours does not display as estimated 2x', () => {
    // 2026-12-29 (Tuesday) 07:00 UTC (15:00 CST) is inside Command Code verified peak (06:00-10:00 UTC) and MiniMax CN estimated peak.
    const now = Date.parse('2026-12-29T07:00:00Z')
    const view = makeView({
      endpointPlan: {
        revision: 1,
        groups: [
          { id: 'g-cmd', route: 'my-cmd', label: 'My Cmd', limit: 2 },
          { id: 'g-mm', route: 'my-mm', label: 'My MM', limit: 2 },
        ],
        endpoints: [
          { id: 'c1', label: 'My Cmd', route: 'my-cmd', group: 'g-cmd', limit: 2, enabled: true, providerRef: 'my-cmd' },
          { id: 'm1', label: 'My MM', route: 'my-mm', group: 'g-mm', limit: 2, enabled: true, providerRef: 'my-mm' },
        ],
      },
      routeStatus: { 'my-cmd': { kind: 'ok' }, 'my-mm': { kind: 'ok' } },
      channels: [
        { id: 'my-cmd', name: 'My Command Code', shortName: 'Cmd', billing: 'subscription', quota: 'command-code', enabled: true, limit: 2, limitSource: 'default', usable: 2, peakMultiplier: 2, peakEndsAt: Date.parse('2026-12-29T10:00:00Z') },
        { id: 'my-mm', name: 'My MiniMax', shortName: 'MM', billing: 'subscription', quota: 'minimax', enabled: true, limit: 2, limitSource: 'default', usable: 2, peakMultiplier: 2, peakEndsAt: Date.parse('2026-12-29T10:00:00Z') },
      ],
      endpoints: [
        { id: 'c1', label: 'My Cmd', route: 'my-cmd', group: 'g-cmd', limit: 2, enabled: true, providerRef: 'my-cmd', inFlight: 0, groupInFlight: 0, groupLimit: 2, state: 'ready', checkState: 'ok', status: { kind: 'ok' } },
        { id: 'm1', label: 'My MM', route: 'my-mm', group: 'g-mm', limit: 2, enabled: true, providerRef: 'my-mm', inFlight: 0, groupInFlight: 0, groupLimit: 2, state: 'ready', checkState: 'ok', status: { kind: 'ok' } },
      ],
      accounts: [
        { route: 'my-cmd', group: 'g-cmd', label: 'My Cmd', endpointIds: ['c1'], status: { kind: 'ok' }, limit: 2, limitSource: 'default', inFlight: 0, usable: true },
        { route: 'my-mm', group: 'g-mm', label: 'My MM', endpointIds: ['m1'], status: { kind: 'ok' }, limit: 2, limitSource: 'default', inFlight: 0, usable: true },
      ],
    })
    const lines = quotaLines(view, now)
    const cmdLine = lines.find(l => l.route === 'my-cmd')
    const mmLine = lines.find(l => l.route === 'my-mm')
    expect(cmdLine?.peak).toBe(true)
    expect(cmdLine?.peakEstimate).toBeUndefined()
    expect(mmLine?.peak).toBe(true)
    expect(mmLine?.peakEstimate).toBe(true)
  })
})
