/**
 * 树内预期路径 tests/r6/v32/rebound-seats.spec.ts（按仓库根相对导入）。
 * 同一订阅行 id 不变，A(opencode-go) 换绑为 B(opencode-go-2)。仅内存假方案/存储与真实 Lines 公开 API；无定时器、无网络。
 * 每次 acquire 挂可控 AbortController，afterEach 统一 abort + dispose；座位用 race 判定，失败时绝不做无界等待。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE as OFF } from '../../../subscription/channels.ts'
import { Lines, type Seat, type Target } from '../../../subscription/lines.ts'

const A = 'opencode-go', B = 'opencode-go-2', ROW = 'go-1'
const cleanups: Array<() => unknown> = []
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) try { fn() } catch { /* keep cleaning */ } })
const target = (ep: EndpointConfig): Target => ({ route: ep.route, provider: ep.providerRef ?? A, model: 'fake-model', baseURL: 'https://fake.invalid/v1' })
const memStore = (p: EndpointPlan): EndpointStore => { let cur = structuredClone(p); return { read: () => structuredClone(cur), save: next => { cur = structuredClone({ ...next, revision: cur.revision + 1 }); return structuredClone(cur) } } }
const initPlan = (): EndpointPlan => ({ revision: 1,
  groups: [{ id: 'go-main', route: 'go', label: 'A', limit: 1 }, { id: 'ds-main', route: OFF, label: '官方', limit: 1 }],
  endpoints: [
    { id: ROW, label: 'A', route: 'go', group: 'go-main', limit: 1, enabled: true, providerRef: A },
    { id: 'ds-1', label: '官方', route: OFF, group: 'ds-main', limit: 1, enabled: false, paidApproved: false, providerRef: 'deepseek' }] })
const make = (): Lines => { const l = new Lines({ store: memStore(initPlan()), registry: DEFAULT_REGISTRY, target }); cleanups.push(() => l.dispose()); return l }
const begin = (l: Lines, sid: string) => {
  const c = new AbortController(); cleanups.push(() => c.abort()); const p = l.acquire(sid, c.signal); void p.catch(() => {})
  return { p, c }
}
const raceSeat = (p: Promise<Seat>): Promise<Seat | 'waiting'> => Promise.race([p, Promise.resolve('waiting' as const)])
async function take(l: Lines, sid: string): Promise<Seat | 'waiting'> {
  const { p, c } = begin(l, sid); const r = await raceSeat(p)
  if (r === 'waiting') { c.abort(); await p.catch(() => {}) }
  return r
}
async function mustTake(l: Lines, sid: string): Promise<Seat> {
  const s = await take(l, sid); if (s === 'waiting') throw Error(`seat not granted: ${sid}`); return s
}
const rowOf = (l: Lines, sid: string) => l.view(sid).endpoints.find(e => e.id === ROW)!
function saveRow(l: Lines, label: string, ref: string): void {
  const p = l.endpointPlan()
  const saved = l.save({ ...p, groups: p.groups.map(g => g.id === 'go-main' ? { ...g, label } : g),
    endpoints: p.endpoints.map(e => e.id === ROW ? { ...e, label, providerRef: ref } : e) })
  expect(saved.endpoints.find(e => e.id === ROW)).toMatchObject({ id: ROW, label, providerRef: ref })
}

describe('同一订阅行换绑 Go 供应商 A → B', () => {
  it('1 已取座未 admit 就换绑：旧 admit() 为 false，finish unsent 后下一次走 B', async () => {
    const l = make()
    const held = await mustTake(l, 'held')
    expect(held).toMatchObject({ endpointId: ROW, provider: A, route: 'go' })
    saveRow(l, 'B', B)
    expect(held.admit()).toBe(false)
    held.finish({ state: 'unsent' })
    expect(l.sharePolicy().counts['go-main'] ?? 0).toBe(0)
    expect(l.seatsOut()).toBe(0)
    const next = await mustTake(l, 'next')
    expect(next).toMatchObject({ endpointId: ROW, provider: B, route: 'go', billing: 'subscription' })
    expect(next.admit()).toBe(true)
    expect(next.receipt()).toMatchObject({ endpointId: ROW, provider: B, label: 'B', route: 'go' })
    next.finish({ state: 'ok' })
  })
  it('2 总限 1：A 已 admit 后换 B，新用户仍等；A 迟到 401 不污染 B、保留原归属且只释放一次；官方启用不抢新会话', async () => {
    const l = make()
    l.setTotalLimit(1)
    const old = await mustTake(l, 'old-user')
    expect(old).toMatchObject({ endpointId: ROW, provider: A, route: 'go', billing: 'subscription' })
    expect(old.admit()).toBe(true)
    saveRow(l, 'B', B)
    expect(old.provider).toBe(A); expect(rowOf(l, 'old-user')).toMatchObject({ inFlight: 1, providerRef: B })
    const { p: waiting } = begin(l, 'new-user'); expect(await raceSeat(waiting)).toBe('waiting')
    old.finish({ state: 'refused', reason: 'auth' }) // A 换绑后才回来的 401
    old.finish({ state: 'ok' }) // 重复 finish 不得再释放一次
    const b = await raceSeat(waiting)
    if (b === 'waiting') throw Error('new user still waiting after A finished')
    expect(b).toMatchObject({ endpointId: ROW, provider: B, route: 'go', billing: 'subscription' })
    expect(b.admit()).toBe(true)
    expect(old.receipt()).toMatchObject({ endpointId: ROW, provider: A, label: 'A', route: 'go', state: 'refused' })
    expect(l.view('old-user').receipts.map(r => [r.provider, r.label, r.state])).toEqual([[A, 'A', 'refused']])
    expect(l.view('new-user').receipts.map(r => [r.provider, r.label, r.state])).toEqual([[B, 'B', 'pending']])
    expect(rowOf(l, 'new-user')).toMatchObject({ state: 'full', checkState: 'ok', inFlight: 1 })
    expect(l.seatsOut()).toBe(1)
    expect(await take(l, 'blocked')).toBe('waiting')
    b.finish({ state: 'ok' }); expect(l.seatsOut()).toBe(0)
    const p = l.endpointPlan(); l.save({ ...p, endpoints: p.endpoints.map(e => e.route === OFF ? { ...e, enabled: true } : e) }, true)
    expect(l.isOfficialEnabled()).toBe(true)
    const fresh = await mustTake(l, 'fresh-user')
    expect(fresh).toMatchObject({ endpointId: ROW, provider: B, route: 'go', billing: 'subscription' })
    expect(fresh.admit()).toBe(true)
    fresh.finish({ state: 'ok' })
  })
  it('3 只改名（同供应商）保留已取座的原许可', async () => {
    const l = make()
    const held = await mustTake(l, 'held')
    expect(held).toMatchObject({ endpointId: ROW, provider: A, route: 'go' })
    saveRow(l, 'A 改名', A)
    expect(held.admit()).toBe(true)
    expect(held.receipt()).toMatchObject({ endpointId: ROW, provider: A, label: 'A', route: 'go' })
    held.finish({ state: 'unsent' }); expect(l.seatsOut()).toBe(0)
  })
})
