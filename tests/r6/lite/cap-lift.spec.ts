/** 0.3.0 cap lift · stacking many proxy subscription accounts meets no cap of Smart Flash's own. Each block is red on the
 * 0.3.0 candidate before the lift (24 accounts, 64 keys, 64 per line, a total cap of 12, 8 per provider, 64 state-file
 * entries) and green after it. Only a technical bound (LIMIT_GUARD, 10000) is left against malformed input; the owner's
 * 总并行路数上限, a limit the provider states (Ollama's 3) and real 429s are what hold concurrency back. The official
 * balance keeps its switch: off is no traffic, whatever its number. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import {
  LIMIT_GUARD, validateEndpoints, type EndpointConfig, type EndpointPlan, type EndpointStore, type PoolGroup,
} from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, DEFAULT_ROUTE_SAFETY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { asLiveView, capacityOf } from '../../../subscription/client-live.tsx'
import { Lines, WAIT, validateSharePolicyInput, type Seat, type Target } from '../../../subscription/lines.ts'

const SAVED = { ...WAIT }
beforeEach(() => { WAIT.restMs = 20; WAIT.restMaxMs = 200; WAIT.attendedMs = 4_000; WAIT.unattendedMs = 4_000 })
afterEach(() => { Object.assign(WAIT, SAVED) })
const temps: string[] = []
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }) })
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'cap-lift-'))
  temps.push(d)
  return d
}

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
const sig = () => new AbortController().signal
const ok = { state: 'ok' as const, metrics: { ttftMs: 300, genMs: 300, totalMs: 600, outputTokens: 50 } }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

type Stack = {
  /** Keys (DSH providers) of account `a` (1-based). */
  keys?: (a: number) => number
  /** Each Go key's own limit (and default account limit when groupLimit is omitted). */
  limit?: number
  /** Account-level group hard cap for account `a` (INV-01a/b ACCOUNT_LEVEL_CAP). */
  groupLimit?: (a: number) => number
  /** Ollama accounts, each at the 3 Ollama states (limitSource 'official'); none: one, off. */
  ollama?: number
  reset?: boolean
  official?: { on: boolean; limit: number }
}
/** `accounts` Go accounts, then Ollama, the legacy row a plan keeps and the official balance (off unless asked). */
function stacked(accounts: number, o: Stack = {}): EndpointPlan {
  const keys = o.keys ?? (() => 1), limit = o.limit ?? 1, groupLimit = o.groupLimit ?? (() => limit)
  const groups: PoolGroup[] = [], endpoints: EndpointConfig[] = []
  for (let a = 1; a <= accounts; a++) {
    groups.push({ id: `go-a${a}`, route: 'go', label: `Go ${a}`, limit: groupLimit(a), ...o.reset ? { monthlyResetDay: (a % 28) + 1 } : {} })
    for (let k = 1; k <= keys(a); k++) {
      endpoints.push({
        id: `go-a${a}-k${k}`, label: `Go ${a}-${k}`, route: 'go', group: `go-a${a}`, limit, enabled: true,
        providerRef: `opencode-go-a${a}-k${k}`,
      })
    }
  }
  const ollama = o.ollama ?? 0
  for (let a = 1; a <= Math.max(1, ollama); a++) {
    groups.push({ id: `ollama-a${a}`, route: 'ollama', label: `Ollama ${a}`, limit: 3, limitSource: 'official' })
    endpoints.push({
      id: `ollama-a${a}-k1`, label: `Ollama ${a}`, route: 'ollama', group: `ollama-a${a}`, limit: 3, limitSource: 'official',
      enabled: ollama > 0, providerRef: `ollama-cloud-a${a}`,
    })
  }
  const official = o.official ?? { on: false, limit: 4 }
  groups.push(
    { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
    { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: official.limit },
  )
  endpoints.push(
    { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
    {
      id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: official.limit, enabled: official.on,
      paidApproved: official.on, providerRef: 'deepseek',
    },
  )
  return { revision: 0, groups, endpoints }
}
/** 30 accounts, 80 keys: the first 20 accounts hold 3 keys (group cap 3), the other 10 hold 2 (group cap 2), 1 per key. */
const wide = () => stacked(30, { keys: a => a <= 20 ? 3 : 2, groupLimit: a => a <= 20 ? 3 : 2 })
const goKeys = (p: EndpointPlan) => p.endpoints.filter(e => e.route === 'go').length

describe('the bound is a technical one', () => {
  it('one number everywhere, JSON-safe, on every channel', () => {
    expect(LIMIT_GUARD).toBe(10_000)
    expect(Number.isSafeInteger(LIMIT_GUARD)).toBe(true)
    expect(JSON.parse(JSON.stringify({ n: LIMIT_GUARD })).n).toBe(LIMIT_GUARD)
    expect(DEFAULT_ROUTE_SAFETY).toBe(LIMIT_GUARD)
    for (const ch of DEFAULT_REGISTRY.list()) expect(ch.safetyLimit, ch.id).toBe(LIMIT_GUARD)
  })
})

describe('accounts and keys: 30 accounts / 80 keys are read, written and routed', () => {
  it('validateEndpoints takes 30 + 3 accounts and 80 + 3 keys; per-line 1..10000; refuses 0, fractions, past the bound', () => {
    const p = wide()
    expect(p.groups).toHaveLength(33)
    expect(p.endpoints).toHaveLength(83)
    expect(validateEndpoints(p)).toEqual(p)
    const high = stacked(1, { limit: LIMIT_GUARD })
    expect(validateEndpoints(high).endpoints[0]!.limit).toBe(LIMIT_GUARD)
    for (const bad of [0, -1, 1.5, LIMIT_GUARD + 1]) {
      const p2 = stacked(1, { limit: 2 })
      p2.endpoints[0]!.limit = bad
      expect(() => validateEndpoints(p2), String(bad)).toThrow(/正整数/)
    }
    const huge = { revision: 0, groups: Array.from({ length: LIMIT_GUARD + 1 }, () => ({})), endpoints: [] }
    expect(() => validateEndpoints(huge)).toThrow('数量不正确')
  })

  it('endpoints.sqlite keeps 70 accounts and their 70 reset days across a reopen (64 reset days used to be the end), and 30 / 80', () => {
    const dir = tmp()
    const file = join(dir, 'endpoints.sqlite')
    const plan = stacked(70, { reset: true })
    let store = new LocalEndpointStore(file)
    const saved = store.save(plan)
    expect(saved.revision).toBe(1)
    store.close()
    store = new LocalEndpointStore(file)
    const back = store.read()
    expect(store.unreadable).toBe(false)
    expect(back.groups.filter(g => g.route === 'go')).toHaveLength(70)
    expect(back.endpoints.filter(e => e.route === 'go')).toHaveLength(70)
    for (let a = 1; a <= 70; a++) expect(back.groups.find(g => g.id === `go-a${a}`)?.monthlyResetDay, `go-a${a}`).toBe((a % 28) + 1)
    const days = JSON.parse(readFileSync(join(dir, 'endpoints.monthly-resets.json'), 'utf8')) as { groups: Record<string, number> }
    expect(Object.keys(days.groups)).toHaveLength(70)
    store.close()
    // The wide plan too: 30 accounts, 80 keys, through the store and back.
    const dir2 = tmp()
    const file2 = join(dir2, 'endpoints.sqlite')
    let s2 = new LocalEndpointStore(file2)
    s2.save(wide())
    s2.close()
    s2 = new LocalEndpointStore(file2)
    expect(goKeys(s2.read())).toBe(80)
    s2.close()
  })

  it('80 keys take 80 requests at once, each on its own key; the 81st waits; every seat comes back', async () => {
    const lines = new Lines({ store: memStore(wide()), registry: DEFAULT_REGISTRY, target })
    const seats: Seat[] = await Promise.all(Array.from({ length: 80 }, (_, i) => lines.acquire(`s${i}`, sig())))
    expect(new Set(seats.map(s => s.endpointId)).size).toBe(80)
    expect(seats.every(s => s.route === 'go')).toBe(true)
    expect(lines.view('s0').capacity).toMatchObject({ totalLimit: 80, totalInFlight: 80, totalEffectiveLimit: 80 })
    const ac = new AbortController()
    let got = false
    const more = lines.acquire('s80', ac.signal).then(s => { got = true; s.finish({ state: 'cancelled' }) }, () => {})
    await sleep(30)
    expect(got).toBe(false)
    expect(lines.queued()).toBe(1)
    ac.abort()
    await more
    for (const s of seats) {
      s.admit()
      s.finish(ok)
    }
    expect(lines.seatsOut()).toBe(0)
    expect(lines.queued()).toBe(0)
    lines.dispose()
  })
})

describe('总并行路数上限: any positive number the owner sets, nothing of its own', () => {
  it('50 is taken, written and read back as 50; 0 / -1 / 1.5 / NaN / past the bound are refused; null is 自动', () => {
    const dir = tmp()
    const modesFile = join(dir, 'limit-modes.json')
    const lines = new Lines({ store: memStore(wide()), registry: DEFAULT_REGISTRY, target, modesFile })
    lines.setTotalLimit(50)
    expect(lines.totalLimit()).toBe(50)
    expect(lines.view('s').capacity).toMatchObject({ totalLimit: 80, userTotalLimit: 50, totalEffectiveLimit: 50 })
    expect(JSON.parse(readFileSync(modesFile, 'utf8'))).toMatchObject({ version: 1, totalLimit: 50 })
    for (const bad of [0, -1, 1.5, Number.NaN, LIMIT_GUARD + 1]) {
      expect(() => lines.setTotalLimit(bad), String(bad)).toThrow('合计上限请填正整数，或选自动。')
    }
    expect(lines.totalLimit()).toBe(50)
    lines.setTotalLimit(LIMIT_GUARD)
    expect(lines.totalLimit()).toBe(LIMIT_GUARD)
    lines.dispose()
    writeFileSync(modesFile, JSON.stringify({ version: 1, groups: {}, endpoints: {}, totalLimit: 50 }))
    const again = new Lines({ store: memStore(wide()), registry: DEFAULT_REGISTRY, target, modesFile })
    expect(again.totalLimit()).toBe(50)
    again.setTotalLimit(null)
    expect(again.totalLimit()).toBeUndefined()
    again.dispose()
  })

  it('a cap of 50 holds the 51st request back while 50 run', async () => {
    const lines = new Lines({ store: memStore(wide()), registry: DEFAULT_REGISTRY, target })
    lines.setTotalLimit(50)
    const seats = await Promise.all(Array.from({ length: 50 }, (_, i) => lines.acquire(`s${i}`, sig())))
    const ac = new AbortController()
    let got = undefined as Seat | undefined
    const more = lines.acquire('s50', ac.signal).then(s => { got = s }, () => {})
    await sleep(30)
    expect(got).toBeUndefined()
    seats[0]!.finish({ state: 'cancelled' })
    await sleep(30)
    expect(got?.route).toBe('go')
    got?.finish({ state: 'cancelled' })
    for (const s of seats.slice(1)) s.finish({ state: 'cancelled' })
    ac.abort()
    await more
    lines.dispose()
  })

  it('「固定 N 路」 takes 100 (it used to stop at 64); 0 / 1.5 / past the bound are refused', () => {
    const lines = new Lines({ store: memStore(stacked(2, { limit: 2 })), registry: DEFAULT_REGISTRY, target })
    lines.setLimitMode('go-a1', 'fixed', 100)
    expect(lines.view('s').groups.find(g => g.id === 'go-a1')).toMatchObject({ limitMode: 'fixed', limit: 100 })
    for (const bad of [0, 1.5, LIMIT_GUARD + 1]) {
      expect(() => lines.setLimitMode('go-a2', 'fixed', bad), String(bad)).toThrow('最多同时几条，请填正整数。')
    }
    lines.dispose()
  })
})

describe('one provider, many accounts: never cut to 8, never yellow', () => {
  it('5 Go accounts × 2 = 10 seats at once on the Host, and the panel shows 10 with no 「母商上限」', async () => {
    const lines = new Lines({ store: memStore(stacked(5, { limit: 2 })), registry: DEFAULT_REGISTRY, target })
    const seats = await Promise.all(Array.from({ length: 10 }, (_, i) => lines.acquire(`s${i}`, sig())))
    expect(seats.every(s => s.route === 'go')).toBe(true)
    expect(lines.view('s0').capacity).toMatchObject({ totalLimit: 10, totalInFlight: 10, totalEffectiveLimit: 10 })
    const cap = capacityOf(asLiveView(JSON.parse(JSON.stringify(lines.view('s0')))))
    expect(cap.routes.go).toMatchObject({ configuredLimit: 10, effectiveLimit: 10, cappedBySafety: false })
    expect(cap.totalEffectiveLimit).toBe(10)
    expect(cap.userTotalLimit).toBeUndefined()
    for (const s of seats) s.finish({ state: 'cancelled' })
    lines.dispose()
  })

  it('5 Ollama accounts at the 3 Ollama states: 15 at once, none learns past its 3', async () => {
    WAIT.probeGapMs = 0
    const lines = new Lines({ store: memStore(stacked(0, { ollama: 5 })), registry: DEFAULT_REGISTRY, target })
    for (let round = 0; round < 6; round++) {
      const seats = await Promise.all(Array.from({ length: 15 }, (_, i) => lines.acquire(`r${round}-${i}`, sig())))
      expect(new Set(seats.map(s => s.endpointId)).size).toBe(5)
      for (const s of seats) {
        s.admit()
        s.finish(ok)
      }
    }
    const v = lines.view('s')
    for (let a = 1; a <= 5; a++) expect(v.endpoints.find(e => e.id === `ollama-a${a}-k1`)?.limit, `ollama-a${a}`).toBe(3)
    const cap = capacityOf(asLiveView(JSON.parse(JSON.stringify(v))))
    expect(cap.routes.ollama).toMatchObject({ effectiveLimit: 15, cappedBySafety: false })
    lines.dispose()
  })

  it('a line configured above 8 runs at its full cap, never climbs upward past it (INV-03a), and a real 429 still takes a seat back', async () => {
    WAIT.probeGapMs = 0
    const lines = new Lines({ store: memStore(stacked(1, { limit: 10 })), registry: DEFAULT_REGISTRY, target })
    const limitOf = () => lines.view('s').endpoints.find(e => e.id === 'go-a1-k1')!.limit
    expect(limitOf()).toBe(10)
    for (let round = 0; round < 12; round++) {
      const n = limitOf()
      const seats = await Promise.all(Array.from({ length: n }, (_, i) => lines.acquire(`r${round}-${i}`, sig())))
      for (const s of seats) {
        s.admit()
        s.finish(ok)
      }
    }
    expect(limitOf(), '0.5.0 INV-03a: auto mode never climbs past configured ceiling 10').toBe(10)
    // Downward protection valve: a rate refusal while busy takes exactly one seat back.
    const three = await Promise.all([1, 2, 3].map(i => lines.acquire(`b${i}`, sig())))
    three[0]!.finish({ state: 'refused', reason: 'rate', retryMs: 40 })
    expect(limitOf()).toBe(9)
    three[1]!.finish(ok)
    three[2]!.finish(ok)
    lines.dispose()
  })
})

describe('state files name every account', () => {
  it('「平时怎么分」 keeps 70 weights and a 70-long order, in memory and in share-policy.json (64 used to be the end)', () => {
    const ids = Array.from({ length: 70 }, (_, i) => `go-a${i + 1}`)
    const weights = Object.fromEntries(ids.map((id, i) => [id, (i % 10) * 10]))
    const input = validateSharePolicyInput({ mode: 'ratio', weights, order: ids })
    expect(Object.keys(input.weights)).toHaveLength(70)
    expect(input.order).toHaveLength(70)
    const dir = tmp()
    const sharePolicyFile = join(dir, 'share-policy.json')
    const lines = new Lines({ store: memStore(stacked(70)), registry: DEFAULT_REGISTRY, target, sharePolicyFile })
    const set = lines.setSharePolicy({ mode: 'ratio', weights, order: ids })
    expect(Object.keys(set.weights)).toHaveLength(70)
    expect(set.order).toEqual(ids)
    lines.dispose()
    const again = new Lines({ store: memStore(stacked(70)), registry: DEFAULT_REGISTRY, target, sharePolicyFile })
    expect(again.sharePolicy().order).toEqual(ids)
    expect(Object.keys(again.sharePolicy().weights)).toHaveLength(70)
    again.dispose()
  })

  it('share-policy.json a newer version wrote after start is never overwritten: ours goes to share-policy.v1.json', () => {
    const dir = tmp()
    const sharePolicyFile = join(dir, 'share-policy.json')
    const lines = new Lines({ store: memStore(stacked(2)), registry: DEFAULT_REGISTRY, target, sharePolicyFile })
    lines.setSharePolicy({ mode: 'order', order: ['go-a2', 'go-a1'] })
    expect(JSON.parse(readFileSync(sharePolicyFile, 'utf8'))).toMatchObject({ version: 1, mode: 'order' })
    const newer = JSON.stringify({ version: 2, mode: 'balance', future: 'keep-me' })
    writeFileSync(sharePolicyFile, newer)
    lines.setSharePolicy({ mode: 'ratio', weights: { 'go-a1': 70, 'go-a2': 30 } })
    expect(readFileSync(sharePolicyFile, 'utf8')).toBe(newer)
    expect(JSON.parse(readFileSync(join(dir, 'share-policy.v1.json'), 'utf8'))).toMatchObject({ version: 1, mode: 'ratio' })
    lines.dispose()
  })
})

describe('red lines stay: the official balance off is no traffic, whatever its number', () => {
  it('off with 500 as its number: no seat ever on it; on without consent on record: still off', async () => {
    for (const plan of [
      stacked(1, { limit: 1, official: { on: false, limit: 500 } }),
      (() => { const p = stacked(1, { limit: 1, official: { on: false, limit: 500 } }); p.endpoints.at(-1)!.enabled = true; return p })(),
    ]) {
      const lines = new Lines({ store: memStore(plan), registry: DEFAULT_REGISTRY, target })
      expect(lines.isOfficialEnabled()).toBe(false)
      expect(lines.view('s').capacity?.totalLimit).toBe(1)
      const first = await lines.acquire('a', sig())
      expect(first.route).toBe('go')
      const ac = new AbortController()
      let got = undefined as Seat | undefined
      const more = lines.acquire('b', ac.signal).then(s => { got = s }, () => {})
      await sleep(30)
      expect(got, 'Go full and the official balance off: it waits, never pays').toBeUndefined()
      ac.abort()
      await more
      first.finish({ state: 'cancelled' })
      lines.dispose()
    }
  })

  it('on with consent: the owner\'s 100 is its number (no 64 of its own), and a free subscription still goes first', async () => {
    const lines = new Lines({ store: memStore(stacked(1, { limit: 1, official: { on: true, limit: 100 } })), registry: DEFAULT_REGISTRY, target })
    expect(lines.isOfficialEnabled()).toBe(true)
    expect(lines.view('s').endpoints.find(e => e.id === 'ds-1')).toMatchObject({ limit: 100, limitMode: 'fixed' })
    const first = await lines.acquire('a', sig())
    expect(first.route).toBe('go')
    first.finish({ state: 'cancelled' })
    lines.dispose()
  })
})
