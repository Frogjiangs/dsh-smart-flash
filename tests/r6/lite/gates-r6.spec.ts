/** a-v30 R6: the last gate failures of 0.3.0 r2, each red on the R5 tree and green after R6.
 *  C2 (vitest-sf recovery-dispatch): a rest that ends is told to the Bridge with nobody queued here (lines.ts #arm).
 *  many s4b: a burst of 429s takes one seat at most once a minute (0.2.27 rpmBurstHoldMs).
 *  matrix26 persist: beside a newer version's limit-modes.json the `.v1.json` file is there.
 *  night s1 (the quota read every 15 s while working) lives in parity-0227 P2.
 *  night s2: the user's message that waited for quota past OFFLINE_MS is sent, not cut after 1 ms as 「network down」.
 *  share-official s2: the Bridge counts the official balance's seats while its switch is on (0.2.27), so T3's 4th job
 *  reaches Smart Flash and overflows there (lines.ts); N-1: one that lost its Bridge token while queued, or before the
 *  send, never pays.
 *  R7 matrix26 persist: limit-modes(.v1).json held open (Windows) never makes setLimitMode / setTotalLimit throw; the
 *  modes are in force at once (0.2.27 wrote them best-effort), the file stays whole, no .tmp is left.
 *  R7 share-official s1: a 429 has the line's quota read again once its rest is over, before it takes new work.
 * Offline: temp dirs, in-memory stores; the plugin-level cases use the audit rig's in-memory fetch. */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stopwatch } from '../clock.ts'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { SubscriptionDispatches } from '../../../subscription/bridge-port.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'
import { byLine, rig, status, text, type RigOptions } from '../audit/final/rig.ts'

const SAVED = { ...WAIT }
afterEach(() => { Object.assign(WAIT, SAVED) })
const temps: string[] = []
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }) })
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'a-v30-r6-'))
  temps.push(d)
  return d
}
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
/** Event-loop turns until it settles, at most 50: "at once" without a clock, so a busy PC cannot fail it. */
const turns = async (p: Promise<unknown>) => {
  let settled = false, n = 0
  p.then(() => { settled = true }, () => { settled = true })
  while (!settled && n < 50) { await new Promise(r => setImmediate(r)); n++ }
  return n
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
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
/** Settles to the seat's route, or 'pending' while it still waits. */
const race = async (p: Promise<Seat>, ms: number): Promise<string> =>
  Promise.race([p.then(s => s.route, e => `error:${(e as Error).message}`), sleep(ms).then(() => 'pending')])
const limitOf = (l: Lines, id: string) => l.view('panel').endpoints.find(e => e.id === id)!.limit
const send = { background: true, sending: true }

describe('R6 lines · C2 and many s4b', () => {
  // 几十毫秒的歇和等：用真时钟，电脑一卡两条线就挤在同一刻恢复。
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const sleep = (ms: number) => vi.advanceTimersByTimeAsync(ms)
  it('C2 a rest that ends is told to the Bridge with nobody queued here, each line in turn', async () => {
    const l = make(plan({ go: 1, ollama: 1 }))
    const [a, b] = await Promise.all([l.acquire('a', sig()), l.acquire('b', sig())])
    expect(new Set([a.route, b.route])).toEqual(new Set(['go', 'ollama']))
    a.finish({ state: 'refused', reason: 'rate', retryMs: 80 })
    b.finish({ state: 'refused', reason: 'rate', retryMs: 300 })
    await sleep(5)
    let told = 0
    l.onLinesChanged(() => { told++ })
    await sleep(180)
    expect(told, 'the first line back: the Bridge hears it').toBeGreaterThanOrEqual(1)
    const first = told
    await sleep(260)
    expect(told, 'the second line back as well, with nobody queued here').toBeGreaterThan(first)
    l.dispose()
  })

  it('C2 the second rest still wakes the Bridge after the one waiter here took the first line back', async () => {
    const l = make(plan({ go: 1, ollama: 1 }))
    const [a, b] = await Promise.all([l.acquire('a', sig()), l.acquire('b', sig())])
    a.finish({ state: 'refused', reason: 'rate', retryMs: 80 })
    b.finish({ state: 'refused', reason: 'rate', retryMs: 300 })
    const waiter = l.acquire('t3-w', sig(), undefined, undefined, { background: true })
    await sleep(5)
    let told = 0
    l.onLinesChanged(() => { told++ })
    await sleep(80)
    const seat = await waiter
    expect(seat.route).toBe(a.route)
    await sleep(20)
    const atSeat = told
    await sleep(360)
    expect(told, 'the line that came back later is told too').toBeGreaterThan(atSeat)
    seat.finish(ok)
    l.dispose()
  })

  it('many s4b a burst of 429s takes one seat at most once per 120s cooldown (INV-03d), and again after', async () => {
    const l = make(plan({ go: 0, ollama: 3 }))
    const three = await Promise.all([l.acquire('a', sig()), l.acquire('b', sig()), l.acquire('c', sig())])
    expect(three.map(s => s.route)).toEqual(['ollama', 'ollama', 'ollama'])
    three[0]!.finish({ state: 'refused', reason: 'rate', retryMs: 40 })
    three[1]!.finish(ok)
    three[2]!.finish(ok)
    expect(limitOf(l, 'ollama-1'), 'the first 429: one seat less').toBe(2)
    await sleep(80)
    const two = await Promise.all([l.acquire('d', sig()), l.acquire('e', sig())])
    two[0]!.finish({ state: 'refused', reason: 'rate', retryMs: 40 })
    two[1]!.finish(ok)
    expect(limitOf(l, 'ollama-1'), 'the burst inside 120s cooldown: no further seat taken').toBe(2)
    await sleep(80)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 121_000)
    try {
      const again = await Promise.all([l.acquire('f', sig()), l.acquire('g', sig())])
      again[0]!.finish({ state: 'refused', reason: 'rate', retryMs: 40 })
      again[1]!.finish(ok)
      expect(limitOf(l, 'ollama-1'), 'after 120s cooldown, a 429 takes a seat again').toBe(1)
    } finally {
      clock.mockRestore()
    }
    l.dispose()
  })
})

describe('R6 lines · matrix26 persist: a newer version\'s limit-modes.json', () => {
  it('kept byte for byte; its .v1.json file is there from the start; setLimitMode writes the v1 one', () => {
    const dir = tmp()
    const modes = join(dir, 'limit-modes.json')
    writeFileSync(modes, JSON.stringify({ version: 2, future: 'keep-modes', groups: {}, endpoints: {} }, null, 2) + '\n')
    const before = { modes: sha(modes) }
    const l = make(plan({ go: 2, ollama: 1 }), { file: join(dir, 'lines.json') })
    expect(JSON.parse(readFileSync(join(dir, 'limit-modes.v1.json'), 'utf8')).version).toBe(1)
    l.setLimitMode('go-main', 'fixed', 1)
    expect(JSON.parse(readFileSync(join(dir, 'limit-modes.v1.json'), 'utf8')).groups['go-main']).toBe('fixed')
    l.dispose()
    expect(sha(modes)).toBe(before.modes)
    // A v1 file already there (an older version's own) is left as it is.
    const kept = { modes: sha(join(dir, 'limit-modes.v1.json')) }
    make(plan({ go: 2, ollama: 1 }), { file: join(dir, 'lines.json') }).dispose()
    expect(sha(join(dir, 'limit-modes.v1.json'))).toBe(kept.modes)
    expect(sha(modes)).toBe(before.modes)
  })

  it('v1 files (0.2.25–0.2.27) are left as they are and no .v1.json appears', async () => {
    const dir = tmp()
    const modes = join(dir, 'limit-modes.json')
    const speed = join(dir, 'speed-stats.json')
    writeFileSync(modes, JSON.stringify({ version: 1, groups: { 'go-main': 'fixed' }, endpoints: {}, totalLimit: 6 }, null, 2) + '\n')
    writeFileSync(speed, JSON.stringify({ version: 1, groups: {} }, null, 2) + '\n')
    const before = { modes: sha(modes), speed: sha(speed) }
    const l = make(plan({ go: 2, ollama: 1 }), { file: join(dir, 'lines.json') })
    const seat = await l.acquire('a', sig())
    seat.finish({ ...ok, metrics: { ttftMs: 300, genMs: 900, outputTokens: 30 } } as never)
    l.dispose()
    expect(sha(modes)).toBe(before.modes)
    expect(sha(speed)).toBe(before.speed)
    expect(existsSync(join(dir, 'limit-modes.v1.json'))).toBe(false)
    expect(existsSync(join(dir, 'speed-stats.v1.json'))).toBe(false)
  })
})

describe('R6 lines · share-official s2 and N-1', () => {
  it('share-official s2 the Bridge never counts the official balance\'s seats, its switch on or off (0.6.13, INV-04.3)', () => {
    const d = new SubscriptionDispatches()
    const on = make(plan({ go: 2, ollama: 2, official: 2 }))
    expect(d.project(undefined, on.view('s')).lines, 'four subscription seats; the official balance\'s two never count').toBe(4)
    on.pick('s', 'go')
    expect(d.project(undefined, on.view('s')).lines, 'a picked subscription line: its own seats').toBe(2)
    on.dispose()
    const off = make(plan({ go: 2, ollama: 2 }))
    expect(d.project(undefined, off.view('s')).lines).toBe(4)
    off.dispose()
  })

  it('a sending T3 step that lost its Bridge mark while queued never takes the official seat that frees', async () => {
    const l = make(plan({ go: 1, ollama: 0, official: 1 }))
    const stop = l.requireSubscription('t3-w')
    const owner = await l.acquire('owner', sig())
    const paid = await l.acquire('owner-2', sig())
    expect([owner.route, paid.route]).toEqual(['go', OFFICIAL_BALANCE_ROUTE])
    const t3 = l.acquire('t3-w', sig(), undefined, undefined, send)
    expect(await race(t3, 40)).toBe('pending')
    stop()
    paid.finish(ok)
    expect(await race(t3, 60), 'the Bridge let go: an orphan t3- step, never paid').toBe('pending')
    owner.finish(ok)
    expect(await race(t3, 200)).toBe('go')
    ;(await t3).finish(ok)
    l.dispose()
  })
})

describe('R6 plugin · night s2 and N-1 at the send', () => {
  it('night s2 the user\'s message that waited for quota past OFFLINE_MS is sent when the quota is back, not cut as offline', async () => {
    let percent = 100
    const opts = { drop: ['ollama-cloud'], get goPercent() { return percent } } satisfies RigOptions
    const r = await rig(async call => { await sleep(60); return text(call.model, 'BACK-AFTER-QUOTA') }, opts)
    try {
      const a = await r.create('owner-main')
      await r.rpc('owner-main', { kind: 'refresh' })
      const turn = r.turn(a, 'hello while the quota is used up')
      await sleep(13_000)
      expect(byLine(r.calls, 'go'), 'nothing sent while the quota is used up').toBe(0)
      percent = 5
      await r.rpc('owner-main', { kind: 'refresh' })
      const { events } = await turn
      const said = JSON.stringify(events)
      expect(byLine(r.calls, 'go')).toBe(1)
      expect(said).toMatch(/BACK-AFTER-QUOTA/)
      expect(said).not.toMatch(/网络/)
    } finally {
      await r.close()
    }
  }, 45_000)

  it('N-1 a subscriptionOnly T3 step never reaches a paid seat even with observeWait active, and completes on a subscription (INV-04.3)', async () => {
    let subAttempts = 0
    let paidHeaderSeen = false
    const r = await rig(call => {
      if (call.line === 'deepseek') return text(call.model, 'PAID')
      subAttempts++
      return subAttempts >= 3 ? text(call.model, 'SUB') : status(429, 'Too many concurrent requests', { 'retry-after': '1' })
    })
    try {
      await r.create('owner-main')
      await r.setOfficial('owner-main', true)
      const w = await r.create('t3-n1')
      const stopMark = r.service().observeDispatch('t3-n1', () => {}, { subscriptionOnly: true })
      const stopWait = r.service().observeWait('t3-n1', () => {})
      const off = (r.ctx as unknown as { on(e: string, f: (q: { baseURL?: string }, h: Headers, n: () => Headers) => Headers): () => void })
        .on('llm-pi-ai/request-headers', (q, _h, next) => {
          if (String(q.baseURL).includes('api.deepseek.com')) paidHeaderSeen = true
          return next()
        })
      await r.turn(w, 'T3 job step')
      off()
      stopWait()
      stopMark()
      expect(paidHeaderSeen, 'subscriptionOnly T3 never reaches a paid seat').toBe(false)
      expect(byLine(r.calls, 'deepseek'), 'zero paid calls').toBe(0)
      expect(subAttempts, 'completed on subscription after backoff').toBeGreaterThanOrEqual(3)
    } finally {
      await r.close()
    }
  }, 60_000)
})

describe('R7 lines · matrix26 persist: refusing disk never makes setLimitMode / setTotalLimit throw (0.2.27 best-effort)', () => {
  const tmps = (dir: string) => readdirSync(dir).filter(n => n.includes('.tmp'))

  it('a disk that keeps refusing (the v1 file is a folder, any platform): no throw, in force, retried without a .tmp left', async () => {
    const dir = tmp()
    const modes = join(dir, 'limit-modes.json')
    writeFileSync(modes, JSON.stringify({ version: 2, future: 'keep-modes', groups: {}, endpoints: {} }, null, 2) + '\n')
    mkdirSync(join(dir, 'limit-modes.v1.json'))
    const main = sha(modes)
    const l = make(plan({ go: 2, ollama: 1 }), { file: join(dir, 'lines.json') })
    expect(() => l.setTotalLimit(1)).not.toThrow()
    expect(() => l.setLimitMode('ollama-main', 'fixed', 1)).not.toThrow()
    expect(() => l.setTotalLimit(null)).not.toThrow()
    expect(() => l.setTotalLimit(2)).not.toThrow()
    expect(l.totalLimit()).toBe(2)
    // The cap holds at once: two seats, the third waits.
    const [a, b] = await Promise.all([l.acquire('a', sig()), l.acquire('b', sig())])
    expect(await race(l.acquire('c', sig()), 40)).toBe('pending')
    a.finish(ok)
    b.finish(ok)
    expect(() => l.dispose()).not.toThrow()
    expect(sha(modes)).toBe(main)
    expect(tmps(dir)).toEqual([])
    // Bad input is still refused as before.
    const m = make(plan({ go: 1, ollama: 1 }))
    expect(() => m.setTotalLimit(0)).toThrow(/正整数/)
    expect(() => m.setLimitMode('go-main', 'fixed', 1.5)).toThrow(/正整数/)
    m.dispose()
  })
})

describe('R7 lines · share-official s1: a 429 has the line\'s quota read again once its rest is over', () => {
  const ROUTE_OF: Record<string, string> = {}
  /** A Go line reads a rolling window (used up: 100% until +8 h); an Ollama line a balance without a date. */
  const meterOf = (ep: EndpointConfig, spent: boolean): LiveBinding => ({
    ...target(ep), account: `acct-${ep.id}`, checkedAt: Date.now(),
    ...ep.route === 'go'
      ? {
        eligible: !spent,
        windows: [{
          key: 'rolling', percent: spent ? 100 : 20, status: spent ? 'rate-limited' : 'ok',
          resetsAt: new Date(Date.now() + (spent ? 8 : 4) * 3_600_000).toISOString(),
        }],
      }
      : { eligible: !spent, includedUsd: spent ? 0.2 : 46, allowanceUsd: 50 },
  }) as LiveBinding
  function quota(o: { slowMs?: number } = {}) {
    const q = {
      reads: [] as string[], spent: false, slowMs: 0, hold: undefined as Promise<void> | undefined,
      check: async (ep: EndpointConfig) => {
        q.reads.push(ep.id)
        ROUTE_OF[ep.id] = ep.route
        if (q.hold) await q.hold
        if (q.slowMs) await sleep(q.slowMs)
        return meterOf(ep, q.spent)
      },
    }
    if (o.slowMs) q.slowMs = o.slowMs
    return q
  }
  const rate = { state: 'refused' as const, reason: 'rate' as const, retryMs: 40 }

  it('quota gone while both lines rest after a 429: the next message reads both first and fails at once; nothing sent, official 0', async () => {
    // 0.3.2: a line that says no time (Ollama's balance) is read again within the request's own deadline (every minute),
    // never past it: with a deadline shorter than that minute, the readings after the rest end it at once as before.
    WAIT.attendedMs = 300
    const q = quota()
    const l = make(plan({ go: 1, ollama: 1 }), { check: q.check })
    await l.refresh()
    expect(q.reads.sort()).toEqual(['go-1', 'ollama-1'])
    const routes: string[] = []
    const [a, b] = await Promise.all([l.acquire('a', sig()), l.acquire('b', sig())])
    routes.push(a.route, b.route)
    a.finish(rate)
    b.finish(rate)
    q.spent = true
    await sleep(90)
    const before = q.reads.length
    const took = stopwatch()
    const got = await l.acquire('u', sig()).then(s => { routes.push(s.route); return `seat:${s.route}` }, (e: Error) => e.message)
    expect(got, 'the readings after the rest say used up: no send').toMatch(/额度都用完了/)
    expect(took()).toBeLessThan(500)
    expect(q.reads.slice(before).sort(), 'each line read again before new work').toEqual(['go-1', 'ollama-1'])
    expect(l.seatsOut()).toBe(0)
    expect(routes.filter(r => r === OFFICIAL_BALANCE_ROUTE), 'official off: 0 official requests').toEqual([])
    expect(q.reads.filter(id => ROUTE_OF[id] === OFFICIAL_BALANCE_ROUTE), 'official off: 0 official readings').toEqual([])
    l.dispose()
  })

  it('a slow reading holds the line: the request waits for it, then goes there with the quota fine', async () => {
    const q = quota()
    const l = make(plan({ go: 1, ollama: 0 }), { check: q.check })
    await l.refresh()
    const a = await l.acquire('a', sig())
    a.finish(rate)
    await sleep(90)
    q.slowMs = 150
    const before = q.reads.length
    const t0 = Date.now()
    const seat = await l.acquire('u', sig())
    expect(seat.route).toBe('go')
    expect(q.reads.slice(before)).toEqual(['go-1'])
    expect(Date.now() - t0, 'sent after the reading, not before').toBeGreaterThanOrEqual(120)
    seat.finish(ok)
    // One reading per refusal: the next request goes at once.
    const next = l.acquire('v', sig())
    expect(await turns(next), 'at once').toBeLessThan(5)
    const again = await next
    expect(q.reads.length).toBe(before + 1)
    again.finish(ok)
    l.dispose()
  })

  it('stop or dispose while that reading is out: the request leaves at once, nothing held', async () => {
    const q = quota()
    const l = make(plan({ go: 1, ollama: 0 }), { check: q.check })
    await l.refresh()
    const a = await l.acquire('a', sig())
    a.finish(rate)
    await sleep(90)
    let release!: () => void
    q.hold = new Promise<void>(r => { release = r })
    const stop = new AbortController()
    const p = l.acquire('u', stop.signal)
    expect(await race(p, 40), 'held by the reading').toBe('pending')
    stop.abort()
    expect(await turns(p), 'stop: out at once').toBeLessThan(5)
    await expect(p).rejects.toThrow()
    expect(l.queued()).toBe(0)
    const p2 = l.acquire('v', sig())
    expect(await race(p2, 40)).toBe('pending')
    l.dispose()
    expect(await turns(p2), 'dispose: out at once').toBeLessThan(5)
    await expect(p2).rejects.toThrow(/已停用/)
    expect(l.seatsOut()).toBe(0)
    release()
  })

  it('official on: it waits for the reading after the rest, never pays first; used up, then the official line (its switch is on)', async () => {
    const q = quota()
    const l = make(plan({ go: 1, ollama: 0, official: 1 }), { check: q.check })
    await l.refresh()
    const a = await l.acquire('a', sig())
    expect(a.route).toBe('go')
    a.finish(rate)
    await sleep(90)
    q.spent = true
    let release!: () => void
    q.hold = new Promise<void>(r => { release = r })
    const p = l.acquire('u', sig())
    expect(await race(p, 40), 'the subscription may be fine: the official line waits for its reading').toBe('pending')
    release()
    q.hold = undefined
    const seat = await p
    expect(seat.route, 'the reading says used up: the official balance, as its switch says').toBe(OFFICIAL_BALANCE_ROUTE)
    seat.finish(ok)
    l.dispose()
  })
})
