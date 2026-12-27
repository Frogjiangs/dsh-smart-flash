/** Expected path in tree: tests/r6/v32/rebound-meter.spec.ts
 * 同一 Go 端点 id/group 换绑 A→B：A 的不足、未决与迟到读数不算到 B；B 主动刷新先完成且不被污染。
 * 同账号仅改名、改并发、隐式默认→显式默认不算换绑，已用尽额度与 401 告警保留。纯内存替身，不联网。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE as OFF } from '../../../subscription/channels.ts'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { Lines, type Target } from '../../../subscription/lines.ts'

const A = 'opencode-go', B = 'opencode-go-2', BASE = Date.UTC(2026, 11, 20, 9)
const sig = () => new AbortController().signal
const flush = () => new Promise<void>(r => setImmediate(r))
const cleanups: Array<() => unknown> = []
const target = (ep: EndpointConfig): Target => ({ route: ep.route, provider: ep.providerRef ?? DEFAULT_REGISTRY.get(ep.route)?.defaultProvider ?? 'none', model: 'm', baseURL: 'https://fake.invalid/v1' })
const bind = (ep: EndpointConfig, m: Partial<LiveBinding>): LiveBinding => ({ ...target(ep), account: 'fake', eligible: true, checkedAt: Date.now(), ...m })
const meter = (eligible: boolean, percent: number): Partial<LiveBinding> => ({ eligible, windows: [{ key: 'monthly', percent, status: 'ok', resetsAt: new Date(Date.now() + 3_600_000).toISOString() }] })
const plan = (providerRef?: string): EndpointPlan => ({ revision: 1,
  groups: [{ id: 'g', route: 'go', label: 'G', limit: 1 }, { id: 'd', route: OFF, label: '官方', limit: 1 }],
  endpoints: [
    { id: 'e', route: 'go', group: 'g', label: 'G', limit: 1, enabled: true, ...(providerRef === undefined ? {} : { providerRef }) },
    { id: 'o', route: OFF, group: 'd', label: '官方', limit: 1, enabled: true, paidApproved: true, providerRef: 'deepseek' },
  ],
})
type Check = NonNullable<ConstructorParameters<typeof Lines>[0]['check']>
type Pending = { ep: EndpointConfig; resolve: (b: LiveBinding) => void }
function setup(providerRef?: string) {
  let stored = structuredClone(plan(providerRef))
  const store: EndpointStore = { read: () => structuredClone(stored), save: next => { stored = structuredClone({ ...next, revision: next.revision + 1 }); return structuredClone(stored) } }
  const calls: Record<string, Pending[]> = {}
  const check: Check = ep => ep.route !== 'go' ? Promise.resolve(bind(ep, { eligible: true, quotaUnknown: true }))
    : new Promise<LiveBinding>(resolve => { (calls[ep.providerRef ?? ''] ??= []).push({ ep: structuredClone(ep), resolve }) })
  const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target, check })
  cleanups.push(() => lines.dispose())
  return { lines, calls }
}
const goRow = (l: Lines, session = 's') => l.view(session).endpoints.find(e => e.id === 'e')

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(BASE) })
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) try { fn() } catch {}; vi.useRealTimers() })

describe('Go 同 id/group 换绑后的读数归属', () => {
  it('A 曾额度不足且有一笔未决读取；换绑 B 后 B 主动刷新先完成，迟到 A 不覆盖 B 的读数与路由', async () => {
    const { lines, calls } = setup(A)
    lines.seen(); await flush()
    const a0 = calls[A]![0]!
    a0.resolve(bind(a0.ep, meter(false, 100))); await flush()
    expect(goRow(lines)).toMatchObject({ state: 'cooldown', reason: '额度用完' })
    vi.setSystemTime(BASE + 61_000); lines.seen(); await flush()
    const staleA = calls[A]![1]!
    const p = lines.endpointPlan()
    expect(p.endpoints.find(e => e.id === 'e')?.group).toBe('g')
    p.endpoints.find(e => e.id === 'e')!.providerRef = B
    lines.save(p)

    const refreshed = lines.refresh(); await flush()
    const b0 = calls[B]?.[0]; let bBeforeA = false
    if (b0) {
      expect([b0.ep.id, b0.ep.group, b0.ep.providerRef]).toEqual(['e', 'g', B])
      b0.resolve(bind(b0.ep, meter(true, 10))); await flush(); await refreshed; bBeforeA = true
    }
    staleA.resolve(bind(staleA.ep, meter(false, 100))); await flush(); await refreshed

    const v = lines.view('fresh')
    expect(bBeforeA, 'B 的主动刷新应先于旧 A 完成').toBe(true)
    expect(v.meters.go).toMatchObject({ eligible: true })
    expect(v.meters.go?.windows?.[0]).toMatchObject({ percent: 10, status: 'ok' })
    expect(goRow(lines, 'fresh')).toMatchObject({ providerRef: B, state: 'ready', checkState: 'ok' })
    expect(v.nextAuto?.route).toBe('go')
    const seat = await lines.acquire('fresh', sig())
    expect([seat.route, seat.provider, seat.endpointId]).toEqual(['go', B, 'e'])
    expect(seat.admit()).toBe(true); seat.finish({ state: 'unsent' })
  })

  it('同账号仅改名、改并发、隐式默认改显式默认：不清掉已用尽额度和 401 告警', async () => {
    const edits: Array<{ name: string; initial?: string; edit: (l: Lines) => void; took: (e: EndpointConfig) => void }> = [
      { name: '改名', initial: A, edit: l => { const p = l.endpointPlan(); p.endpoints.find(e => e.id === 'e')!.label = 'G2'; l.save(p) }, took: e => expect(e.label).toBe('G2') },
      { name: '改并发', initial: A, edit: l => l.setLimitMode('g', 'fixed', 2), took: e => expect(e.limit).toBe(2) },
      { name: '隐式默认→显式默认', edit: l => { const p = l.endpointPlan(); p.endpoints.find(e => e.id === 'e')!.providerRef = A; l.save(p) }, took: e => expect(e.providerRef).toBe(A) },
    ]
    for (const c of edits) {
      const { lines, calls } = setup(c.initial)
      const seat = await lines.acquire('s', sig()); await flush()
      const pending = calls[c.initial ?? '']![0]!
      expect(seat.admit()).toBe(true); seat.finish({ state: 'refused', reason: 'auth' })
      pending.resolve(bind(pending.ep, meter(false, 100))); await flush()
      const held = () => {
        const v = lines.view('s'), row = goRow(lines)
        expect(row, c.name).toMatchObject({ state: 'cooldown', checkState: 'fail' })
        expect(row?.reason, c.name).toMatch(/密钥无效/)
        expect(v.meters.go, c.name).toMatchObject({ eligible: false })
        expect(v.groups.find(g => g.id === 'g')?.retryAtMs, c.name).toBeGreaterThan(Date.now())
        expect(v.nextAuto?.route, c.name).toBe(OFF)
      }
      held(); c.edit(lines); c.took(goRow(lines)!); held()
      const next = await lines.acquire('fresh', sig())
      expect([next.route, next.provider], c.name).toEqual([OFF, 'deepseek'])
      expect(next.admit()).toBe(true); next.finish({ state: 'unsent' })
    }
  })
})
