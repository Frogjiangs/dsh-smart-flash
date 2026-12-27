import { afterEach, describe, expect, it } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE as OFF } from '../../../subscription/channels.ts'
import { Lines, type Seat, type Target } from '../../../subscription/lines.ts'

const A = 'acct-a', B = 'acct-b', C = 'acct-c'
const ACCOUNTS = [A, B, C] as const
const ROWS = ['go-1', 'go-2', 'go-3'] as const
const cleanups: Array<() => unknown> = []
afterEach(() => { for (const fn of cleanups.splice(0).reverse()) try { fn() } catch { /* keep cleaning */ } })

const target = (ep: EndpointConfig): Target => ({
  route: ep.route,
  provider: ep.providerRef ?? (ep.route === OFF ? 'deepseek' : ''),
  model: 'fake-model',
  baseURL: 'https://fake.invalid/v1',
})
const memStore = (p: EndpointPlan): EndpointStore => {
  let cur = structuredClone(p)
  return {
    read: () => structuredClone(cur),
    save: next => { cur = structuredClone({ ...next, revision: cur.revision + 1 }); return structuredClone(cur) },
  }
}
const make = (p: EndpointPlan): Lines => {
  const l = new Lines({ store: memStore(p), registry: DEFAULT_REGISTRY, target })
  cleanups.push(() => l.dispose())
  return l
}
const official = (): EndpointConfig =>
  ({ id: 'ds-1', label: '模拟官方', route: OFF, group: 'ds-main', limit: 1, enabled: true, paidApproved: true, providerRef: 'deepseek' })

const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}
const shuffle = <T>(r: () => number, xs: readonly T[]): T[] => {
  const out = [...xs]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1))
    const t = out[i]!; out[i] = out[j]!; out[j] = t
  }
  return out
}


/** Reuse the old row for another provider while A is in flight. Row order and bindings vary independently. */
function plan(rows: readonly string[], byRow: Record<string,string>): EndpointPlan {
  return {
    revision: 1,
    groups: [...rows.map(id => ({ id, route: 'go', label: id, limit: 1 })),
      { id: 'ds-main', route: OFF, label: '模拟官方', limit: 1 }],
    endpoints: [...rows.map(id => ({ id, label: id, route: 'go', group: id, limit: 1, enabled: true, providerRef: byRow[id]! })),
      official()],
  }
}

/** 只做一次微任务判定：有空位应立刻给座，绝不轮询等待。 */
async function mustTake(l: Lines, sid: string, signal: AbortSignal, options?: Parameters<Lines['acquire']>[4]): Promise<Seat> {
  const p = l.acquire(sid, signal, undefined, undefined, options)
  void p.catch(() => {})
  const got = await Promise.race([p, Promise.resolve('waiting' as const)])
  if (got === 'waiting') throw Error(`seat not granted immediately: ${sid}`)
  return got
}

describe('同一次请求重试：按订阅绑定排除，旧行可重新使用', () => {
  it('seeded 12: A 已拒绝后换行仍不可选，占旧行的 B/C 可选；优先订阅、不进模拟官方；每次释放全部席位', async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const r = rng(seed)
      const oldRow = ROWS[(seed - 1) % ROWS.length]!
      const accounts = shuffle(r, ACCOUNTS)
      const byRow: Record<string, string> = {}
      ROWS.forEach((id, i) => { byRow[id] = accounts[i]! })
      const oldOccupant = seed % 2 === 0 ? C : B
      if (byRow[oldRow] !== oldOccupant) {
        const other = ROWS.find(id => byRow[id] === oldOccupant)!
        const moved = byRow[oldRow]!
        byRow[oldRow] = oldOccupant
        byRow[other] = moved
      }
      expect(byRow[oldRow], `seed ${seed}: 旧行交给 B/C，A 换走`).toBe(oldOccupant)
      expect(oldOccupant).not.toBe(A)
      const rowOrder = shuffle(r, ROWS)
      const l = make(plan([oldRow], { [oldRow]: A }))
      const ac = new AbortController()
      cleanups.push(() => ac.abort())
      const sid = 'retry-' + seed
      const first = await mustTake(l, sid, ac.signal)
      expect(first).toMatchObject({ endpointId: oldRow, route: 'go', provider: A, billing: 'subscription' })
      expect(first.admit()).toBe(true)
      l.save(plan(rowOrder, byRow))
      first.finish({ state: 'refused', reason: 'auth' })
      expect(l.seatsOut()).toBe(0)
      expect(l.isOfficialEnabled()).toBe(true)

      // The other healthy row is excluded independently. The only eligible subscription is now on oldRow.
      const other = ROWS.find(id => id !== oldRow && byRow[id] !== A)!
      const ask = {
        excludeEndpoints: [oldRow, other],
        refusedSubscriptions: [{ endpointId: oldRow, route: first.route, provider: first.provider }],
        avoidEndpoints: [oldRow], avoidRoutes: [first.route],
      }
      const seat = await mustTake(l, sid, ac.signal, ask)
      try {
        expect(seat, 'seed '+seed).toMatchObject({
          endpointId: oldRow, route: 'go', provider: oldOccupant, billing: 'subscription',
        })
        expect(seat.admit()).toBe(true)
      } finally {
        seat.finish({ state: 'cancelled' })
      }
      // A moved to another id. Even as the only subscription left it must not be admitted for this step.
      l.save(plan(ROWS.filter(id => byRow[id] === A), byRow))
      await expect(l.acquire(sid, ac.signal, A, undefined, { ...ask, subscriptionOnly: true })).rejects.toMatchObject({ code: 'SMART_FLASH_LIVE_NO_ROUTE' })
      expect(l.seatsOut()).toBe(0)
      expect(l.queued()).toBe(0)
    }
  })

  it('只传原 excludeEndpoints、不传 refusedSubscriptions：仍只按行 id 排除，同账号其他行可用', async () => {
    const plan: EndpointPlan = {
      revision: 1,
      groups: [{ id: 'go-a', route: 'go', label: 'A', limit: 2 }],
      endpoints: ['go-1', 'go-2'].map(id => ({ id, label: id, route: 'go', group: 'go-a', limit: 1, enabled: true, providerRef: A })),
    }
    const l = make(plan)
    const ac = new AbortController()
    cleanups.push(() => ac.abort())
    const seat = await mustTake(l, 'old-exclude', ac.signal, { excludeEndpoints: ['go-1'] })
    try {
      expect(seat).toMatchObject({ endpointId: 'go-2', route: 'go', provider: A, billing: 'subscription' })
      expect(seat.admit()).toBe(true)
    } finally {
      seat.finish({ state: 'cancelled' })
    }
    expect(l.seatsOut()).toBe(0)
    expect(l.queued()).toBe(0)
  })
})
