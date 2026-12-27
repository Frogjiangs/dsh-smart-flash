/** 0.3.0 standing fuzz (cross audit): seeded random state machine on `Lines`, the router the plugin really runs.
 *
 * Takes over the hard invariants of the three 0.2.x random models that drove the deleted `routing.ts`
 * (audit/h06/model, audit/s08/speed-model, audit/atk25/04-fuzz-invariants): each seed draws 1–3 Go accounts, 0–2 Ollama
 * accounts, the official balance on or off, random limits, and a list of actions: owner / T3 / marked / auxiliary
 * acquisitions, finishes (ok, 429 rate or quota with or without Retry-After, 5xx, 401/403/404, 402 / 余额不足, unknown,
 * cancelled), aborts while waiting, the official switch flipped, the total cap moved, picks, ↻ refresh and clock jumps.
 * After every grant and every step:
 *   I1 money   a seat on the official line only while its switch is on, and never for T3 work (a `t3-` id, a marked
 *              session), a droppable auxiliary call or a subscription-only request
 *   I2 seats   a line never holds more seats than its limit at the moment it grants one
 *   I3 cap     no seat is granted while the total cap is already full (official seats count)
 *   I4 paused  a line paused for 401/403/404 grants nothing until ↻ refresh or a save
 *   I5 rest    a line told to rest (Retry-After / quota reset) grants nothing before that time, unless refreshed
 *   I6 stop    an acquisition aborted while waiting never gets a seat
 *   I7 return  at the end every seat is back and nobody waits; after dispose() nothing is granted
 *   ATK25_LINES_SEEDS=2000 ATK25_LINES_STEPS=60 for a large run. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'

const SEEDS = Number(process.env.ATK25_LINES_SEEDS ?? 400)
const STEPS = Number(process.env.ATK25_LINES_STEPS ?? 40)
const OFF = OFFICIAL_BALANCE_ROUTE
const SAVED = { ...WAIT }
afterEach(() => { Object.assign(WAIT, SAVED); vi.useRealTimers() })

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const T: Record<string, Target> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFF]: { route: OFF, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: EndpointConfig): Target => {
  const t = T[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return { ...t, provider: ep.providerRef ?? t.provider }
}
function memStore(plan: EndpointPlan): EndpointStore & { plan(): EndpointPlan } {
  let p = structuredClone(plan)
  return {
    plan: () => structuredClone(p),
    read: () => structuredClone(p),
    save: next => (p = structuredClone({ ...next, revision: next.revision + 1 }), structuredClone(p)),
  }
}

function drawPlan(rnd: () => number, int: (a: number, b: number) => number): EndpointPlan {
  const groups: EndpointPlan['groups'] = []
  const endpoints: EndpointPlan['endpoints'] = []
  const nGo = int(1, 3), nOl = int(0, 2)
  for (let i = 1; i <= nGo; i++) {
    const limit = int(1, 3)
    groups.push({ id: `go-g${i}`, route: 'go', label: `Go ${i}`, limit })
    endpoints.push({ id: `go-${i}`, route: 'go', group: `go-g${i}`, label: `Go ${i}`, limit, enabled: true, providerRef: i === 1 ? 'opencode-go' : `opencode-go-${i}` })
  }
  for (let i = 1; i <= Math.max(1, nOl); i++) {
    const limit = int(1, 3)
    groups.push({ id: `ollama-g${i}`, route: 'ollama', label: `Ollama ${i}`, limit })
    endpoints.push({ id: `ollama-${i}`, route: 'ollama', group: `ollama-g${i}`, label: `Ollama ${i}`, limit,
      enabled: nOl > 0 && rnd() < 0.85, providerRef: i === 1 ? 'ollama-cloud' : `ollama-cloud-${i}` })
  }
  groups.push({ id: 'official-main', route: 'official', label: 'legacy', limit: 1 })
  endpoints.push({ id: 'official-1', route: 'official', group: 'official-main', label: 'legacy', limit: 1, enabled: false })
  const on = rnd() < 0.6, offLimit = int(1, 4)
  groups.push({ id: 'ds-main', route: OFF, label: '官方', limit: offLimit })
  endpoints.push({ id: 'ds-1', route: OFF, group: 'ds-main', label: '官方', limit: offLimit, enabled: on, paidApproved: on, providerRef: 'deepseek' })
  return { revision: 1, groups, endpoints }
}

type Kind = 'owner' | 't3' | 'marked' | 'aux' | 'subOnly'
type Held = { seat: Seat; session: string; kind: Kind }
type Waiting = { ac: AbortController; session: string; kind: Kind; aborted: boolean; done: boolean }
/** What the seeds exercised, so a run that silently does nothing fails too. */
const STATS = { grants: 0, official: 0, t3Waited: 0, paused: 0, rested: 0, aborted: 0, capped: 0, flips: 0 }

async function runSeed(seed: number): Promise<string[]> {
  const rnd = mulberry32(seed)
  const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1))
  const pickOf = <X>(xs: readonly X[]): X => xs[Math.floor(rnd() * xs.length)]!
  const faults: string[] = []
  const fail = (code: string, why: string) => { if (faults.length < 5) faults.push(`seed ${seed} ${code}: ${why}`) }
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 16, 8, 0, 0), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
  WAIT.attendedMs = 20_000; WAIT.unattendedMs = 120_000; WAIT.restMs = 500; WAIT.restMaxMs = 5_000; WAIT.rateMaxMs = 3_000
  const store = memStore(drawPlan(rnd, int))
  const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target })
  const owners = ['o1', 'o2', 'o3'], t3s = ['t3-mk2x9-aa11', 't3-mk2x9-bb22'], marked = 'w-marked'
  const unmark = lines.requireSubscription(marked)
  const held: Held[] = []
  const waiting: Waiting[] = []
  const paused = new Set<string>()
  const restUntil = new Map<string, number>()
  let cap: number | undefined
  const limitOf = (id: string) => lines.view('fuzz').endpoints.find(e => e.id === id)?.limit ?? 0

  const onGrant = (w: Waiting, seat: Seat): void => {
    w.done = true
    const now = Date.now()
    if (w.aborted) fail('I6', `aborted ${w.kind} ${w.session} got ${seat.endpointId}`)
    if (seat.route === OFF) {
      if (!lines.isOfficialEnabled()) fail('I1', `official seat for ${w.session} with the switch off`)
      if (w.kind !== 'owner') fail('I1', `official seat for ${w.kind} ${w.session}`)
    }
    const mine = held.filter(h => h.seat.endpointId === seat.endpointId).length + 1
    if (mine > limitOf(seat.endpointId)) fail('I2', `${seat.endpointId} holds ${mine} > limit ${limitOf(seat.endpointId)}`)
    if (cap !== undefined && held.length >= cap) fail('I3', `granted ${seat.endpointId} with ${held.length} out and cap ${cap}`)
    if (paused.has(seat.endpointId)) fail('I4', `${seat.endpointId} granted while paused`)
    if ((restUntil.get(seat.endpointId) ?? 0) > now) fail('I5', `${seat.endpointId} granted ${restUntil.get(seat.endpointId)! - now} ms before its rest ends`)
    held.push({ seat, session: w.session, kind: w.kind })
    STATS.grants++
    if (seat.route === OFF) STATS.official++
  }
  const acquire = (kind: Kind): void => {
    const session = kind === 'owner' || kind === 'subOnly' ? pickOf(owners) : kind === 't3' ? pickOf(t3s) : kind === 'marked' ? marked : pickOf([...owners, ...t3s])
    const ac = new AbortController()
    const w: Waiting = { ac, session, kind, aborted: false, done: false }
    waiting.push(w)
    const p = kind === 'aux' ? lines.acquire(session, ac.signal, undefined, 'title')
      : kind === 'subOnly' ? lines.acquire(session, ac.signal, undefined, undefined, { subscriptionOnly: true })
      : lines.acquire(session, ac.signal)
    p.then(seat => {
      if (w.aborted) { onGrant(w, seat); seat.finish({ state: 'cancelled' }); held.splice(held.findIndex(h => h.seat === seat), 1); return }
      onGrant(w, seat)
    }, () => { w.done = true })
  }
  const finish = (): void => {
    if (!held.length) return
    const at = Math.floor(rnd() * held.length)
    const [h] = held.splice(at, 1)
    const { seat } = h!
    seat.admit()
    const r = rnd()
    const now = Date.now()
    if (r < 0.45) {
      seat.finish({ state: 'ok', usage: { inputTokens: int(100, 9_000), outputTokens: int(1, 900) },
        metrics: { ttftMs: int(100, 20_000), genMs: int(100, 20_000), totalMs: 30_000, outputTokens: int(1, 900) } })
    } else if (r < 0.6) {
      const retryMs = rnd() < 0.5 ? int(1, 8) * 1_000 : undefined
      seat.finish({ state: 'refused', reason: pickOf(['rate', 'quota'] as const), ...retryMs === undefined ? {} : { retryMs } })
      if (retryMs !== undefined) STATS.rested++
      // 0.5.0 INV-08a: auxiliary failures are isolated from learn() and never cool down or mutate subscription line health.
      if (retryMs !== undefined && seat.route !== OFF && h!.kind !== 'aux') restUntil.set(seat.endpointId, Math.max(restUntil.get(seat.endpointId) ?? 0, now + retryMs))
    } else if (r < 0.68) {
      seat.finish({ state: 'refused', reason: 'upstream' })
    } else if (r < 0.74) {
      seat.finish({ state: 'refused', reason: pickOf(['auth', 'permission', 'model'] as const) })
      // 0.5.0 INV-08a: auxiliary failures never pause the shared subscription line.
      if (seat.route !== OFF && h!.kind !== 'aux') { paused.add(seat.endpointId); STATS.paused++ }
    } else if (r < 0.79) {
      seat.finish({ state: 'refused', reason: 'billing' })
    } else if (r < 0.9) {
      seat.finish({ state: 'unknown' })
    } else {
      seat.finish({ state: 'cancelled' })
    }
  }
  const flipOfficial = (): void => {
    const plan = store.plan()
    const ds = plan.endpoints.find(e => e.route === OFF)!
    const on = !lines.isOfficialEnabled()
    ds.enabled = on
    ds.paidApproved = on
    // A save lifts nothing by itself here, but it serves the queue at once: forget the model's pauses first (lenient).
    paused.clear()
    try { lines.save(plan) } catch { /* a refused save keeps the switch where it was */ }
  }

  for (let step = 0; step < STEPS; step++) {
    const r = rnd()
    if (r < 0.28) acquire('owner')
    else if (r < 0.38) acquire('t3')
    else if (r < 0.43) acquire('marked')
    else if (r < 0.5) acquire('aux')
    else if (r < 0.54) acquire('subOnly')
    else if (r < 0.72) finish()
    else if (r < 0.77) {
      const open = waiting.filter(w => !w.done && !w.aborted)
      if (open.length) { const w = pickOf(open); w.aborted = true; w.ac.abort(); STATS.aborted++; if (w.kind === 't3' || w.kind === 'marked') STATS.t3Waited++ }
    } else if (r < 0.81) { flipOfficial(); STATS.flips++ }
    else if (r < 0.84) {
      const next = rnd() < 0.3 ? undefined : int(1, 12)
      lines.setTotalLimit(next ?? null)
      cap = next
      if (next !== undefined) STATS.capped++
    } else if (r < 0.87) {
      lines.pick(pickOf(owners), pickOf(['auto', 'go', 'ollama', ...lines.isOfficialEnabled() ? [OFF] : []]), 'user')
    } else if (r < 0.9) {
      // ↻ refresh lifts pauses and rests and serves the queue synchronously, before it awaits the readings.
      paused.clear()
      restUntil.clear()
      await lines.refresh()
    }
    await vi.advanceTimersByTimeAsync(pickOf([0, 0, 50, 700, 3_000, 9_000]))
  }
  // I7: everything comes back.
  for (const w of waiting) if (!w.done && !w.aborted) { w.aborted = true; w.ac.abort() }
  await vi.advanceTimersByTimeAsync(0)
  while (held.length) held.pop()!.seat.finish({ state: 'cancelled' })
  await vi.advanceTimersByTimeAsync(0)
  if (lines.seatsOut() !== 0) fail('I7', `${lines.seatsOut()} seats still out`)
  if (lines.queued() !== 0) fail('I7', `${lines.queued()} still waiting`)
  unmark()
  lines.dispose()
  let late = false
  await lines.acquire('o1', new AbortController().signal).then(s => { late = true; s.finish({ state: 'cancelled' }) }, () => {})
  if (late) fail('I7', 'a seat after dispose()')
  vi.useRealTimers()
  Object.assign(WAIT, SAVED)
  return faults
}

describe('v26-invariants (f) on Lines: a stop while waiting for the total cap or for its own line', () => {
  it('leaves at once, gets no seat later, and leaves no waiter or seat behind', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 16, 8, 0, 0), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    const r = mulberry32(7)
    const lines = new Lines({ store: memStore(drawPlan(r, (a, b) => a + Math.floor(r() * (b - a + 1)))), registry: DEFAULT_REGISTRY, target })
    try {
      lines.setTotalLimit(1)
      const holder = await lines.acquire('o1', new AbortController().signal)
      // 1. Waiting for room under the cap.
      const capAc = new AbortController()
      let capGot: Seat | undefined, capErr: unknown
      void lines.acquire('o2', capAc.signal).then(x => { capGot = x }, e => { capErr = e })
      await vi.advanceTimersByTimeAsync(100)
      expect(lines.queued()).toBe(1)
      capAc.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(capErr, 'the stop ends the wait at once').toBeDefined()
      expect(lines.queued()).toBe(0)
      // 2. Waiting 5–8 s for its own full line (a turn going on).
      lines.setTotalLimit(null)
      lines.pick('o1', 'auto', 'user')
      const pinAc = new AbortController()
      let pinGot: Seat | undefined, pinErr: unknown
      void lines.acquire('o1', pinAc.signal, holder.endpointId === 'go-1' ? 'opencode-go' : undefined).then(x => { pinGot = x }, e => { pinErr = e })
      await vi.advanceTimersByTimeAsync(1_000)
      if (pinGot === undefined) {
        pinAc.abort()
        await vi.advanceTimersByTimeAsync(0)
        expect(pinErr).toBeDefined()
      } else pinGot.finish({ state: 'cancelled' })
      expect(lines.queued()).toBe(0)
      // Room comes back: nobody who stopped gets a seat.
      holder.finish({ state: 'ok' })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(capGot, 'a stopped wait never gets a seat later').toBeUndefined()
      expect(lines.seatsOut()).toBe(0)
      expect(lines.queued()).toBe(0)
    } finally { lines.dispose() }
  })
})

describe(`Lines seeded fuzz: money, seats, cap, pause, rest, stop, return (${SEEDS} seeds × ${STEPS} steps)`, () => {
  it('holds I1–I7 on every seed', async () => {
    const faults: string[] = []
    for (let s = 1; s <= SEEDS && faults.length < 10; s++) faults.push(...await runSeed(s))
    expect(faults).toEqual([])
    // The seeds really went through every path (a fuzz that grants nothing proves nothing).
    expect(STATS.grants).toBeGreaterThan(SEEDS * 5)
    for (const k of ['official', 't3Waited', 'paused', 'rested', 'aborted', 'capped', 'flips'] as const) expect(STATS[k], k).toBeGreaterThan(0)
  }, 120_000)
})
