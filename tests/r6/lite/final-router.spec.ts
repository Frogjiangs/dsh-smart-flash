/** a-plus final polish, router level (Lines): each block is a red-then-green exam for one finding of
 * audit-a-opus (P0-C/D/E, P1, P2) or audit-a (R2, R5, R7a, R9), plus the win-compat contracts the router owns
 * (not set up, a bad key, a reset far away) and the 0.2.25/0.2.26 limit-modes.json state. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { stopwatch } from '../clock.ts'
import { LIMIT_GUARD, type EndpointConfig, type EndpointPlan, type EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { Lines, WAIT, type Target } from '../../../subscription/lines.ts'

const SAVED = { ...WAIT }
beforeEach(() => { WAIT.restMs = 20; WAIT.restMaxMs = 200; WAIT.attendedMs = 4_000; WAIT.unattendedMs = 4_000 })
afterEach(() => { Object.assign(WAIT, SAVED) })
const temps: string[] = []
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }) })
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'a-plus-final-'))
  temps.push(d)
  return d
}

function memStore(plan: EndpointPlan) {
  const s = {
    plan: structuredClone(plan), busy: false,
    read: () => structuredClone(s.plan),
    save: (next: EndpointPlan) => {
      if (s.busy) throw Object.assign(Error('database is locked'), { code: 'ERR_SQLITE_ERROR' })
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
function plan(official: boolean, goLimit = 1, ollama = false, extra: Partial<Record<'go2', number>> = {}): EndpointPlan {
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: goLimit },
      ...extra.go2 !== undefined ? [{ id: 'go-g2', route: 'go', label: 'Go 2', limit: extra.go2 }] : [],
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 4 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: goLimit, enabled: true, providerRef: 'opencode-go' },
      ...extra.go2 !== undefined
        ? [{ id: 'go-2', label: 'Go 2', route: 'go', group: 'go-g2', limit: extra.go2, enabled: true, providerRef: 'opencode-go-2' }] : [],
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: ollama, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 4, enabled: official, paidApproved: official, providerRef: 'deepseek' },
    ],
  }
}
const sig = () => new AbortController().signal
const ok = { state: 'ok' as const, metrics: { ttftMs: 300, genMs: 300, totalMs: 600, outputTokens: 50 } }

describe('P0-C · T3 never pins a session to the official balance', () => {
  it('a T3 pick of the official line is refused even with the switch on; the owner may still pick it', () => {
    const lines = new Lines({ store: memStore(plan(true)), registry: DEFAULT_REGISTRY, target })
    expect(() => lines.pick('owner', OFFICIAL_BALANCE_ROUTE, 't3')).toThrow(/T3 只能选「自动」或已打开的订阅线路/)
    expect(lines.view('owner').pick).toBe('auto')
    lines.pick('owner', OFFICIAL_BALANCE_ROUTE, 'user')
    expect(lines.view('owner').pick).toBe(OFFICIAL_BALANCE_ROUTE)
    lines.pick('owner', 'go', 't3')
    expect(lines.view('owner').pick).toBe('go')
    lines.dispose()
  })
})

describe('P1 · a session the Bridge observes stays on subscriptions (bridge-port subscriptionOnly)', () => {
  it('with the only Go seat taken and the official switch on, the marked session waits instead of paying', async () => {
    const lines = new Lines({ store: memStore(plan(true, 1)), registry: DEFAULT_REGISTRY, target })
    const owner = await lines.acquire('owner', sig())
    expect(owner.route).toBe('go')
    const stop = lines.requireSubscription('t3-job')
    const ac = new AbortController()
    let got: string | undefined
    void lines.acquire('t3-job', ac.signal).then(s => { got = s.route; s.finish({ state: 'cancelled' }) }, () => {})
    await new Promise(r => setTimeout(r, 50))
    expect(got).toBeUndefined()
    owner.finish(ok)
    await new Promise(r => setTimeout(r, 20))
    expect(got).toBe('go')
    stop()
    lines.dispose()
  })
})

describe('R9 · a long request is never moved onto the official line for its length', () => {
  const windows = (go: number, official: number | undefined) => (ep: EndpointConfig) =>
    ep.route === 'go' ? go : ep.route === OFFICIAL_BALANCE_ROUTE ? official : undefined
  it('pinned Go, request past Go\'s window, official window 1M: stays on Go (DSH compacts)', async () => {
    const lines = new Lines({ store: memStore(plan(true, 2)), registry: DEFAULT_REGISTRY, target, contextWindow: windows(128_000, 1_000_000) })
    lines.pick('s', 'go', 'user')
    const seat = await lines.acquire('s', sig(), undefined, undefined, { minContextTokens: 140_000 })
    expect(seat.route).toBe('go')
    seat.finish({ state: 'cancelled' })
    lines.dispose()
  })
  it('auto, Go idle, the official window unknown or larger: Go', async () => {
    for (const official of [undefined, 1_000_000]) {
      const lines = new Lines({ store: memStore(plan(true, 2)), registry: DEFAULT_REGISTRY, target, contextWindow: windows(128_000, official) })
      const seat = await lines.acquire('s', sig(), undefined, undefined, { minContextTokens: 140_000 })
      expect(seat.route).toBe('go')
      seat.finish({ state: 'cancelled' })
      lines.dispose()
    }
  })
  it('a subscription that fits is preferred; with it full the official line may still take the overflow', async () => {
    const lines = new Lines({
      store: memStore(plan(true, 1, true)), registry: DEFAULT_REGISTRY, target,
      contextWindow: ep => ep.route === 'go' ? 400_000 : ep.route === 'ollama' ? 128_000 : 1_000_000,
    })
    const first = await lines.acquire('s', sig(), undefined, undefined, { minContextTokens: 140_000 })
    expect(first.route).toBe('go')
    const second = await lines.acquire('s2', sig(), undefined, undefined, { minContextTokens: 140_000 })
    expect(second.route).toBe(OFFICIAL_BALANCE_ROUTE)
    first.finish({ state: 'cancelled' })
    second.finish({ state: 'cancelled' })
    lines.dispose()
  })
})

describe('R5 · a resting line is not a seat that will come free', () => {
  it('one free Go seat, the other Go account resting for quota: the owner\'s unattended step and compaction get it', async () => {
    const lines = new Lines({ store: memStore(plan(false, 1, false, { go2: 1 })), registry: DEFAULT_REGISTRY, target })
    const a = await lines.acquire('x', sig())
    const b = await lines.acquire('y', sig())
    const rested = a.endpointId === 'go-2' ? a : b
    const other = rested === a ? b : a
    rested.finish({ state: 'refused', reason: 'quota', retryMs: 3_600_000 })
    other.finish(ok)
    const step = await lines.acquire('owner', sig(), undefined, undefined, { unattended: true })
    expect(step.endpointId).toBe(other.endpointId)
    step.finish(ok)
    const compaction = await lines.acquire('owner', sig(), undefined, 'compaction')
    expect(compaction.endpointId).toBe(other.endpointId)
    compaction.finish(ok)
    lines.dispose()
  })
})

describe('P0-D · switching the official balance off is never refused', () => {
  it('a stored legacy official row left on, and an old pay-as-you-go channel, are off in what the router shows and saves', () => {
    const p = plan(true)
    p.endpoints.find(e => e.id === 'official-1')!.enabled = true
    p.groups.push({ id: 'or-main', route: 'openrouter' as never, label: 'OpenRouter', limit: 4 })
    p.endpoints.push({ id: 'or-1', label: 'OpenRouter', route: 'openrouter' as never, group: 'or-main', limit: 4, enabled: true, paidApproved: true })
    const store = memStore(p)
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target })
    const shown = lines.view('s').endpointPlan.endpoints
    expect(shown.find(e => e.id === 'official-1')?.enabled).toBe(false)
    expect(shown.find(e => e.id === 'or-1')).toMatchObject({ enabled: false, paidApproved: false })
    const off = lines.endpointPlan()
    for (const ep of off.endpoints) if (ep.route === OFFICIAL_BALANCE_ROUTE) ep.enabled = false
    lines.save(off, true)
    expect(lines.isOfficialEnabled()).toBe(false)
    expect(store.plan.endpoints.filter(e => e.enabled).map(e => e.id)).toEqual(['go-1'])
    lines.dispose()
  })
})

describe('P0-E · a 402 disable the disk refused is kept, retried, and survives a restart', () => {
  it('store busy: off in memory, marked in lines.json, a restart keeps it off, the retry writes it once the store frees', async () => {
    const dir = tmp()
    const file = join(dir, 'lines.json')
    const store = memStore(plan(true, 1))
    WAIT.diskRetryMs = 30
    const run1 = new Lines({ store, registry: DEFAULT_REGISTRY, target, file })
    const hold = await run1.acquire('t3-a', sig(), undefined, undefined, { background: true })
    const paid = await run1.acquire('owner', sig())
    expect(paid.route).toBe(OFFICIAL_BALANCE_ROUTE)
    store.busy = true
    paid.admit()
    paid.finish({ state: 'refused', reason: 'billing' })
    expect(run1.isOfficialEnabled()).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf8')).officialOff).toBe(true)
    hold.finish({ state: 'cancelled' })
    run1.dispose()
    // DSH restarted while the store was still refusing writes: official stays off.
    const run2 = new Lines({ store, registry: DEFAULT_REGISTRY, target, file })
    expect(run2.isOfficialEnabled()).toBe(false)
    const hold2 = await run2.acquire('t3-b', sig(), undefined, undefined, { background: true })
    const ac = new AbortController()
    let leased: string | undefined
    void run2.acquire('owner', ac.signal).then(s => { leased = s.route; s.finish({ state: 'cancelled' }) }, () => {})
    await new Promise(r => setTimeout(r, 30))
    expect(leased).toBeUndefined()
    ac.abort()
    store.busy = false
    await new Promise(r => setTimeout(r, 120))
    expect(store.plan.endpoints.find(e => e.id === 'ds-1')).toMatchObject({ enabled: false, paidApproved: false })
    expect(JSON.parse(readFileSync(file, 'utf8')).officialOff).toBeUndefined()
    hold2.finish({ state: 'cancelled' })
    run2.dispose()
  })
})

describe('dispose() writes what is pending, and leaves no timer (AB-DIFF refine)', () => {
  it('a limit learned inside the 1 s debounce is on disk after unload', async () => {
    const dir = tmp()
    const file = join(dir, 'lines.json')
    const lines = new Lines({ store: memStore(plan(false, 2)), registry: DEFAULT_REGISTRY, target, file })
    const a = await lines.acquire('a', sig())
    const b = await lines.acquire('b', sig())
    a.admit()
    b.admit()
    a.finish({ state: 'refused', reason: 'rate' })
    b.finish({ state: 'cancelled' })
    expect(existsSync(file)).toBe(false)
    lines.dispose()
    expect(JSON.parse(readFileSync(file, 'utf8')).lines['go-1'].limit).toBe(1)
  })
})

describe('the seat backstop never takes back a send that is still flowing (AB-DIFF X4)', () => {
  it('alive() keeps the seat past seatMaxMs; a silent one is taken back', async () => {
    WAIT.seatMaxMs = 60
    const lines = new Lines({ store: memStore(plan(false, 1)), registry: DEFAULT_REGISTRY, target })
    const seat = await lines.acquire('a', sig())
    seat.admit()
    for (let i = 0; i < 6; i++) {
      await new Promise(r => setTimeout(r, 25))
      seat.alive?.()
    }
    expect(lines.seatsOut()).toBe(1)
    await new Promise(r => setTimeout(r, 120))
    expect(lines.seatsOut()).toBe(0)
    lines.dispose()
  })
})

describe('win-compat A2–A4, A7 · not set up, a bad key, a reset far away', () => {
  it('cold start without the provider in DSH: 「未接入」, not 「已停用」', () => {
    const lines = new Lines({ store: memStore(plan(false, 1)), registry: DEFAULT_REGISTRY, target: () => { throw Error('PROVIDER_NOT_CONFIGURED') } })
    expect(lines.view('s').endpoints.find(e => e.id === 'go-1')).toMatchObject({ state: 'cooldown', checkState: 'fail', reason: 'DSH 中没有这个供应商' })
    lines.dispose()
  })
  it('401 pauses the line (no timer); the next request says where to fix it; a key change lifts it at once', async () => {
    const lines = new Lines({ store: memStore(plan(false, 1)), registry: DEFAULT_REGISTRY, target })
    const seat = await lines.acquire('s', sig())
    seat.admit()
    seat.finish({ state: 'refused', reason: 'auth' })
    const ep = lines.view('s').endpoints.find(e => e.id === 'go-1')!
    expect(ep).toMatchObject({ state: 'cooldown', checkState: 'fail' })
    expect(ep.reason).toMatch(/设置 → 模型/)
    expect(ep.retryAtMs).toBeUndefined()
    await expect(lines.acquire('s', sig())).rejects.toThrow(/核对密钥/)
    lines.invalidateProviders()
    const again = await lines.acquire('s', sig())
    expect(again.route).toBe('go')
    again.finish(ok)
    lines.dispose()
  })
  it('a quota reset past the request\'s deadline fails it at once, with the time it comes back', async () => {
    const lines = new Lines({ store: memStore(plan(false, 1)), registry: DEFAULT_REGISTRY, target })
    const seat = await lines.acquire('s', sig())
    seat.admit()
    seat.finish({ state: 'refused', reason: 'quota', retryMs: 8 * 3_600_000 })
    const took = stopwatch()
    const err = await lines.acquire('s', sig()).then(() => undefined, (e: Error) => e)
    expect(took()).toBeLessThan(500)
    expect(err?.message).toMatch(/约 (?:明天 |\d+月\d+日 )?\d{2}:\d{2} 恢复/)
    lines.dispose()
  })
  it('cooldowns are bounded (AB-DIFF #2): a failing line rests at most restMaxMs, a rate-limited one rateMaxMs', async () => {
    expect(SAVED.restMaxMs).toBe(60_000)
    expect(SAVED.rateMaxMs).toBe(30_000)
    // The doubling and its caps, without the ±20% (0.3.2; its band is tests/r6/v32/lines-h1.spec.ts).
    WAIT.jitter = 0
    WAIT.restMs = 10
    WAIT.restMaxMs = 80
    WAIT.rateMaxMs = 40
    for (const [reason, cap] of [['upstream', 80], ['rate', 40]] as const) {
      const lines = new Lines({ store: memStore(plan(false, 1)), registry: DEFAULT_REGISTRY, target })
      const rests: number[] = []
      for (let i = 0; i < 7; i++) {
        const s = await lines.acquire('s', sig(), undefined, undefined, { unattended: true })
        s.admit()
        const t = Date.now()
        s.finish({ state: 'refused', reason })
        rests.push(lines.view('s').endpoints.find(e => e.id === 'go-1')!.retryAtMs! - t)
      }
      expect(Math.max(...rests)).toBeLessThanOrEqual(cap + 5)
      expect(rests.at(-1)).toBeGreaterThanOrEqual(cap - 5)
      lines.dispose()
    }
  })
})

describe('0.2.25/0.2.26 limit-modes.json · 「固定 N 路」 and the total cap, both ways', () => {
  it('a fixed group keeps its stored limit and never learns past it; setLimitMode writes the 0.2.26 file and the store', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'limit-modes.json'), JSON.stringify({ version: 1, groups: { 'go-main': 'fixed' }, endpoints: {}, totalLimit: 20 }))
    const store = memStore(plan(false, 1))
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target, file: join(dir, 'lines.json') })
    for (let i = 0; i < 8; i++) {
      const s = await lines.acquire('s', sig())
      s.admit()
      s.finish(ok)
    }
    const g = lines.view('s').groups.find(x => x.id === 'go-main')!
    expect(g).toMatchObject({ limitMode: 'fixed', limit: 1 })
    // 0.3.0: the owner's 20 is read back as 20 (no cap of its own; it used to be held to 12).
    expect(lines.view('s').capacity?.userTotalLimit).toBe(20)
    lines.setLimitMode('ollama-main', 'fixed', 2)
    const modes = JSON.parse(readFileSync(join(dir, 'limit-modes.json'), 'utf8'))
    expect(modes).toMatchObject({ version: 1, groups: { 'go-main': 'fixed', 'ollama-main': 'fixed' }, totalLimit: 20 })
    expect(store.plan.groups.find(x => x.id === 'ollama-main')?.limit).toBe(2)
    expect(JSON.stringify(store.plan)).not.toContain('limitMode')
    lines.dispose()
  })
  it('a newer limit-modes.json (version 2) is never overwritten: writes go to limit-modes.v1.json', () => {
    const dir = tmp()
    const body = JSON.stringify({ version: 2, groups: { 'go-main': 'fixed' }, futurePolicy: 'keep-me' })
    writeFileSync(join(dir, 'limit-modes.json'), body)
    const lines = new Lines({ store: memStore(plan(false, 1)), registry: DEFAULT_REGISTRY, target, file: join(dir, 'lines.json') })
    lines.setLimitMode('go-main', 'fixed', 2)
    expect(readFileSync(join(dir, 'limit-modes.json'), 'utf8')).toBe(body)
    expect(JSON.parse(readFileSync(join(dir, 'limit-modes.v1.json'), 'utf8')).groups['go-main']).toBe('fixed')
    lines.dispose()
  })
  it('the total cap holds new work back while that many run', async () => {
    const lines = new Lines({ store: memStore(plan(false, 3)), registry: DEFAULT_REGISTRY, target })
    lines.setTotalLimit(1)
    const a = await lines.acquire('a', sig())
    const ac = new AbortController()
    let second = false
    void lines.acquire('b', ac.signal).then(s => { second = true; s.finish({ state: 'cancelled' }) }, () => {})
    await new Promise(r => setTimeout(r, 30))
    expect(second).toBe(false)
    a.finish(ok)
    await new Promise(r => setTimeout(r, 20))
    expect(second).toBe(true)
    for (const bad of [0, -1, 1.5, LIMIT_GUARD + 1]) expect(() => lines.setTotalLimit(bad)).toThrow()
    lines.dispose()
  })
})

describe('P2 · small guards (O1, R2, R7a, cacheRead)', () => {
  it('O1: a pick someone made survives a night of other sessions in the table', () => {
    const lines = new Lines({ store: memStore(plan(false, 2, true)), registry: DEFAULT_REGISTRY, target })
    lines.pick('owner-main', 'ollama', 'user')
    const stop = lines.requireSubscription('owner-main')
    for (let i = 0; i < 300; i++) lines.view(`t3-work-${i}`)
    expect(lines.view('owner-main').pick).toBe('ollama')
    expect(lines.isSubscriptionOnly('owner-main')).toBe(true)
    stop()
    lines.dispose()
  })
  it('R2: a seat on an official row deleted meanwhile is not admitted', async () => {
    const store = memStore(plan(true, 1))
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target })
    const hold = await lines.acquire('t3', sig(), undefined, undefined, { background: true })
    const paid = await lines.acquire('owner', sig())
    expect(paid.route).toBe(OFFICIAL_BALANCE_ROUTE)
    const next = lines.endpointPlan()
    next.endpoints = next.endpoints.filter(e => e.id !== 'ds-1')
    lines.save(next)
    expect(paid.admit()).toBe(false)
    hold.finish({ state: 'cancelled' })
    lines.dispose()
  })
  it('R7a: a limit the provider states (Ollama 3) is a ceiling for learning', async () => {
    const p = plan(false, 1, true)
    p.endpoints.find(e => e.id === 'go-1')!.enabled = false
    Object.assign(p.endpoints.find(e => e.id === 'ollama-1')!, { limit: 3, limitSource: 'official' })
    p.groups.find(g => g.id === 'ollama-main')!.limit = 3
    const lines = new Lines({ store: memStore(p), registry: DEFAULT_REGISTRY, target })
    for (let round = 0; round < 8; round++) {
      const seats = await Promise.all([1, 2, 3].map(i => lines.acquire(`s${i}`, sig())))
      for (const s of seats) {
        s.admit()
        s.finish(ok)
      }
    }
    expect(lines.view('s1').endpoints.find(e => e.id === 'ollama-1')?.limit).toBe(3)
    lines.dispose()
  })
  it('receipts carry cacheRead next to the full input count', async () => {
    const lines = new Lines({ store: memStore(plan(false, 1)), registry: DEFAULT_REGISTRY, target })
    const s = await lines.acquire('s', sig())
    s.admit()
    s.finish({ ...ok, usage: { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0, outputTokens: 20 } as never })
    expect(lines.view('s').receipts.at(-1)).toMatchObject({ input: 1000, cacheRead: 900, output: 20 })
    lines.dispose()
  })
})
