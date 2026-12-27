/** K5 · 契约测试：把 DESIGN §13 的 6 条固定在真的 `Lines` 上（现状，改前应为绿）。 */
import { describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'

const sig = () => new AbortController().signal
const ok = { state: 'ok' as const }

function memStore(plan: EndpointPlan) {
  const s = {
    plan: structuredClone(plan),
    read: () => structuredClone(s.plan),
    save: (next: EndpointPlan) => {
      s.plan = structuredClone({ ...next, revision: next.revision + 1 })
      return structuredClone(s.plan)
    },
  }
  return s as EndpointStore & typeof s
}

const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFFICIAL_BALANCE_ROUTE]: { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: EndpointConfig): Target => {
  const t = T[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}

function plan(o: { go?: number; ollama?: number; official?: number } = {}): EndpointPlan {
  const go = o.go ?? 1, ol = o.ollama ?? 1, official = o.official ?? 0
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: Math.max(1, go) },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: Math.max(1, ol) },
      { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: Math.max(1, official) },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: Math.max(1, go), enabled: go > 0, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: Math.max(1, ol), enabled: ol > 0, providerRef: 'ollama-cloud' },
      { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: Math.max(1, official), enabled: official > 0,
        paidApproved: official > 0, providerRef: 'deepseek' },
    ],
  }
}

const make = (p: EndpointPlan, extra: Partial<ConstructorParameters<typeof Lines>[0]> = {}) =>
  new Lines({ store: memStore(p), registry: DEFAULT_REGISTRY, target, ...extra })

describe('K5 lines.ts 契约（DESIGN §13 · 6 条）', () => {
  it('1 admit() 在被调用的那一刻判断线路是否可用，且只能成功一次', async () => {
    const l = make(plan({ go: 0, ollama: 0, official: 1 }))
    try {
      const lease = await l.acquire('s1', sig())
      expect(lease.route).toBe(OFFICIAL_BALANCE_ROUTE)
      // 关开关后，已发出但尚未 admit 的官方租约必须被拒。
      l.save(plan({ go: 0, ollama: 0, official: 0 }), true)
      expect(lease.admit()).toBe(false)
      lease.finish({ state: 'unsent' })

      l.save(plan({ go: 0, ollama: 0, official: 1 }), true)
      const again = await l.acquire('s2', sig())
      expect(again.route).toBe(OFFICIAL_BALANCE_ROUTE)
      expect(again.admit()).toBe(true)
      expect(again.admit()).toBe(false)
      again.finish(ok)
    } finally {
      l.dispose()
    }
  })

  it('2 #read 只对可用的线发起（官方 off 时 check 0 次），余额读数不足时关官方', async () => {
    const calls: Record<string, number> = {}
    const check = vi.fn(async (ep: EndpointConfig): Promise<LiveBinding> => {
      calls[ep.route] = (calls[ep.route] ?? 0) + 1
      const now = Date.now()
      if (ep.route === OFFICIAL_BALANCE_ROUTE) {
        return { ...target(ep), account: 'acct-official', checkedAt: now, eligible: false, reason: 'OFFICIAL_BALANCE_INSUFFICIENT', balanceCny: 0 }
      }
      return {
        ...target(ep), account: `acct-${ep.route}`, checkedAt: now, eligible: true,
        windows: [{ key: 'rolling', percent: 10, resetsAt: new Date(now + 3_600_000).toISOString(), status: 'ok' }],
      }
    })
    const l = make(plan({ go: 1, ollama: 1, official: 0 }), { check })
    try {
      await l.refresh(sig())
      expect(calls['go']).toBeGreaterThan(0)
      expect(calls['ollama']).toBeGreaterThan(0)
      expect(calls[OFFICIAL_BALANCE_ROUTE] ?? 0, '官方 off 时 check 被调用 0 次').toBe(0)

      l.save(plan({ go: 1, ollama: 1, official: 1 }), true)
      await l.refresh(sig())
      expect(calls[OFFICIAL_BALANCE_ROUTE]).toBeGreaterThan(0)
      expect(l.isOfficialEnabled(), 'eligible:false + OFFICIAL_BALANCE_INSUFFICIENT 关官方').toBe(false)
      expect(l.view('panel').meters[OFFICIAL_BALANCE_ROUTE]).toMatchObject({
        eligible: false, reason: '官方余额不足', balanceCny: 0,
      })
    } finally {
      l.dispose()
    }
  })

  it('3 #learn：付费线收到 refused:billing 就关官方', async () => {
    const l = make(plan({ go: 0, ollama: 0, official: 1 }))
    try {
      const lease = await l.acquire('s', sig())
      expect(lease.route).toBe(OFFICIAL_BALANCE_ROUTE)
      lease.finish({ state: 'refused', reason: 'billing' })
      expect(l.isOfficialEnabled()).toBe(false)
      expect(l.endpointPlan().endpoints.find(e => e.route === OFFICIAL_BALANCE_ROUTE)?.enabled).toBe(false)
      expect(l.view('panel').meters[OFFICIAL_BALANCE_ROUTE]).toMatchObject({ eligible: false, reason: '官方余额不足' })
    } finally {
      l.dispose()
    }
  })

  it('4 排序第一键把付费线放在最后，平分份额不计付费线', async () => {
    const l = make(plan({ go: 1, ollama: 1, official: 1 }))
    try {
      const a = await l.acquire('s-a', sig())
      const b = await l.acquire('s-b', sig())
      expect([a.route, b.route].sort()).toEqual(['go', 'ollama'])
      expect(a.route).not.toBe(OFFICIAL_BALANCE_ROUTE)
      expect(b.route).not.toBe(OFFICIAL_BALANCE_ROUTE)
      const c = await l.acquire('s-c', sig())
      expect(c.route, '订阅都占满后才轮到付费线').toBe(OFFICIAL_BALANCE_ROUTE)
      expect(a.admit()).toBe(true)
      expect(b.admit()).toBe(true)
      expect(c.admit()).toBe(true)
      const counts = l.sharePolicy().counts ?? {}
      expect(counts['go-main']).toBe(1)
      expect(counts['ollama-main']).toBe(1)
      expect(counts['ds-main'], '付费线不进平分份额').toBeUndefined()
      a.finish(ok); b.finish(ok); c.finish(ok)
    } finally {
      l.dispose()
    }
  })

  it('5 官方租约带 billing:payg，并在 paidApproved 时带 paidApproved:true', async () => {
    const l = make(plan({ go: 0, ollama: 0, official: 1 }))
    try {
      const lease = await l.acquire('s', sig())
      expect(lease).toMatchObject({
        route: OFFICIAL_BALANCE_ROUTE, endpointId: 'ds-1', provider: 'deepseek', model: 'deepseek-flash',
        baseURL: 'https://api.deepseek.com/v1', billing: 'payg', paidApproved: true,
      })
      lease.finish(ok)
    } finally {
      l.dispose()
    }
  })

  it('6 是否付费由 isOfficialBalanceRoute(route) 决定，与 provider 无关', async () => {
    const accountTarget = (ep: EndpointConfig): Target => ep.route === OFFICIAL_BALANCE_ROUTE
      ? { route: OFFICIAL_BALANCE_ROUTE, provider: 'deepseek-account', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/anthropic' }
      : target(ep)
    const l = make(plan({ go: 0, ollama: 0, official: 1 }), { target: accountTarget })
    try {
      const lease = await l.acquire('s', sig())
      expect(lease.provider).toBe('deepseek-account')
      expect(lease.billing).toBe('payg')
      expect(lease.paidApproved).toBe(true)
      expect(lease.admit()).toBe(true)
      lease.finish({ state: 'refused', reason: 'billing' })
      expect(l.isOfficialEnabled(), 'provider 换成 deepseek-account 仍按付费线处理').toBe(false)
    } finally {
      l.dispose()
    }
  })
})
