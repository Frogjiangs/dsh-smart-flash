/** a-v30 R3: what 0.2.26 / 0.2.27 users already have, kept in 0.3.0 (red on the a-v30 of R2, green after R3).
 * 每月重置日 (setMonthlyResetDay, endpoints.monthly-resets.json both ways with 0.2.27, the balance's month, the panel field),
 * 总并行路数上限 (setTotalLimit, limit-modes.json v1, the cap on seats, rule 4 and the Bridge's `lines`), and the short wait
 * of a turn going on for its own full line (5–8 s, then a free subscription line; a user's pick and a hard pin never leave).
 * Also the queue wake R3 verification found lost when a Stop left the queue (lines.ts #leave, R2 A3-04 follow-up).
 * Offline: temp dirs, in-memory stores; the plugin-level cases use the rig's in-memory fetch. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stopwatch, until as clockUntil } from '../clock.ts'
import { createUserMessage, LlmAdapter, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import type { EndpointConfig, EndpointPlan, EndpointStore } from '../../../src/endpoints.ts'
import { SubscriptionDispatches } from '../../../subscription/bridge-port.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } from '../../../subscription/channels.ts'
import { wholeOf } from '../../../subscription/client-providers.ts'
import { changePlan } from '../../../subscription/plan-change.ts'
import { diagnoseRouteMeter, routeIssue, served } from '../subscription-ui/served.ts'
import { SharePolicySection } from '../../../subscription/client-share.tsx'
import type { LiveBinding } from '../../../subscription/contracts.ts'
import { asLiveView, formatWaitingText } from '../../../subscription/client-live.tsx'
import { monthlyAllowanceOf } from '../../../subscription/allowance.ts'
import { share, type ShareAccount } from '../../../subscription/choose.ts'
import { Lines, WAIT, type Seat, type Target } from '../../../subscription/lines.ts'
import { isUnattended } from '../../../subscription/request.ts'
import { adapterHost, broken as brokenReply, FakeRouter, GO, status as wireStatus } from '../history/fixture.ts'
import { prompt as userPrompt } from '../history/messages.ts'
import { byLine, deaf, rig, status, text } from '../audit/final/rig.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const SAVED = { ...WAIT }
beforeEach(() => { WAIT.attendedMs = 4_000; WAIT.unattendedMs = 4_000 })
afterEach(() => { Object.assign(WAIT, SAVED) })
const temps: string[] = []
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }) })
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'a-v30-r3-'))
  temps.push(d)
  return d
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
function plan(o: { go?: number; ollama?: number; official?: boolean } = {}): EndpointPlan {
  const go = o.go ?? 1, ol = o.ollama ?? 2, official = o.official ?? false
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: go },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: Math.max(1, ol) },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      { id: 'ds-main', route: OFFICIAL_BALANCE_ROUTE, label: '官方', limit: 4 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: go, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: Math.max(1, ol), enabled: ol > 0, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      { id: 'ds-1', label: '官方', route: OFFICIAL_BALANCE_ROUTE, group: 'ds-main', limit: 4, enabled: official, paidApproved: official,
        providerRef: 'deepseek' },
    ],
  }
}
const make = (p: EndpointPlan, extra: Partial<ConstructorParameters<typeof Lines>[0]> = {}) =>
  new Lines({ store: memStore(p), registry: DEFAULT_REGISTRY, target, ...extra })
/** Settles to the seat's route, or 'pending' while it still waits. */
const race = async (p: Promise<Seat>, ms: number): Promise<string> =>
  Promise.race([p.then(s => s.route, e => `error:${(e as Error).message}`), sleep(ms).then(() => 'pending')])

describe('每月重置日 (0.2.27): setMonthlyResetDay, its own file both ways, the month the balance counts', () => {
  it('sets, shows, writes endpoints.monthly-resets.json (never the SQLite rows), clears, and refuses 0 / 32 / text / official', () => {
    const dir = tmp()
    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), plan())
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target })
    try {
      lines.setMonthlyResetDay('ollama-main', 16)
      const v = lines.view('s')
      expect(v.groups.find(g => g.id === 'ollama-main')?.monthlyResetDay).toBe(16)
      expect(v.accounts?.find(a => a.group === 'ollama-main')?.monthlyResetDay).toBe(16)
      const side = () => JSON.parse(readFileSync(join(dir, 'endpoints.monthly-resets.json'), 'utf8'))
      expect(side()).toEqual({ version: 1, groups: { 'ollama-main': 16 } })
      const db = new DatabaseSync(join(dir, 'endpoints.sqlite'), { readOnly: true })
      const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
      for (const { name } of rows) {
        for (const r of db.prepare(`SELECT * FROM ${name}`).all()) expect(JSON.stringify(r)).not.toMatch(/monthlyResetDay/)
      }
      db.close()
      for (const bad of [0, 32, 1.5, '16' as Any]) expect(() => lines.setMonthlyResetDay('ollama-main', bad)).toThrow(/1 到 31/)
      expect(() => lines.setMonthlyResetDay('ds-main', 3)).toThrow(/找不到/)
      expect(() => lines.setMonthlyResetDay('nope', 3)).toThrow(/找不到/)
      expect(side().groups).toEqual({ 'ollama-main': 16 })
      lines.setMonthlyResetDay('ollama-main', null)
      expect(side().groups).toEqual({})
      expect(lines.view('s').groups.find(g => g.id === 'ollama-main')?.monthlyResetDay).toBeUndefined()
    } finally {
      lines.dispose()
      store.close()
    }
  })

  it('a day 0.2.27 wrote is read, kept by a panel save, and what 0.3.0 writes 0.2.27 reads back', () => {
    const dir = tmp()
    writeFileSync(join(dir, 'endpoints.monthly-resets.json'), JSON.stringify({ version: 1, groups: { 'go-main': 9 } }))
    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), plan())
    const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target })
    try {
      expect(lines.view('s').groups.find(g => g.id === 'go-main')?.monthlyResetDay).toBe(9)
      lines.save(changePlan(lines.endpointPlan(), { group: 'go-main', set: { label: '改个名字' } }))
      lines.setMonthlyResetDay('ollama-main', 31)
      const again = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), plan())
      expect(Object.fromEntries(again.read().groups.map(g => [g.id, g.monthlyResetDay]))).toMatchObject({ 'go-main': 9, 'ollama-main': 31 })
      again.close()
    } finally {
      lines.dispose()
      store.close()
    }
  })

  // Blank clears it and 32 is refused beside the field: endpoint-ui/monthly-reset-day.spec.tsx, on the panel itself.
  it('the panel field: full-width digits are the same number, anything else is none', () => {
    expect(wholeOf('１６')).toBe(16)
    expect(wholeOf(' 5 ')).toBe(5)
    for (const text of ['', ' ', 'abc', '1.5', '-1', '0']) expect(wholeOf(text), text).toBeNaN()
  })

  it('the balance counts days to the user\'s reset when upstream gives none; upstream\'s date wins; else 30', () => {
    const now = Date.UTC(2026, 11, 17, 12)
    const meter = { eligible: true, checkedAt: now, includedUsd: 6, allowanceUsd: 12 }
    expect(monthlyAllowanceOf(meter, now)?.daysLeft).toBe(30)
    expect(monthlyAllowanceOf(meter, now, 20)?.daysLeft).toBeCloseTo(2.5, 5)
    expect(monthlyAllowanceOf(meter, now, 17)?.daysLeft).toBeCloseTo(30.5, 5)
    // February has no 31st: the last day stands in.
    expect(monthlyAllowanceOf(meter, Date.UTC(2027, 1, 10), 31)?.daysLeft).toBeCloseTo(18, 5)
    const windowed = { ...meter, windows: [{ key: 'monthly', percent: 40, status: 'ok', resetsAt: new Date(now + 86_400_000).toISOString() }] }
    expect(monthlyAllowanceOf(windowed, now, 20)?.daysLeft).toBeCloseTo(1, 5)
    expect(monthlyAllowanceOf({ ...windowed, windows: [{ ...windowed.windows[0]!, resetsAt: '' }] }, now, 20)?.daysLeft).toBeCloseTo(2.5, 5)
  })
})

describe('总并行路数上限 (0.2.26): setTotalLimit, limit-modes.json v1, the cap, rule 4 and the Bridge', () => {
  it('persists as 0.2.26 does (version 1, beside the groups it keeps), survives a restart, refuses 0 / -1 / 1.5 / past the bound, clears', () => {
    const dir = tmp()
    const modesFile = join(dir, 'limit-modes.json')
    writeFileSync(modesFile, JSON.stringify({ version: 1, groups: { 'go-main': 'fixed' }, endpoints: {} }))
    const lines = make(plan({ go: 4 }), { modesFile })
    lines.setTotalLimit(2)
    expect(JSON.parse(readFileSync(modesFile, 'utf8'))).toEqual({ version: 1, groups: { 'go-main': 'fixed' }, endpoints: {}, totalLimit: 2 })
    expect(lines.view('s').capacity).toMatchObject({ userTotalLimit: 2, totalEffectiveLimit: 2 })
    for (const bad of [0, -1, 1.5, 10_001, '2' as Any]) expect(() => lines.setTotalLimit(bad)).toThrow(/正整数/)
    lines.dispose()
    const after = make(plan({ go: 4 }), { modesFile })
    expect(after.totalLimit()).toBe(2)
    after.setTotalLimit(null)
    expect(JSON.parse(readFileSync(modesFile, 'utf8'))).not.toHaveProperty('totalLimit')
    expect(after.view('s').capacity).not.toHaveProperty('userTotalLimit')
    after.dispose()
  })

  it('caps seats at once; lowered mid-flight it stops nobody, and the next waits for room', async () => {
    const lines = make(plan({ go: 4, ollama: 0 }))
    const out = [await lines.acquire('a', sig()), await lines.acquire('b', sig()), await lines.acquire('c', sig())]
    lines.setTotalLimit(2)
    expect(lines.seatsOut()).toBe(3)
    const next = lines.acquire('d', sig())
    expect(await race(next, 50)).toBe('pending')
    out[0]!.finish(ok)
    expect(await race(next, 50)).toBe('pending')
    out[1]!.finish(ok)
    expect(await race(next, 100)).toBe('go')
    expect(lines.view('a').capacity?.totalInFlight).toBe(2)
    out[2]!.finish(ok)
    ;(await next).finish(ok)
    lines.dispose()
  })

  it('under the cap, T3\'s work leaves the owner the last seat (rule 4): at most one of two', async () => {
    const lines = make(plan({ go: 4, ollama: 0 }))
    lines.setTotalLimit(2)
    const first = await lines.acquire('t3-a', sig())
    const second = lines.acquire('t3-b', sig())
    expect(await race(second, 50)).toBe('pending')
    const owner = await race(lines.acquire('owner', sig()), 50)
    expect(owner).toBe('go')
    first.finish(ok)
    lines.dispose()
  })

  it('the Bridge opens no more than the cap (bridge-port `lines`)', () => {
    const lines = make(plan({ go: 3, ollama: 2 }))
    const project = () => new SubscriptionDispatches().project(undefined, lines.view('s')).lines
    expect(project()).toBe(5)
    lines.setTotalLimit(2)
    expect(project()).toBe(2)
    lines.setTotalLimit(6)
    expect(project()).toBe(5)
    lines.dispose()
  })
})

describe('a turn going on waits for its own full line, then a free subscription line', () => {
  const hold = async (lines: Lines, route: string, sid = 'holder') => {
    lines.pick(sid, route, 'user')
    const seat = await lines.acquire(sid, sig())
    expect(seat.route).toBe(route)
    return seat
  }

  /** Answered once on Go: that is its account from now on. */
  const goOn = async (lines: Lines, sid = 's1') => {
    const seat = await lines.acquire(sid, sig())
    expect(seat.route).toBe('go')
    expect(seat.admit()).toBe(true)
    seat.finish(ok)
  }

  it('waits, then moves to the free subscription line, never to the official one that is free as well', async () => {
    const lines = make(plan({ official: true }))
    await goOn(lines)
    WAIT.attendedMs = 200
    const go = await hold(lines, 'go')
    const t0 = Date.now(), took = stopwatch()
    const seat = await lines.acquire('s1', sig(), undefined, undefined, { unattended: true })
    const waited = Date.now() - t0, own = took()
    expect(seat.route).toBe('ollama')
    expect(waited).toBeGreaterThanOrEqual(180)
    expect(own).toBeLessThan(1_500)
    seat.finish(ok)
    go.finish(ok)
    lines.dispose()
  })

  it('its own line freeing within the wait takes it back', async () => {
    const lines = make(plan())
    await goOn(lines)
    const go = await hold(lines, 'go')
    const p = lines.acquire('s1', sig(), undefined, undefined, { unattended: true })
    expect(await race(p, 60)).toBe('pending')
    go.finish(ok)
    expect(await race(p, 60)).toBe('go')
    ;(await p).finish(ok)
    lines.dispose()
  })

  it('a fresh message is not held, and with no free subscription line nothing spills', async () => {
    const lines = make(plan({ ollama: 1 }))
    await goOn(lines)
    const go = await hold(lines, 'go')
    const fresh = lines.acquire('fresh', sig())
    expect(await race(fresh, 40)).toBe('ollama')
    const p = lines.acquire('s1', sig(), undefined, undefined, { unattended: true })
    expect(await race(p, 600)).toBe('pending')
    // Rule 4 keeps the last free seat for the owner; with both back, the turn goes on on its own line.
    go.finish(ok)
    ;(await fresh).finish(ok)
    expect(await race(p, 60)).toBe('go')
    lines.dispose()
  })

  it('a line the user picked is never left, past the wait as well', async () => {
    const lines = make(plan({ official: true }))
    const go = await hold(lines, 'go')
    lines.pick('s1', 'go', 'user')
    const p = lines.acquire('s1', sig(), undefined, undefined, { unattended: true })
    expect(await race(p, 700)).toBe('pending')
    go.finish(ok)
    expect(await race(p, 60)).toBe('go')
    lines.dispose()
  })
})

describe('the plugin carries both commands over the panel RPC (index.ts)', () => {
  it('setMonthlyResetDay and setTotalLimit over the panel RPC, written where 0.2.27 reads them', async () => {
    const r = await rig(call => text(call.model))
    try {
      await r.create('owner')
      const set = await r.rpc('owner', { kind: 'setMonthlyResetDay', groupId: 'ollama-main', monthlyResetDay: 16 })
      expect(set.groups.find((g: Any) => g.id === 'ollama-main')?.monthlyResetDay).toBe(16)
      await expect(r.rpc('owner', { kind: 'setMonthlyResetDay', groupId: 'ollama-main', monthlyResetDay: 0 })).rejects.toThrow()
      await expect(r.rpc('owner', { kind: 'setMonthlyResetDay', groupId: 'ollama-main', monthlyResetDay: 32 })).rejects.toThrow()
      const side = JSON.parse(readFileSync(join(r.stateDir, 'endpoints.monthly-resets.json'), 'utf8'))
      expect(side.groups['ollama-main']).toBe(16)
      const capped = await r.rpc('owner', { kind: 'setTotalLimit', limit: 2 })
      expect(capped.capacity.userTotalLimit).toBe(2)
      expect(JSON.parse(readFileSync(join(r.stateDir, 'limit-modes.json'), 'utf8')).totalLimit).toBe(2)
      expect(r.service().project('owner').lines).toBeLessThanOrEqual(2)
      expect(existsSync(join(r.stateDir, 'limit-modes.json'))).toBe(true)
    } finally {
      await r.close()
    }
  }, 30_000)
})

describe('found in R3 verification: a Stop in the queue never cancels a wake that is already due (R2 A3-04 follow-up)', () => {
  it('a line whose rest ended while the event loop was busy still serves the queue after another waiter leaves', async () => {
    WAIT.restMs = 30
    const lines = make(plan({ ollama: 0 }))
    const first = await lines.acquire('a', sig())
    const owner = lines.acquire('b', sig())
    const ac = new AbortController()
    const other = lines.acquire('c', ac.signal).catch(() => 'left')
    first.finish({ state: 'refused', reason: 'upstream' })
    // The rest ends (its wake is due) while this turn of the event loop still runs; then a Stop leaves the queue.
    const until = Date.now() + 60
    while (Date.now() < until) { /* busy: the due timer cannot run yet */ }
    ac.abort()
    expect(await other).toBe('left')
    expect(await race(owner, 300)).toBe('go')
    ;(await owner).finish(ok)
    lines.dispose()
  })
})

// ── r2 · lock 1 (r2-lock1-design SPEC P1–P11) and the share-official / matrix26 gates ─────────────────────────────────
// Red on the R4 tree (manifest d52d8226…), green after R5. Lines-level cases use in-memory stores and a fake check();
// the plugin-level ones the rig's in-memory fetch.
const okState = { state: 'ok' as const }
type MeterIn = Partial<LiveBinding>
const goMeter = (used: number, resetsAt: number): MeterIn => ({
  eligible: used < 90, checkedAt: Date.now(),
  windows: [{ key: 'rolling', percent: used, resetsAt: new Date(resetsAt).toISOString(), status: used >= 90 ? 'rate-limited' : 'ok' }],
})
const ollamaMeter = (usd: number): MeterIn => ({ eligible: usd >= 1, checkedAt: Date.now(), includedUsd: usd, allowanceUsd: 50 })
const bind = (ep: EndpointConfig, m: MeterIn): LiveBinding =>
  ({ ...target(ep), account: `acct-${ep.id}`, eligible: true, checkedAt: Date.now(), ...m }) as LiveBinding
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

describe('r2 P1/P3 · a reading that says used up keeps the line from work; only a newer reading brings it back', () => {
  it('P1 a reset more than a week away is named as it is: in the wait beside a line without a date, and when it fails at once', async () => {
    WAIT.attendedMs = 120_000
    WAIT.unattendedMs = 6 * 3_600_000
    const back = Date.now() + 20 * 86_400_000, day = new Date(back)
    const check = async (ep: EndpointConfig) => bind(ep, ep.route === 'go' ? goMeter(100, back) : ollamaMeter(0))
    const both = make(plan({ go: 1, ollama: 1 }), { check })
    await both.refresh()
    const seat = both.acquire('u', sig())
    expect(await race(seat, 40)).toBe('pending')
    expect(both.waiting('u')).toMatchObject({ reason: 'quota_reset', until: back })
    both.dispose()
    await seat.catch(() => {})
    const alone = make(plan({ go: 1, ollama: 0 }), { check })
    await alone.refresh()
    expect(await race(alone.acquire('u', sig()), 40)).toContain(`${day.getMonth() + 1}月${day.getDate()}日`)
    alone.dispose()
  })

  it('P1 waits for the reset (quota_reset, until = reset, says it can be stopped); refresh and a key change do not lift it', async () => {
    WAIT.attendedMs = 120_000
    WAIT.unattendedMs = 6 * 3_600_000
    const back = Date.now() + 90_000
    let used = 100
    const l = make(plan({ go: 1, ollama: 0 }), { check: async ep => bind(ep, goMeter(used, back)) })
    await l.refresh()
    const seat = l.acquire('u', sig())
    expect(await race(seat, 40)).toBe('pending')
    expect(l.waiting('u')).toMatchObject({ reason: 'quota_reset', until: back })
    // 0.4.30: the Host sends facts; the panel's one sentence says what to do.
    const said = formatWaitingText(l.waiting('u')!, l.waitDetail('u'), asLiveView(l.view('u')), Date.now())
    expect(said).toMatch(/停止/)
    // Only one line here: nothing to change to.
    expect(said).not.toMatch(/换/)
    expect(l.view('u').message).toBeUndefined()
    expect(l.view('u').endpoints.find(e => e.id === 'go-1')).toMatchObject({ state: 'cooldown', reason: '额度用完', retryAtMs: back })
    await l.refresh()
    expect(await race(seat, 40)).toBe('pending')
    l.invalidateProviders()
    expect(await race(seat, 40)).toBe('pending')
    used = 10
    l.invalidateProviders()
    expect(await race(seat, 300)).toBe('go')
    ;(await seat).finish(okState)
    l.dispose()
  })

  it('P1-B7 a reset that came and went without the quota: read again 10, 20, 40, 60 s apart, never in a loop', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 17, 3, 0, 0), toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      WAIT.attendedMs = 120_000
      WAIT.unattendedMs = 6 * 3_600_000
      let reads = 0
      let back = false
      const l = make(plan({ go: 1, ollama: 0 }), {
        check: async ep => { reads++; return bind(ep, back ? goMeter(10, Date.now() + 3_600_000) : goMeter(100, Date.now() - 1_000)) },
      })
      await l.refresh()
      let got = 'pending'
      let failed: unknown
      l.acquire('u', sig()).then(s => { got = s.route; s.finish(okState) }, e => { failed = e })
      await vi.advanceTimersByTimeAsync(120_000)
      expect(failed).toBeUndefined()
      expect(got).toBe('pending')
      expect(reads).toBeLessThanOrEqual(6)
      back = true
      await vi.advanceTimersByTimeAsync(61_000)
      expect(got).toBe('go')
      l.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('P3 every line back only past 6 h (or never said): refused at once with the time; +5 min: the user waits past 2 min', async () => {
    WAIT.attendedMs = 60
    WAIT.unattendedMs = 6 * 3_600_000
    const far = make(plan({ go: 1, ollama: 1 }), {
      check: async ep => bind(ep, ep.route === 'go' ? goMeter(100, Date.now() + 8 * 3_600_000) : ollamaMeter(0.2)),
    })
    await far.refresh()
    const took = stopwatch()
    await expect(far.acquire('u', sig())).rejects.toThrow(/约 (?:明天 |\d+月\d+日 )?\d{2}:\d{2} 恢复/)
    expect(took()).toBeLessThan(50)
    expect(far.seatsOut()).toBe(0)
    far.dispose()
    const near = make(plan({ go: 1, ollama: 0 }), { check: async ep => bind(ep, goMeter(100, Date.now() + 5 * 60_000)) })
    await near.refresh()
    const seat = near.acquire('u', sig())
    expect(await race(seat, 200)).toBe('pending')
    near.dispose()
    await seat.catch(() => {})
  })

  it('P3 a waiting conversation moved to a free line takes it in the same tick (pick wakes the queue)', async () => {
    const l = make(plan({ go: 1, ollama: 1 }))
    l.pick('h', 'go', 'user')
    const hold = await l.acquire('h', sig())
    l.pick('u', 'go', 'user')
    let got: string | undefined
    const seat = l.acquire('u', sig()).then(s => { got = s.route; return s })
    await sleep(20)
    expect(got).toBeUndefined()
    l.pick('u', 'ollama', 'user')
    await Promise.resolve()
    await Promise.resolve()
    expect(got).toBe('ollama')
    ;(await seat).finish(okState)
    hold.finish(okState)
    l.dispose()
  })
})

describe('r2 P1/P2 · the official balance fills in for used-up subscriptions, never before a reading that may bring one back', () => {
  it('every subscription used up, the official switch on: the official line at once', async () => {
    const l = make(plan({ go: 1, ollama: 0, official: true }), { check: async ep => bind(ep, goMeter(100, Date.now() + 3_600_000)) })
    await l.refresh()
    const seat = await l.acquire('u', sig())
    expect(seat.route).toBe(OFFICIAL_BALANCE_ROUTE)
    seat.finish(okState)
    l.dispose()
  })

  it('a used-up line due to be read again: the official line waits for that reading (a check that fails ends the wait)', async () => {
    let hang: { reject(e: Error): void } | undefined
    const l = make(plan({ go: 1, ollama: 0, official: true }), {
      check: ep => hang === undefined ? Promise.resolve(bind(ep, goMeter(100, Date.now() + 40)))
        : new Promise<LiveBinding>((_r, reject) => { hang = { reject } }),
    })
    await l.refresh()
    await sleep(80)
    hang = { reject: () => {} }
    const seat = l.acquire('u', sig())
    expect(await race(seat, 60)).toBe('pending')
    hang.reject(Error('check timed out after 8 s'))
    expect(await race(seat, 200)).toBe(OFFICIAL_BALANCE_ROUTE)
    ;(await seat).finish(okState)
    l.dispose()
  })

  it('P2 a working line is read again once its reading is 15 s old (night s1, 0.2.27 read every 10 s), in the background', async () => {
    expect(SAVED.workReadMs).toBe(15_000)
    WAIT.workReadMs = 40
    let reads = 0
    let hold = false
    const l = make(plan({ go: 1, ollama: 0 }), {
      check: ep => { reads++; return hold ? new Promise<LiveBinding>(() => {}) : Promise.resolve(bind(ep, goMeter(10, Date.now() + 3_600_000))) },
    })
    await l.refresh()
    await sleep(60)
    hold = true
    const before = reads
    const seat = await Promise.race([l.acquire('u', sig()), sleep(100).then(() => undefined)])
    expect(seat?.route).toBe('go')
    await sleep(5)
    expect(reads).toBe(before + 1)
    seat!.finish(okState)
    l.dispose()
  })
})

describe('r2 P8/P9 and share-official s4 · 「平时怎么分」 as the user set it, and speed only where it belongs', () => {
  const acc = (group: string, dailyRate: number, steps: number, order: number): ShareAccount =>
    ({ group, route: 'go', label: group, dailyRate, steps, weight: 50, order })
  it('P8 balance: accounts within 90% of the most left per day take turns (fewer steps first); far below keeps the top', () => {
    expect(share('balance', [acc('go-1', 4.6, 0, 0), acc('go-2', 4.8, 0, 1), acc('ollama', 3, 0, 2)])[0]!.group).toBe('go-2')
    expect(share('balance', [acc('go-1', 4.6, 3, 0), acc('go-2', 4.8, 4, 1), acc('ollama', 3, 0, 2)])[0]!.group).toBe('go-1')
    expect(share('balance', [acc('go-1', 3, 0, 0), acc('go-2', 5, 9, 1), acc('ollama', 3.07, 0, 2)]).map(a => a.group))
      .toEqual(['go-2', 'ollama', 'go-1'])
  })

  it('P9 有界自恢复（INV-03a）：健康满载绝不突破初始上限，429 独立向下收紧不误伤他线，稳态 5 分钟后放回原上限', async () => {
    expect(SAVED.probeGapMs).toBe(15_000)
    vi.useFakeTimers()
    WAIT.probeGapMs = 150
    const l = make(plan({ go: 2, ollama: 2 }))
    try {
      l.pick('g1', 'go', 'user'); l.pick('g2', 'go', 'user')
      l.pick('o1', 'ollama', 'user'); l.pick('o2', 'ollama', 'user')
      const limits = () => l.view('x').endpoints.filter(e => e.route !== OFFICIAL_BALANCE_ROUTE && e.route !== 'official').map(e => e.limit)
      for (let i = 0; i < 5; i++) {
        const [g1, g2, o1, o2] = await Promise.all([l.acquire('g1', sig()), l.acquire('g2', sig()), l.acquire('o1', sig()), l.acquire('o2', sig())])
        g1.finish(okState); g2.finish(okState); o1.finish(okState); o2.finish(okState)
      }
      expect(limits()).toEqual([2, 2])
      const [g1, g2] = await Promise.all([l.acquire('g1', sig()), l.acquire('g2', sig())])
      g1.finish({ state: 'refused', reason: 'rate', retryMs: 40 })
      g2.finish(okState)
      expect(limits()).toEqual([1, 2])
      await vi.advanceTimersByTimeAsync(200)
      for (let i = 0; i < 5; i++) {
        const [g, o1, o2] = await Promise.all([l.acquire('g1', sig()), l.acquire('o1', sig()), l.acquire('o2', sig())])
        g.finish(okState); o1.finish(okState); o2.finish(okState)
      }
      expect(limits()).toEqual([1, 2])
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
      for (let i = 0; i < 5; i++) {
        const [g, o1, o2] = await Promise.all([l.acquire('g1', sig()), l.acquire('o1', sig()), l.acquire('o2', sig())])
        g.finish(okState); o1.finish(okState); o2.finish(okState)
      }
      expect(limits()).toEqual([2, 2])
      // 回到初始上限 2 后继续健康满载，绝不突破 [2, 2]
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 1_000)
      for (let i = 0; i < 5; i++) {
        const [ga, gb, o1, o2] = await Promise.all([l.acquire('g1', sig()), l.acquire('g2', sig()), l.acquire('o1', sig()), l.acquire('o2', sig())])
        ga.finish(okState); gb.finish(okState); o1.finish(okState); o2.finish(okState)
      }
      expect(limits()).toEqual([2, 2])
    } finally {
      l.dispose()
      vi.useRealTimers()
    }
  })

  /** Two Go accounts: go-1 answers far slower than go-2 (same route), in the share mode given. */
  const slowSameRoute = async (mode: 'balance' | 'ratio' | 'order') => {
    const p: EndpointPlan = {
      revision: 1,
      groups: [
        { id: 'go-main', route: 'go', label: 'Go 1', limit: 1 },
        { id: 'go-two', route: 'go', label: 'Go 2', limit: 1 },
        { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 },
        { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      ],
      endpoints: [
        { id: 'go-1', label: 'Go 1', route: 'go', group: 'go-main', limit: 1, enabled: true, providerRef: 'opencode-go' },
        { id: 'go-2', label: 'Go 2', route: 'go', group: 'go-two', limit: 1, enabled: true, providerRef: 'opencode-go-2' },
        { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: false, providerRef: 'ollama-cloud' },
        { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ],
    }
    const l = make(p)
    l.setSharePolicy(mode === 'ratio' ? { mode, weights: { 'go-main': 80, 'go-two': 20 } } : mode === 'order'
      ? { mode, order: ['go-main', 'go-two'] } : { mode })
    for (const [sid, exclude, ttftMs] of [['a', 'go-2', 5_000], ['b', 'go-1', 100]] as const) {
      const s = await l.acquire(sid, sig(), undefined, undefined, { excludeEndpoints: [exclude] })
      s.finish({ state: 'ok', metrics: { ttftMs } })
    }
    const s = await l.acquire('fresh', sig())
    s.finish({ state: 'cancelled' })
    l.dispose()
    return s.endpointId
  }
  it('share-official s4: an account measured far slower than its sibling keeps its turn, whatever the share mode', async () => {
    for (const mode of ['balance', 'ratio', 'order'] as const) expect(await slowSameRoute(mode), mode).toBe('go-1')
  })

  it('share-official s4: one long reply with few words moves a line\'s speed at most 4×', async () => {
    const l = make(plan({ go: 1, ollama: 1 }))
    const reply = async (route: 'go' | 'ollama', metrics: { ttftMs: number; genMs?: number; outputTokens?: number }) => {
      l.pick('s', route, 'user')
      const s = await l.acquire('s', sig())
      s.finish({ state: 'ok', metrics })
    }
    for (let i = 0; i < 2; i++) {
      await reply('go', { ttftMs: 1_000 })
      await reply('ollama', { ttftMs: 1_000 })
    }
    await reply('go', { ttftMs: 60, genMs: 4_800, outputTokens: 30 })
    const est = (g: string) => l.view('s').groups.find(x => x.id === g)!.speed!.estMs
    expect(est('go-main')).toBeLessThan(3 * est('ollama-main'))
    l.dispose()
  })
})

describe('r2 P10/P11 · who is watching, and a newer version\'s files are never written over', () => {
  const said = (kind: string) => createUserMessage({ source: { kind } as never, content: [{ type: 'text', text: kind }] })
  it('P10 another agent\'s message is unattended; the user\'s own message after it is not', () => {
    const answer = { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } as never
    expect(isUnattended([said('agent-message')]), 'a subagent\'s first step').toBe(true)
    expect(isUnattended([said('user'), answer, said('agent-message')])).toBe(true)
    expect(isUnattended([said('agent-message'), said('user')])).toBe(false)
  })

  it('P11 lines.json of version 2: read, its off kept, never written (lines.v1.json instead); one written meanwhile is left too', async () => {
    const dir = tmp()
    const file = join(dir, 'lines.json')
    writeFileSync(file, JSON.stringify({ version: 2, lines: { 'go-1': { limit: 3 } }, officialOff: true, offBy: 'user', future: 1 }))
    const before = sha(file)
    const l = make(plan({ go: 2, ollama: 0, official: true }), { file })
    expect(l.isOfficialEnabled()).toBe(false)
    expect(sha(file)).toBe(before)
    expect(existsSync(join(dir, 'lines.v1.json'))).toBe(true)
    l.dispose()
    const dir2 = tmp()
    const file2 = join(dir2, 'lines.json')
    const k = make(plan({ go: 2, ollama: 0 }), { file: file2 })
    const [a, b] = await Promise.all([k.acquire('a', sig()), k.acquire('b', sig())])
    a.finish({ state: 'refused', reason: 'rate' })
    b.finish(okState)
    writeFileSync(file2, JSON.stringify({ version: 2, lines: {} }))
    const mid = sha(file2)
    k.dispose()
    expect(sha(file2)).toBe(mid)
    expect(JSON.parse(readFileSync(join(dir2, 'lines.v1.json'), 'utf8')).version).toBe(1)
  })

  it('P11 the monthly reset days file written by a newer version while running is not written over', () => {
    const dir = tmp()
    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), plan({ go: 1 }))
    try {
      const days = join(dir, 'endpoints.monthly-resets.json')
      const first = structuredClone(store.read())
      first.groups.find(g => g.id === 'go-main')!.monthlyResetDay = 9
      store.save(first)
      writeFileSync(days, JSON.stringify({ version: 2, groups: { 'go-main': 3 } }))
      const before = sha(days)
      const next = structuredClone(store.read())
      next.groups.find(g => g.id === 'go-main')!.monthlyResetDay = 12
      store.save(next)
      expect(sha(days)).toBe(before)
      expect(JSON.parse(readFileSync(join(dir, 'endpoints.monthly-resets.v1.json'), 'utf8')).groups['go-main']).toBe(12)
    } finally {
      store.close()
    }
  })
})

describe('r2 P5–P7 and matrix26 · what a step ends with', () => {
  it('P6 the third break of one step ends with a code DSH offers 「继续生成」 for, saying it was redone twice', async () => {
    const host = await adapterHost(c => brokenReply(c.body.model, [{ delta: { role: 'assistant', content: 'half ' } }]))
    try {
      const messages = [userPrompt('do it')]
      let last: StreamChunk | undefined
      for (let i = 0; i < 3; i++) last = (await host.run({ messages })).at(-1)
      expect(last).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED' } } })
      expect(JSON.stringify(last)).toMatch(/自动重来 2 次还是断开/)
    } finally {
      await host.close()
    }
  })

  it('P6 the redo after the official line broke: no subscription free, it ends at once with 「继续生成」 and never waits for quota', async () => {
    const router = new FakeRouter((call, i) => i === 0
      ? { route: OFFICIAL_BALANCE_ROUTE, billing: 'payg', paidApproved: true }
      : Error(call.options?.subscriptionOnly === true ? '订阅线路都接不了' : 'paid again'))
    const host = await adapterHost(c => brokenReply(c.body.model, [{ delta: { role: 'assistant', content: 'paid half ' } }]), router)
    try {
      const messages = [userPrompt('official answer')]
      await host.run({ messages })
      const took = stopwatch()
      const end = (await host.run({ messages })).at(-1)
      expect(took()).toBeLessThan(1_000)
      expect(end).toMatchObject({ type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED' } } })
      expect(JSON.stringify(end)).toMatch(/继续生成/)
      expect(router.calls[1]?.options).toMatchObject({ subscriptionOnly: true, noQuotaWait: true })
    } finally {
      await host.close()
    }
  })

  it('matrix26 an exception with nothing of a line about it ends the step: it does not walk every line (a status still hands over)', async () => {
    const THROWS = 'm26-throws'
    const router = new FakeRouter(() => ({ route: 'go', provider: THROWS, model: GO.model, baseURL: GO.baseURL }))
    const host = await adapterHost(() => { throw new Error('unused') }, router)
    try {
      class Throwing extends LlmAdapter {
        override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
          return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text'], context: { contextWindow: 200_000 } })
        }
        override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
          host.ctx.waterfall(null as never, 'llm-pi-ai/request-headers' as never, {
            provider: options.provider, model: options.model, baseURL: GO.baseURL, sessionId: options.sessionId,
          }, new Headers(), () => new Headers())
          await sleep(5)
          throw new Error('FIXTURE_UPSTREAM_FAIL')
        }
      }
      host.ctx.llm.registerAdapter([THROWS], new Throwing())
      const chunks = await host.run({ messages: [userPrompt('fail')], signal: AbortSignal.timeout(800) })
      expect(router.calls.length).toBe(1)
      expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    } finally {
      await host.close()
    }
    const r2 = new FakeRouter()
    const handed = await adapterHost((c, i) => i === 0 ? wireStatus(503) : text(c.body.model, 'second line'), r2)
    try {
      await handed.run({ messages: [userPrompt('503 then fine')] })
      expect(r2.calls.length).toBe(2)
    } finally {
      await handed.close()
    }
  })

  it('P7 a line not set up in DSH says where to add it, and never 「尚未读取」 (nothing to read)', () => {
    const view = { endpointPlan: { revision: 0, groups: [], endpoints: [] }, endpoints: [], meters: {}, receipts: [], routeStatus: { go: { kind: 'unset' } } } as never
    const issue = routeIssue('go', diagnoseRouteMeter(view, 'go'), false, true, undefined, view)
    const said = issue!.summary + (issue!.next ?? '')
    expect(said).not.toMatch(/尚未读取/)
    expect(said).toMatch(/设置 → 模型/)
  })

  it('ux26 「平时怎么分」 says the official balance stands behind the subscriptions without naming DeepSeek 官方余额', () => {
    const view = {
      endpointPlan: { revision: 0, groups: [], endpoints: [] }, endpoints: [], meters: {}, receipts: [],
      channels: [{ id: 'go', billing: 'subscription', enabled: true }, { id: OFFICIAL_BALANCE_ROUTE, billing: 'payg', enabled: true }],
      accounts: [{ route: 'go', group: 'go-main', label: 'Go' }, { route: 'ollama', group: 'ollama-main', label: 'Ollama' }],
      sharePolicy: { mode: 'balance', weights: {}, order: [], counts: {} },
    }
    const html = renderToStaticMarkup(createElement(SharePolicySection, { view: served(view as never), busy: false }))
    expect(html).toMatch(/官方余额排在订阅后面，不参与这里的分法。/)
    expect(html).not.toMatch(/DeepSeek 官方余额/)
  })
})

describe('r2 plugin · P4 slow is not offline, P5 the 401 words, share-official s2 T3 sending overflow', () => {
  const FAKE_CLOCK = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] as ('setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'Date' | 'performance')[] }
  const runTurn = async <T>(work: Promise<T>, maxMs = 40_000): Promise<T> => {
    let done = false
    const p = work.finally(() => { done = true })
    await clockUntil(() => done, maxMs)
    return await p
  }
  it('P4 a silent line whose own service answers is slow: it gets the first-token time (past 12 s), then another line', async () => {
    vi.useFakeTimers(FAKE_CLOCK)
    WAIT.attendedMs = 120_000
    const r = await rig((call, i) => i === 0 ? deaf(call.model) : text(call.model, 'second line'), { sf: { firstTokenTimeoutMs: 14_000 } })
    try {
      const a = await r.create('owner-main')
      const t0 = performance.now()
      await runTurn(r.turn(a, 'hello'))
      const ms = performance.now() - t0
      expect(r.calls.length, 'handed over, not reported offline after 12 s').toBe(2)
      expect(ms).toBeGreaterThan(13_000)
      expect(ms).toBeLessThan(25_000)
    } finally {
      vi.useRealTimers()
      await r.close()
    }
  }, 30_000)

  it('P5 a bad key on the only line ends with the router\'s code, so DSH shows our 「设置 → 模型」 words, not its own', async () => {
    vi.useFakeTimers(FAKE_CLOCK)
    const r = await rig(call => call.line === 'go' ? status(401, 'invalid api key') : text(call.model), { drop: ['ollama-cloud'] })
    try {
      const a = await r.create('owner-main')
      const { end } = await runTurn(r.turn(a, 'hello'))
      const failure = JSON.stringify(end)
      expect(failure).toMatch(/设置 → 模型/)
      expect(failure).not.toMatch(/"code":"AUTH"/)
    } finally {
      vi.useRealTimers()
      await r.close()
    }
  }, 30_000)

  it('share-official s2 (0.5.0 INV-04.3): observeWait never bypasses subscriptionOnly on T3 sessions — 0 official charges', async () => {
    vi.useFakeTimers(FAKE_CLOCK)
    const r = await rig(call => call.line === 'deepseek' ? text(call.model, 'paid') : status(429, 'Too many concurrent requests'))
    try {
      await r.create('owner-main')
      await r.setOfficial('owner-main', true)
      const w = await r.create('t3-work-send')
      const stopMark = r.service().observeDispatch('t3-work-send', () => {}, { subscriptionOnly: true })
      const stopWait = r.service().observeWait('t3-work-send', () => {})
      await runTurn(r.turn(w, 'T3 job step'))
      stopWait()
      stopMark()
      expect(byLine(r.calls, 'deepseek'), 'INV-04.3: observeWait must never bypass subscriptionOnly').toBe(0)
      await runTurn(r.turn(w, 'T3 after the Bridge let go'))
      expect(byLine(r.calls, 'deepseek'), 'the mark gone: an orphan t3- session never pays').toBe(0)
      const child = await r.create('t3-child', { origin: 'subagent', parentSession: 't3-work-send' })
      const stopChild = r.service().observeDispatch('t3-child', () => {}, { subscriptionOnly: true })
      await runTurn(r.turn(child, 'SUB: child'))
      stopChild()
      expect(byLine(r.calls, 'deepseek'), 'a watch-only mark (a T3 subagent) never pays').toBe(0)
    } finally {
      vi.useRealTimers()
      await r.close()
    }
  }, 60_000)

  it('share-official s2 (lines, INV-04.2a): leaves the owner\'s last seat and waits without leaking to paid; all subs full allows sending; off never pays', async () => {
    const send = { background: true, sending: true }
    const two = make(plan({ go: 2, ollama: 0, official: true }))
    const stop0 = two.requireSubscription('t3-w')
    const sub = await two.acquire('t3-w', sig(), undefined, undefined, send)
    expect(sub.route, 'two Go seats open: a subscription').toBe('go')
    sub.finish(okState)
    stop0()
    two.dispose()
    const on = make(plan({ go: 2, ollama: 0, official: true }))
    const stop = on.requireSubscription('t3-w')
    const owner = await on.acquire('owner', sig())
    expect(await race(on.acquire('t3-w', sig(), undefined, undefined, send), 60), 'INV-04.2a: healthy subscription seat kept for owner must not leak to paid')
      .toBe('pending')
    expect(await race(on.acquire('t3-watch-only', sig(), undefined, undefined, { background: true }), 60), 'no token: it waits')
      .toBe('pending')
    on.dispose()
    const full = make(plan({ go: 1, ollama: 0, official: true }))
    const stop2 = full.requireSubscription('t3-w')
    const h = await full.acquire('owner', sig())
    expect(await race(full.acquire('t3-w', sig(), undefined, undefined, send), 60), 'INV-04.3: T3 never pays').toBe('pending')
    expect(await race(full.acquire('t3-watch-only', sig(), undefined, undefined, { background: true }), 60)).toBe('pending')
    h.finish(okState)
    stop()
    stop2()
    full.dispose()
    owner.finish(okState)
    const off = make(plan({ go: 1, ollama: 0, official: false }))
    const stop3 = off.requireSubscription('t3-w')
    const h3 = await off.acquire('owner', sig())
    expect(await race(off.acquire('t3-w', sig(), undefined, undefined, send), 60)).toBe('pending')
    h3.finish(okState)
    stop3()
    off.dispose()
  })
})
