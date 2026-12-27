import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defaultEndpoints, type EndpointConfig, type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { SubscriptionDispatches } from '../../../subscription/bridge-port.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'
import { createSubscriptionReader } from '../../../subscription/native.mjs'

const temps: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-a-plus-'))
  temps.push(dir)
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
})

function memStore(initial: EndpointPlan): EndpointStore {
  let cur = structuredClone(initial)
  return {
    read: () => structuredClone(cur),
    save: next => { cur = structuredClone(next); return structuredClone(cur) },
  }
}

function twoSubAndOfficialPlan(officialEnabled = false): EndpointPlan {
  const base = defaultEndpoints()
  return {
    revision: 2,
    groups: [
      ...base.groups,
      { id: 'deepseek-api-main', route: OFFICIAL_BALANCE_ROUTE, label: 'DeepSeek 官方余额', limit: 4 },
    ],
    endpoints: [
      ...base.endpoints,
      {
        id: 'deepseek-api-1',
        label: 'DeepSeek 官方余额',
        route: OFFICIAL_BALANCE_ROUTE,
        group: 'deepseek-api-main',
        limit: 4,
        enabled: officialEnabled,
        paidApproved: officialEnabled,
        providerRef: 'deepseek',
      },
    ],
  }
}

function targetOf(ep: EndpointConfig): Target {
  if (ep.route === 'go') {
    return { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' }
  }
  if (ep.route === 'ollama') {
    return { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' }
  }
  return { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' }
}

describe('a-plus · 0.2.25 share-policy.json + nextAuto + 三模式分法', () => {
  it('persists share-policy.json, drives balance / ratio / order routing, and exposes accurate nextAuto', async () => {
    const dir = tempDir()
    const now = Date.UTC(2026, 11, 17, 6, 0, 0)
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const store = memStore(twoSubAndOfficialPlan(false))
    const check = async (ep: EndpointConfig): Promise<LiveBinding> => {
      if (ep.route === 'go') {
        return {
          ...targetOf(ep), account: 'acct-go', eligible: true, checkedAt: now,
          windows: [
            { key: 'rolling', percent: 10, resetsAt: new Date(now + 3 * 3_600_000).toISOString(), status: 'ok' },
            { key: 'monthly', percent: 40, resetsAt: new Date(now + 30 * 86_400_000).toISOString(), status: 'ok' },
          ],
        }
      }
      if (ep.route === 'ollama') {
        return {
          ...targetOf(ep), account: 'acct-ollama', eligible: true, checkedAt: now,
          includedUsd: 54, allowanceUsd: 60,
        }
      }
      return {
        ...targetOf(ep), account: 'acct-ds', eligible: true, checkedAt: now, quotaUnknown: true, balanceCny: 88.5,
      }
    }

    const shareFile = join(dir, 'share-policy.json')
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, check, sharePolicyFile: shareFile })
    try {
      await lines.refresh(new AbortController().signal)

      // Default mode = balance: Ollama has 90% left vs Go 60% left (both 30 days) -> nextAuto is Ollama.
      let v = lines.view('s1')
      expect(v.sharePolicy?.mode).toBe('balance')
      expect(v.nextAuto?.route).toBe('ollama')
      expect(v.nextAuto?.reason).toContain('本月还剩 90%')

      // Switch to order: put go-main first -> nextAuto is Go; persisted to share-policy.json.
      lines.setSharePolicy({ mode: 'order', order: ['go-main', 'ollama-main'] })
      const persisted = JSON.parse(readFileSync(shareFile, 'utf8'))
      expect(persisted.version).toBe(1)
      expect(persisted.mode).toBe('order')
      expect(persisted.order).toEqual(['go-main', 'ollama-main'])

      v = lines.view('s1')
      expect(v.nextAuto?.route).toBe('go')
      expect(v.nextAuto?.reason).toBe('它排第一，有空位')

      // Actual acquire honors order mode.
      const l1 = await lines.acquire('s-ord', new AbortController().signal)
      expect(l1.route).toBe('go')
      l1.finish({ state: 'ok' })

      // Switch to ratio: go=80, ollama=20 -> 5 steps split 4:1.
      lines.setSharePolicy({ mode: 'ratio', weights: { 'go-main': 80, 'ollama-main': 20 } })
      const picks: string[] = []
      for (let i = 0; i < 5; i++) {
        const lease = await lines.acquire(`s-rat-${i}`, new AbortController().signal)
        expect(lease.admit()).toBe(true)
        picks.push(lease.route)
        lease.finish({ state: 'ok' })
      }
      expect(picks.filter(r => r === 'go')).toHaveLength(4)
      expect(picks.filter(r => r === 'ollama')).toHaveLength(1)

      // Ratio weight 0 -> only fallback when others are full.
      lines.setSharePolicy({ mode: 'ratio', weights: { 'go-main': 0, 'ollama-main': 100 } })
      const lZero = await lines.acquire('s-zero', new AbortController().signal)
      expect(lZero.route).toBe('ollama')
      lZero.finish({ state: 'ok' })

      // Reload from disk preserves persisted policy.
      const lines2 = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, check, sharePolicyFile: shareFile })
      expect(lines2.sharePolicy().mode).toBe('ratio')
      expect(lines2.sharePolicy().weights['go-main']).toBe(0)
      lines2.dispose()
    } finally {
      lines.dispose()
    }
  })

  it('writes to fallback share-policy.v1.json and falls back to balance when newer version exists', () => {
    const dir = tempDir()
    const shareFile = join(dir, 'share-policy.json')
    writeFileSync(shareFile, JSON.stringify({ version: 99, mode: 'order' }))
    const store = memStore(twoSubAndOfficialPlan(false))
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, sharePolicyFile: shareFile })
    try {
      expect(lines.sharePolicy().mode).toBe('balance')
      lines.setSharePolicy({ mode: 'order', order: ['ollama-main', 'go-main'] })
      // Original newer-version file is left untouched; v1 writes to fallback file.
      expect(JSON.parse(readFileSync(shareFile, 'utf8')).version).toBe(99)
      expect(JSON.parse(readFileSync(join(dir, 'share-policy.v1.json'), 'utf8')).mode).toBe('order')
    } finally {
      lines.dispose()
    }
  })
})

describe('a-plus · 0.2.25 DeepSeek 官方余额契约、GET /user/balance、402 停用与 bridge-port 投影', () => {
  it('reads GET /user/balance cleanly and degrades gracefully when balance endpoint fails', async () => {
    const fakeCtx = {
      on: () => () => {},
      credentials: { resolve: async () => ({ value: 'sk-test-official' }) },
    } as never
    const reader = createSubscriptionReader(fakeCtx, DEFAULT_REGISTRY)
    const binding = { route: OFFICIAL_BALANCE_ROUTE, ref: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' }
    const profile = { apiKeyEnv: 'DEEPSEEK_API_KEY', api: 'openai-completions', baseURL: 'https://api.deepseek.com/v1' }

    vi.stubGlobal('fetch', async (url: string | URL) => {
      expect(String(url)).toBe('https://api.deepseek.com/user/balance')
      return new Response(JSON.stringify({
        is_available: true,
        balance_infos: [{ currency: 'CNY', total_balance: '123.45' }, { currency: 'USD', total_balance: '10.00' }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const rOk = await reader.read(binding, profile, new AbortController().signal)
    expect(rOk).toMatchObject({ eligible: true, balanceCny: 123.45, balanceUsd: 10 })

    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({
      is_available: false,
      balance_infos: [{ currency: 'CNY', total_balance: '0.00' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const rLow = await reader.read(binding, profile, new AbortController().signal)
    expect(rLow).toMatchObject({ eligible: false, reason: 'OFFICIAL_BALANCE_INSUFFICIENT', balanceCny: 0 })

    vi.stubGlobal('fetch', async () => new Response('down', { status: 500 }))
    const rErr = await reader.read(binding, profile, new AbortController().signal)
    expect(rErr).toMatchObject({ eligible: true, quotaUnknown: true })
  })

  it('defaults official OFF, enables via saveEndpoints, auto-disables on 402, reverts pinned session on disable, and projects into bridge-port', async () => {
    const dir = tempDir()
    const now = Date.UTC(2026, 11, 17, 6, 0, 0)
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const store = memStore(twoSubAndOfficialPlan(false))
    const check = async (ep: EndpointConfig): Promise<LiveBinding> => {
      if (ep.route === OFFICIAL_BALANCE_ROUTE) {
        return {
          ...targetOf(ep), account: 'acct-ds', eligible: true, checkedAt: now, quotaUnknown: true, balanceCny: 42.5,
        }
      }
      // 0.3.0 r2 (SPEC P1): a reading that says used up keeps the line from work, so the subscriptions read healthy here
      // and run out by the quota refusals below, as this contract test means them to.
      return {
        ...targetOf(ep), account: `acct-${ep.route}`, eligible: true, checkedAt: now,
        windows: [{ key: 'rolling', percent: 20, resetsAt: new Date(now + 10 * 3_600_000).toISOString(), status: 'ok' }],
      }
    }

    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, check, sharePolicyFile: join(dir, 'share-policy.json') })
    try {
      await lines.refresh(new AbortController().signal)
      expect(lines.isOfficialEnabled()).toBe(false)
      expect(() => lines.pick('s-off', OFFICIAL_BALANCE_ROUTE)).toThrow(/官方余额没打开/)
      const dispatches = new SubscriptionDispatches()
      expect(dispatches.project(undefined, lines.view('s-off')).lines).toBe(5)

      // Turn official ON with maxConcurrency=4 via the switch (0.3.5: an ordinary save keeps it off).
      lines.save(twoSubAndOfficialPlan(true))
      expect(lines.isOfficialEnabled(), '普通保存（saveEndpoints）不动官方开关').toBe(false)
      lines.save(twoSubAndOfficialPlan(true), true)
      await lines.refresh(new AbortController().signal)
      expect(lines.isOfficialEnabled()).toBe(true)

      const viewOn = lines.view('s-on')
      expect(viewOn.meters[OFFICIAL_BALANCE_ROUTE]?.balanceCny).toBe(42.5)
      // 0.6.13 (INV-04.3): T3's work never pays, so the official balance's seats never count for the Bridge, its switch on.
      expect(dispatches.project(undefined, viewOn).lines).toBe(5)

      // Subscriptions hit quota refusal -> rest -> no subscription seat for the Bridge, and auto falls back to official.
      const sub1 = await lines.acquire('s-on', new AbortController().signal)
      expect(sub1.route).not.toBe(OFFICIAL_BALANCE_ROUTE)
      sub1.finish({ state: 'refused', reason: 'quota' })
      const sub2 = await lines.acquire('s-on', new AbortController().signal)
      expect(sub2.route).not.toBe(OFFICIAL_BALANCE_ROUTE)
      sub2.finish({ state: 'refused', reason: 'quota' })

      expect(dispatches.project(undefined, lines.view('s-on')).lines, 'no subscription seat: none for the Bridge').toBeUndefined()
      const lease = await lines.acquire('s-on', new AbortController().signal)
      expect(lease.route).toBe(OFFICIAL_BALANCE_ROUTE)
      expect(lease.paidApproved).toBe(true)
      // HTTP 402 billing refusal auto-disables official balance cleanly.
      lease.finish({ state: 'refused', reason: 'billing' })

      expect(lines.isOfficialEnabled()).toBe(false)
      const view402 = lines.view('s-on')
      expect(view402.meters[OFFICIAL_BALANCE_ROUTE]?.reason).toBe('官方余额不足')
      expect(dispatches.project(undefined, view402).lines).toBeUndefined()

      // Re-enable official, pin a session, then switch OFF -> session reverts to auto with notice.
      lines.save(twoSubAndOfficialPlan(true), true)
      lines.pick('s-pin', OFFICIAL_BALANCE_ROUTE)
      expect(lines.view('s-pin').pick).toBe(OFFICIAL_BALANCE_ROUTE)
      lines.save(twoSubAndOfficialPlan(false), true)
      expect(lines.view('s-pin').pick).toBe('auto')
      expect(lines.view('s-pin').message).toContain('官方余额')
    } finally {
      lines.dispose()
    }
  })
})
