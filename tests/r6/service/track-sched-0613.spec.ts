/** Smart Flash 0.6.13 Track 3 (t3-sched) fail-first TDD regression tests covering all 12 scheduling, queueing,
 * health, persistence, session, follow-chain, capacity, and Bridge account-mapping fixes. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { SubscriptionDispatches } from '../../../subscription/bridge-port.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { choose, preview, share, type Ask, type LineNow, type Rule, type ShareAccount } from '../../../subscription/choose.ts'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
const CALM = Date.UTC(2026, 11, 22, 20)
const SAVED_WAIT = { ...WAIT }
const cleanups: Array<() => void> = []
const temps: string[] = []

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { fn() } catch { /* ignore */ }
  }
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true })
  Object.assign(WAIT, SAVED_WAIT)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const sig = () => new AbortController().signal
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-t3-sched-'))
  temps.push(dir)
  return dir
}

function memStore(plan: EndpointPlan): EndpointStore & { plan: EndpointPlan; unreadable?: boolean } {
  const s = {
    plan: structuredClone(plan),
    unreadable: false,
    read: () => structuredClone(s.plan),
    save: (next: EndpointPlan) => {
      s.plan = structuredClone({ ...next, revision: next.revision + 1 })
      return structuredClone(s.plan)
    },
  }
  return s
}

const targetOf = (ep: EndpointConfig): Target => ({
  route: ep.route,
  provider: ep.providerRef ?? ep.route,
  model: 'deepseek-v4.1-flash',
  baseURL: ep.route === 'ollama' ? 'https://ollama.com/v1'
    : ep.route === 'qwen-token-plan' ? 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1'
      : ep.route === OFFICIAL_BALANCE_ROUTE ? 'https://api.deepseek.com/v1'
        : 'https://opencode.ai/inference/go/openai/v1',
})

const makeLines = (plan: EndpointPlan, extra: Partial<ConstructorParameters<typeof Lines>[0]> = {}) => {
  const store = extra.store ?? memStore(plan)
  const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, ...extra })
  cleanups.push(() => lines.dispose())
  return { lines, store }
}

const month = (now: number, left: number, days = 30): Partial<LineNow> => ({
  meter: {
    eligible: true,
    checkedAt: now,
    windows: [{ key: 'monthly', percent: 100 - left, status: 'ok', resetsAt: new Date(now + days * DAY).toISOString() }],
  },
})

const weeklyOnly = (now: number, left: number): Partial<LineNow> => ({
  meter: {
    eligible: true,
    checkedAt: now,
    windows: [{ key: 'weekly', percent: 100 - left, status: 'ok', resetsAt: '' }],
  },
})

const line = (id: string, more: Partial<LineNow> = {}): LineNow => ({
  id,
  route: id.split('-')[0]!,
  group: id,
  groupAt: 0,
  paid: false,
  on: true,
  at: { provider: id, model: 'flash' },
  busy: 0,
  limit: 3,
  restUntil: 0,
  strikes: 0,
  reading: false,
  sees: false,
  window: 1_000_000,
  ...more,
})

const ask = (now = CALM, more: Partial<Ask> = {}): Ask => ({
  rank: 0,
  quick: true,
  aux: false,
  primary: true,
  compare: false,
  pay: 'never',
  image: false,
  reads: false,
  exclude: new Set(),
  avoid: new Set(),
  pick: 'auto',
  since: now,
  asked: now,
  limit: { seat: now + 6 * HOUR, quota: now + 6 * HOUR, undated: false },
  ...more,
})

const RULE: Rule = { mode: 'balance', weights: {}, order: [], counts: {}, attendedMs: 2 * MIN }

describe('1 · Review-0612 N2: preview() fast-A full + slow-C full + fast-B free reports most-full', () => {
  it('fast-A full, slow-C full, fast-B free -> most-full (not quick-full)', () => {
    const lines = [
      line('ollama-1', { groupAt: 0, busy: 3, score: 2_500, speedAt: CALM - HOUR, ...month(CALM, 90) }),
      line('ollama-2', { groupAt: 1, busy: 0, score: 2_500, speedAt: CALM - HOUR, ...month(CALM, 80) }),
      line('go-1', { groupAt: 2, busy: 3, score: 5_000, speedAt: CALM - HOUR, ...month(CALM, 60) }),
    ]
    expect(preview(lines, RULE, CALM, true)).toMatchObject({ line: { id: 'ollama-2' }, why: 'most-full' })
  })

  it('fast-A full + slow-C free still reports quick-full', () => {
    const lines = [
      line('ollama-1', { groupAt: 0, busy: 3, score: 2_500, speedAt: CALM - HOUR, ...month(CALM, 60) }),
      line('go-1', { groupAt: 1, busy: 0, score: 5_000, speedAt: CALM - HOUR, ...month(CALM, 90) }),
    ]
    expect(preview(lines, RULE, CALM, true)).toMatchObject({ line: { id: 'go-1' }, why: 'quick-full' })
  })
})

describe('2 · Review-0612 N3: elsewhere() filters out excluded routes', () => {
  it('does not suggest manual swap when the only free alternate route is in excludeEndpoints', async () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go', limit: 1 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 },
        { id: 'qwen-main', route: 'qwen-token-plan', label: 'Qwen', limit: 1 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: 1, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1', label: 'Ollama 1', route: 'ollama', group: 'ollama-main', limit: 1, enabled: true, providerRef: 'ollama-cloud' },
        { id: 'qwen-1', label: 'Qwen 1', route: 'qwen-token-plan', group: 'qwen-main', limit: 1, enabled: true, providerRef: 'qwen-token-plan' },
      ],
    }
    const { lines } = makeLines(plan)
    // Hold qwen full, user picked go, both go and ollama refused 400 (excluded)
    lines.pick('hold', 'qwen-token-plan', 'user')
    const held = await lines.acquire('hold', sig())
    expect(held.route).toBe('qwen-token-plan')

    lines.pick('me', 'go', 'user')
    const p = lines.acquire('me', sig(), undefined, undefined, {
      primary: true,
      until: CALM + 5_000,
      excludeEndpoints: ['go', 'ollama'],
    })
    const errPromise = p.then(() => undefined, (e: Error) => e)
    await vi.advanceTimersByTimeAsync(6_000)
    const err = await errPromise
    expect(err).toBeDefined()
    expect(err!.message).not.toContain('换一条线路')

    // Contrast: when ollama is NOT excluded and free, swap suggestion IS included
    const p2 = lines.acquire('me', sig(), undefined, undefined, {
      primary: true,
      until: Date.now() + 5_000,
      excludeEndpoints: ['go'],
    })
    // go excluded -> able() falls back to ollama (free), so to test swap on go full while ollama free:
    const s2 = await p2
    expect(s2.route).toBe('ollama')
    s2.finish({ state: 'cancelled' })

    lines.pick('hold-go', 'go', 'user')
    const heldGo = await lines.acquire('hold-go', sig())
    const p3 = lines.acquire('me', sig(), undefined, undefined, { primary: true, until: Date.now() + 5_000 })
    const err3Promise = p3.then(() => undefined, (e: Error) => e)
    await vi.advanceTimersByTimeAsync(6_000)
    const err3 = await err3Promise
    expect(err3!.message).toContain('换一条线路')
    heldGo.finish({ state: 'ok' })
    held.finish({ state: 'ok' })
  })
})

describe('3 · Audit-sched Bug 2: serve() orders same-rank waiters by asked timestamp', () => {
  it('head waiter retrying after probing a broken line keeps priority ahead of newer arrivals', async () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    WAIT.jitter = 0
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go', limit: 1 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 2 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 1, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 2, enabled: true, providerRef: 'ollama-cloud' },
      ],
    }
    const { lines } = makeLines(plan)
    // Hold go busy, put ollama into short 100ms rest
    lines.pick('h-go', 'go', 'user')
    const hGo = await lines.acquire('h-go', sig())
    lines.pick('h-ol', 'ollama', 'user')
    const hOl = await lines.acquire('h-ol', sig())
    hOl.finish({ state: 'refused', reason: 'upstream', retryMs: 100 })

    // t=0: older waiter arrives (rank 2, step deadline shared across retries)
    const deadline = CALM + 60_000
    const old1 = lines.acquire('t3-old', sig(), undefined, undefined, { background: true, until: deadline })
    // t=50: newer waiter arrives (rank 2)
    await vi.advanceTimersByTimeAsync(50)
    let newerGot = false
    const newer = lines.acquire('t3-new', sig(), undefined, undefined, { background: true, until: deadline }).then(s => {
      newerGot = true
      return s
    })

    // t=100: ollama wakes -> t3-old is sent as probe, fails with long 10s rest
    await vi.advanceTimersByTimeAsync(60)
    const probeSeat = await old1
    expect(probeSeat.route).toBe('ollama')
    probeSeat.finish({ state: 'refused', reason: 'upstream', retryMs: 10_000 })

    // t3-old retries with the same step deadline (preserving original asked = CALM)
    let olderGot = false
    const old2 = lines.acquire('t3-old', sig(), undefined, undefined, { background: true, until: deadline }).then(s => {
      olderGot = true
      return s
    })

    // Release healthy go-1: t3-old MUST claim go-1 before t3-new!
    hGo.finish({ state: 'ok' })
    await vi.advanceTimersByTimeAsync(0)
    expect(olderGot).toBe(true)
    expect(newerGot).toBe(false)
    const won = await old2
    expect(won.route).toBe('go')
    won.finish({ state: 'ok' })
    const second = await newer
    second.finish({ state: 'ok' })
  })
})

describe('4 · Audit-sched Bug 3b: balance mode for dailyRate === undefined (weekly-only & unmetered)', () => {
  it('weekly-only accounts (Synthetic): higher shortPct wins even when both > 10% and rank=0', () => {
    const syn1 = line('syn-1', { route: 'synthetic', groupAt: 0, limit: 2, busy: 1, ...weeklyOnly(CALM, 15) })
    const syn2 = line('syn-2', { route: 'synthetic', groupAt: 1, limit: 2, busy: 0, ...weeklyOnly(CALM, 95) })
    expect(choose(ask(), [syn1, syn2], RULE, CALM)).toMatchObject({ kind: 'take', line: { id: 'syn-2' } })

    const synIdleLow = line('syn-1', { route: 'synthetic', groupAt: 0, limit: 2, busy: 0, ...weeklyOnly(CALM, 20) })
    const synIdleHigh = line('syn-2', { route: 'synthetic', groupAt: 1, limit: 2, busy: 0, ...weeklyOnly(CALM, 85) })
    expect(choose(ask(), [synIdleLow, synIdleHigh], RULE, CALM)).toMatchObject({ kind: 'take', line: { id: 'syn-2' } })
  })

  it('unmetered accounts (Qwen): spreads foreground load and round-robins via balanceTurn', async () => {
    const q1 = line('qwen-1', { route: 'qwen-token-plan', groupAt: 0, limit: 2, busy: 1 })
    const q2 = line('qwen-2', { route: 'qwen-token-plan', groupAt: 1, limit: 2, busy: 0 })
    expect(choose(ask(), [q1, q2], RULE, CALM)).toMatchObject({ kind: 'take', line: { id: 'qwen-2' } })

    // Direct share() tie-breaking when dailyRate === undefined: shortPct -> load -> turn -> steps -> order
    const mk = (group: string, extra: Partial<ShareAccount>): ShareAccount =>
      ({ group, steps: 0, weight: 50, order: 0, ...extra })
    expect(share('balance', [mk('a', { shortPct: 40, order: 0 }), mk('b', { shortPct: 80, order: 1 })]).map(x => x.group))
      .toEqual(['b', 'a'])
    expect(share('balance', [mk('a', { busy: 1, limit: 2, order: 0 }), mk('b', { busy: 0, limit: 2, order: 1 })]).map(x => x.group))
      .toEqual(['b', 'a'])
    expect(share('balance', [mk('a', { turn: 2, order: 0 }), mk('b', { turn: 1, order: 1 })]).map(x => x.group))
      .toEqual(['b', 'a'])
    expect(share('balance', [mk('a', { steps: 3, order: 0 }), mk('b', { steps: 1, order: 1 })]).map(x => x.group))
      .toEqual(['b', 'a'])

    // End-to-end Lines serial foreground round-robin across 2 unmetered Qwen accounts
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'qwen-a', route: 'qwen-token-plan', label: 'Qwen A', limit: 2 },
        { id: 'qwen-b', route: 'qwen-token-plan', label: 'Qwen B', limit: 2 },
      ],
      endpoints: [
        { id: 'qwen-1', label: 'Qwen 1', route: 'qwen-token-plan', group: 'qwen-a', limit: 2, enabled: true, providerRef: 'qwen-1' },
        { id: 'qwen-2', label: 'Qwen 2', route: 'qwen-token-plan', group: 'qwen-b', limit: 2, enabled: true, providerRef: 'qwen-2' },
      ],
    }
    const { lines } = makeLines(plan)
    const picked: string[] = []
    for (let i = 0; i < 4; i++) {
      const s = await lines.acquire(`fg-${i}`, sig(), undefined, undefined, { primary: true })
      expect(s.admit()).toBe(true)
      picked.push(s.endpointId)
      s.finish({ state: 'ok' })
    }
    expect(picked).toEqual(['qwen-1', 'qwen-2', 'qwen-1', 'qwen-2'])
  })
})

describe('5 · Audit-sched Bug 4: no 100 Hz timer / notification spin loop on workRoutes + spent', () => {
  it('excluded spent line with expired look does not spin arm()/changed()', async () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go', limit: 1 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 2 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 1, enabled: true, providerRef: 'opencode-go' },
        { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 2, enabled: true, providerRef: 'ollama-cloud' },
      ],
    }
    let ollamaReads = 0
    const check = async (ep: EndpointConfig): Promise<LiveBinding> => {
      if (ep.route === 'ollama') ollamaReads++
      return {
        ...targetOf(ep),
        account: ep.id,
        checkedAt: Date.now(),
        eligible: ep.route === 'go',
        ...(ep.route === 'ollama' ? { includedUsd: 0, allowanceUsd: 20 } : {}),
      }
    }
    const { lines } = makeLines(plan, { check })
    await lines.refresh()
    // Advance past ollama-1's spent.look (CALM + 60s) so ollama-1.spent.look <= now while go-1 remains fresh
    await vi.advanceTimersByTimeAsync(WAIT.readEveryMs + 1_000)

    const hold = await lines.acquire('owner', sig(), undefined, undefined, { workRoutes: new Set(['go']) })
    expect(hold.route).toBe('go')
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()

    const ac = new AbortController()
    const queued = lines.acquire('t3-w', ac.signal, undefined, undefined, {
      background: true,
      workRoutes: new Set(['go']),
    })
    let changes = 0
    const off = lines.onLinesChanged(() => { changes++ })
    const v0 = lines.pickVersion()
    ollamaReads = 0

    await vi.advanceTimersByTimeAsync(5_000)

    expect(lines.pickVersion() - v0).toBeLessThan(5)
    expect(changes).toBeLessThan(5)
    expect(ollamaReads).toBe(0)

    off()
    ac.abort()
    await queued.catch(() => {})
    hold.finish({ state: 'ok' })
  })
})

describe('6 · Audit-sched Bug 5: preserve bootLines in lines.json when store.unreadable === true', () => {
  it('locked-DB restart with officialOff does not wipe extra/custom accounts from lines.json or .bak', () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const dir = tmp()
    const file = join(dir, 'lines.json')
    const backAt = CALM + 3 * HOUR
    writeFileSync(file, JSON.stringify({
      version: 1,
      officialOff: true,
      offBy: 'user',
      lines: {
        'go-1': { limit: 2, score: 3_000, scoreAt: CALM - 1_000 },
        'go-2': { limit: 1, score: 1_200, scoreAt: CALM - 1_000, spent: { back: backAt } },
        'syn-1': { limit: 2, score: 900, scoreAt: CALM - 1_000 },
      },
    }))

    const dummyPlan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go', limit: 2 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 3 },
        { id: 'official-main', route: 'official', label: 'Official', limit: 1 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: 2, enabled: false, providerRef: 'opencode-go' },
        { id: 'ollama-1', label: 'Ollama 1', route: 'ollama', group: 'ollama-main', limit: 3, enabled: false, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'Official 1', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    }
    const realPlan: EndpointPlan = {
      revision: 5,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go 1', limit: 2 },
        { id: 'go-two', route: 'go', label: 'Go 2', limit: 2 },
        { id: 'syn-main', route: 'synthetic', label: 'Syn', limit: 2 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-2', label: 'Go 2', route: 'go', group: 'go-two', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'syn-1', label: 'Syn 1', route: 'synthetic', group: 'syn-main', limit: 2, enabled: true, providerRef: 'synthetic' },
      ],
    }

    const store = memStore(dummyPlan)
    store.unreadable = true
    const check = async (ep: EndpointConfig): Promise<LiveBinding> => ({
      ...targetOf(ep), account: ep.id, checkedAt: Date.now(), eligible: true,
    })
    const { lines } = makeLines(dummyPlan, { store, file, check })
    // Constructor ran stopOfficial + flush while unreadable=true; dispose triggers a second write (updating .bak)
    lines.dispose()

    const saved = JSON.parse(readFileSync(file, 'utf8')) as { lines: Record<string, { limit?: number; score?: number; spent?: { back?: number } }> }
    expect(saved.lines['go-2']).toMatchObject({ limit: 1, score: 1_200, spent: { back: backAt } })
    expect(saved.lines['syn-1']).toMatchObject({ limit: 2, score: 900 })

    // Now simulate unlocking the DB in-place while running
    const { lines: lines2 } = makeLines(dummyPlan, { store, file, check })
    store.plan = structuredClone(realPlan)
    store.unreadable = false
    lines2.reload()

    const go2 = lines2.view('s').endpoints.find(e => e.id === 'go-2')!
    expect(go2.limit).toBe(1)
    expect(go2.status?.kind).toBe('quota')
  })
})

describe('7 · Audit-sched Bug 8: read-only view(), t3 guard in forgetSession/sweepDisposed, evict() past HARD_SESSIONS', () => {
  const twoGoPlan = (): EndpointPlan => ({
    revision: 1,
    groups: [
      { id: 'go-a', route: 'go', label: 'Go A', limit: 2 },
      { id: 'go-b', route: 'go', label: 'Go B', limit: 2 },
      { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 4 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-a', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'go-2', label: 'Go 2', route: 'go', group: 'go-b', limit: 2, enabled: true, providerRef: 'opencode-go-2' },
      { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 4, enabled: true, paidApproved: true, providerRef: 'deepseek' },
    ],
  })

  it('view() is strictly read-only: never inserts probed sessions or evicts active idle sticky homes', async () => {
    const { lines } = makeLines(twoGoPlan())
    const s = await lines.acquire('owner', sig(), undefined, undefined, { primary: true, excludeEndpoints: ['go-1'] })
    expect(s.endpointId).toBe('go-2')
    expect(s.admit()).toBe(true)
    s.finish({ state: 'ok' })
    expect(lines.view('owner').preferredEndpoint).toBe('go-2')

    for (let i = 0; i < 300; i++) lines.view(`probe-${i}`)

    expect(lines.view('owner').preferredEndpoint).toBe('go-2')
    expect(lines.forgetSession('probe-0')).toBe(false)
    expect(lines.forgetSession('probe-299')).toBe(false)
  })

  it('forgetSession and sweepDisposed keep sessions while s.t3 > 0 and sweep once t3 returns to 0', () => {
    const { lines } = makeLines(twoGoPlan())
    const unmark = lines.requireSubscription('marked-main')
    expect(lines.isSubscriptionOnly('marked-main')).toBe(true)
    expect(lines.forgetSession('marked-main', true)).toBe(false)
    expect(lines.isSubscriptionOnly('marked-main')).toBe(true)

    unmark()
    expect(lines.isSubscriptionOnly('marked-main')).toBe(false)
    // Disposed session should have been swept automatically when t3 hit 0
    expect(lines.forgetSession('marked-main')).toBe(false)
  })

  it('evict() evicts reset-to-auto and fallback entries past HARD_SESSIONS (2048)', () => {
    const { lines } = makeLines(twoGoPlan())
    // 1) Reset-to-auto entries past HARD_SESSIONS
    for (let i = 0; i < 2_060; i++) {
      const sid = `reset-${i}`
      lines.pick(sid, 'go', 'user')
      lines.pick(sid, 'auto', 'user')
    }
    expect(lines.forgetSession('reset-0')).toBe(false)

    // 2) Fallback entries past HARD_SESSIONS
    const { lines: lines2 } = makeLines(twoGoPlan())
    for (let i = 0; i < 2_060; i++) lines2.pick(`fb-${i}`, OFFICIAL_BALANCE_ROUTE, 'user')
    const offPlan = lines2.endpointPlan()
    for (const e of offPlan.endpoints) if (e.route === OFFICIAL_BALANCE_ROUTE) { e.enabled = false; e.paidApproved = false }
    lines2.save(offPlan, true)
    // Trigger one new session to run evict()
    lines2.pick('trigger', 'go', 'user')
    expect(lines2.forgetSession('fb-0')).toBe(false)
  })
})

describe('8 · Audit-sched Bug 10 + Bug 1 complement: failRead() preserves future spent.look & unknown silence gets higher rest floor', () => {
  it('failRead() does not pull a known future spent.look backward to now + 10s', async () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const plan: EndpointPlan = {
      revision: 1,
      groups: [{ id: 'go-main', route: 'go', label: 'Go', limit: 1 }],
      endpoints: [{ id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 1, enabled: true, providerRef: 'opencode-go' }],
    }
    let fail = false, reads = 0
    const resetAt = CALM + 4 * HOUR
    const check = async (ep: EndpointConfig): Promise<LiveBinding> => {
      reads++
      if (fail) throw new Error('SERVICE_HTTP_503')
      return {
        ...targetOf(ep),
        account: ep.id,
        checkedAt: Date.now(),
        eligible: false,
        windows: [{ key: 'rolling', percent: 100, status: 'rate-limited', resetsAt: new Date(resetAt).toISOString() }],
      }
    }
    const { lines } = makeLines(plan, { check })
    await lines.refresh()
    expect(reads).toBe(1)

    // Queue a background waiter (unattendedMs = 6h > 4h reset, so it waits)
    const ac = new AbortController()
    const waiting = lines.acquire('t3-wait', ac.signal, undefined, undefined, { background: true })
    await vi.advanceTimersByTimeAsync(WAIT.readEveryMs + 1_000)

    // Trigger a failing panel seen() read: failRead() MUST NOT pull spent.look back from +4h to +10s!
    fail = true
    lines.seen()
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    const afterFailReads = reads

    // Advance 60s: with the bug, serve()+arm() would hammer check() every 10s (~6 times). With the fix: 0 extra reads!
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reads).toBe(afterFailReads)

    ac.abort()
    await waiting.catch(() => {})
  })

  it('learn() gives full-timeout unknown silence a higher initial rest floor than 2s while 503 and mid-stream cut stay 2s', async () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    WAIT.jitter = 0
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-a', route: 'go', label: 'Go A', limit: 1 },
        { id: 'go-b', route: 'go', label: 'Go B', limit: 1 },
        { id: 'go-c', route: 'go', label: 'Go C', limit: 1 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-a', limit: 1, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-2', label: 'Go 2', route: 'go', group: 'go-b', limit: 1, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'go-3', label: 'Go 3', route: 'go', group: 'go-c', limit: 1, enabled: true, providerRef: 'opencode-go-3' },
      ],
    }
    const { lines } = makeLines(plan)
    // Full 45s first-token hang with zero chunks -> higher rest floor (>= 10s)
    const s1 = await lines.acquire('u1', sig(), undefined, undefined, { excludeEndpoints: ['go-2', 'go-3'] })
    expect(s1.admit()).toBe(true)
    await vi.advanceTimersByTimeAsync(45_000)
    const afterHang = Date.now()
    s1.finish({ state: 'unknown' })
    // Normal 503 -> 2s rest
    const s2 = await lines.acquire('u2', sig(), undefined, undefined, { excludeEndpoints: ['go-1', 'go-3'] })
    expect(s2.admit()).toBe(true)
    s2.finish({ state: 'refused', reason: 'upstream' })
    // Mid-stream cut (heard chunks via alive()) -> normal 2s rest
    const s3 = await lines.acquire('u3', sig(), undefined, undefined, { excludeEndpoints: ['go-1', 'go-2'] })
    expect(s3.admit()).toBe(true)
    s3.alive?.()
    s3.finish({ state: 'unknown' })

    const eps = lines.view('u1').endpoints
    const unknownRest = eps.find(e => e.id === 'go-1')!.retryAtMs! - afterHang
    const upstreamRest = eps.find(e => e.id === 'go-2')!.retryAtMs! - afterHang
    const cutRest = eps.find(e => e.id === 'go-3')!.retryAtMs! - afterHang
    expect(unknownRest).toBeGreaterThanOrEqual(10_000)
    expect(upstreamRest).toBe(WAIT.restMs)
    expect(cutRest).toBe(WAIT.restMs)
  })
})

describe('9 · Audit-bridge-models BUG-03: transitive followPick, followersOf, cycle guard & version bump', () => {
  const twoRoutePlan = (): EndpointPlan => ({
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: 2 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 2 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 2, enabled: true, providerRef: 'ollama-cloud' },
    ],
  })

  it('subagent -> t3-work -> main preserves main route pin, counts in followersOf, bumps version, and guards cycles', async () => {
    const { lines } = makeLines(twoRoutePlan())
    lines.pick('main', 'ollama', 'user')
    const v0 = lines.pickVersion()
    lines.followPick('t3-w1', 'main')
    expect(lines.pickVersion()).toBeGreaterThan(v0)
    const v1 = lines.pickVersion()
    lines.followPick('sub-1', 't3-w1')
    expect(lines.pickVersion()).toBeGreaterThan(v1)
    // No-op followPick should not needlessly bump version
    const v2 = lines.pickVersion()
    lines.followPick('sub-1', 't3-w1')
    expect(lines.pickVersion()).toBe(v2)

    expect(lines.view('sub-1').pick).toBe('ollama')
    const seat = await lines.acquire('sub-1', sig(), undefined, undefined, { background: true })
    expect(seat.route).toBe('ollama')
    seat.finish({ state: 'ok' })

    const unmark = lines.requireSubscription('t3-w1')
    expect(lines.view('main').followers?.total).toBe(2)
    unmark()

    // Changing main immediately changes sub-1
    lines.pick('main', 'go', 'user')
    expect(lines.view('sub-1').pick).toBe('go')

    // Cycle guard: cyc-a <-> cyc-b must never loop or crash
    lines.followPick('cyc-b', 'cyc-a')
    lines.followPick('cyc-a', 'cyc-b')
    expect(lines.view('cyc-a').pick).toBe('auto')
    expect(lines.view('cyc-b').pick).toBe('auto')
  })
})

describe('10 · Audit-bridge-models BUG-14: tryStopped keeps paused on 5xx / connect / unknown', () => {
  const oneGoPlan = (): EndpointPlan => ({
    revision: 1,
    groups: [{ id: 'go-main', route: 'go', label: 'Go', limit: 2 }],
    endpoints: [{ id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 2, enabled: true, providerRef: 'opencode-go' }],
  })

  it.each([
    ['5xx upstream', { state: 'refused' as const, reason: 'upstream' as const }],
    ['network connect drop', { state: 'refused' as const, reason: 'connect' as const }],
    ['timeout unknown', { state: 'unknown' as const }],
  ])('probe ending in %s does NOT clear paused=auth', async (_label, outcome) => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { lines } = makeLines(oneGoPlan())
    const s0 = await lines.acquire('init', sig())
    s0.finish({ state: 'refused', reason: 'auth' })
    expect(lines.view('init').endpoints[0]).toMatchObject({ state: 'cooldown', status: { kind: 'key' } })

    const probe = await lines.acquire('owner', sig(), undefined, undefined, { primary: true })
    expect(probe.admit()).toBe(true)
    probe.finish(outcome)

    // Advance well past any transient fault cooldown (2s / 15s)
    await vi.advanceTimersByTimeAsync(20_000)

    expect(lines.view('owner').endpoints[0]).toMatchObject({ state: 'cooldown', status: { kind: 'key' } })
    await expect(lines.acquire('t3-bg', sig(), undefined, undefined, { background: true })).rejects.toThrow(/密钥无效/)
  })

  it('probe ending in ok or rate clears paused=auth', async () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    for (const outcome of [{ state: 'ok' as const }, { state: 'refused' as const, reason: 'rate' as const, retryMs: 2_000 }]) {
      const { lines } = makeLines(oneGoPlan())
      const s0 = await lines.acquire('init', sig())
      s0.finish({ state: 'refused', reason: 'auth' })
      const probe = await lines.acquire('owner', sig(), undefined, undefined, { primary: true })
      expect(probe.admit()).toBe(true)
      probe.finish(outcome)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(lines.view('owner').endpoints[0]).toMatchObject({ state: 'ready' })
      expect(lines.view('owner').endpoints[0]?.status?.kind).not.toBe('key')
    }
  })
})

describe('11 · Audit-bridge-models BUG-16: totalUsableLimit excludes paused/cooling keys in multi-key groups', () => {
  it('multi-key group (cap=2, 2 keys limit=1): pausing or cooling 1 key reduces totalUsableLimit from 2 to 1', async () => {
    vi.useFakeTimers({ now: CALM, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const plan: EndpointPlan = {
      revision: 1,
      groups: [{ id: 'go-multi', route: 'go', label: 'Go Multi', limit: 2 }],
      endpoints: [
        { id: 'go-k1', label: 'Go K1', route: 'go', group: 'go-multi', limit: 1, enabled: true, providerRef: 'opencode-go-1' },
        { id: 'go-k2', label: 'Go K2', route: 'go', group: 'go-multi', limit: 1, enabled: true, providerRef: 'opencode-go-2' },
      ],
    }
    const { lines } = makeLines(plan)
    expect(lines.view('s').capacity.totalUsableLimit).toBe(2)

    const k2 = await lines.acquire('s1', sig(), undefined, undefined, { excludeEndpoints: ['go-k1'] })
    expect(k2.endpointId).toBe('go-k2')
    k2.finish({ state: 'refused', reason: 'auth' })
    const vPaused = lines.view('s')
    expect(vPaused.channels.find(c => c.id === 'go')?.usable).toBe(1)
    expect(vPaused.capacity.totalUsableLimit).toBe(1)

    // Reset via refresh and test cooling (429) on k2
    await lines.refresh()
    expect(lines.view('s').capacity.totalUsableLimit).toBe(2)
    const k2b = await lines.acquire('s2', sig(), undefined, undefined, { excludeEndpoints: ['go-k1'] })
    k2b.finish({ state: 'refused', reason: 'rate', retryMs: 60_000 })
    expect(lines.view('s').capacity.totalUsableLimit).toBe(1)
  })
})

describe('12 · Bridge UX synergy: LiveAccountMeter.endpointIds populated and projected', () => {
  it('populates enabled endpointIds per account group and passes through SubscriptionDispatches.project', () => {
    const plan: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-a', route: 'go', label: '主号 A', limit: 2 },
        { id: 'go-b', route: 'go', label: '副号 B', limit: 2 },
      ],
      endpoints: [
        { id: 'go-a-1', label: 'Key 1', route: 'go', group: 'go-a', limit: 1, enabled: true, providerRef: 'opencode-go-a1' },
        { id: 'go-a-2', label: 'Key 2', route: 'go', group: 'go-a', limit: 1, enabled: true, providerRef: 'opencode-go-a2' },
        { id: 'go-a-off', label: 'Key Off', route: 'go', group: 'go-a', limit: 1, enabled: false, providerRef: 'opencode-go-off' },
        { id: 'go-b-1', label: 'B1', route: 'go', group: 'go-b', limit: 2, enabled: true, providerRef: 'opencode-go-b1' },
      ],
    }
    const { lines } = makeLines(plan)
    const view = lines.view('s')
    expect(view.accounts.find(a => a.group === 'go-a')?.endpointIds).toEqual(['go-a-1', 'go-a-2'])
    expect(view.accounts.find(a => a.group === 'go-b')?.endpointIds).toEqual(['go-b-1'])

    const proj = new SubscriptionDispatches().project(undefined, view)
    expect(proj.accounts?.find(a => a.group === 'go-a')?.endpointIds).toEqual(['go-a-1', 'go-a-2'])
    expect(proj.accounts?.find(a => a.group === 'go-b')?.endpointIds).toEqual(['go-b-1'])
  })
})
