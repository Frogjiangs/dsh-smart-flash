/** 0.3.0 R2 · the two-family red team on a-v30 as standing assertions, red on the tree they read (lines.ts 5a79c9e0ead5df9c,
 * manifest 4b21e40124a5be4b), green once fixed:
 *   internal-test-fixture   BLK-1 BLK-2 EDGE1 EDGE2
 *   internal-test-fixture   A1-01…A1-06 A1-09…A1-11 A3-03 (blockers), A3-04 A4-02 (carried along)
 *   internal-test-fixture  RV-1 (the cap's last seat to the official balance), RV-2 (return() after the finish)
 *   (red on R3, manifest 71577916a364c653)
 * Spend: the official balance's off and consent (lines.ts), T3 and orphan isolation (lines.ts, index.ts, step.ts).
 * Keys: one shape list for errors, meters, differences.json and the panel (secret-shape.ts). Stop: a stream that hangs and
 * ignores its abort (step.ts), the queue's timer (lines.ts). Compat: the panel keeps monthlyResetDay (plan-change.ts).
 * Offline: temp dirs, in-memory stores and fetch (rig.ts), no network, no real DSH. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stopwatch, until as clockUntil } from '../clock.ts'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { runAccountCommand } from '../../../subscription/accounts.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { changePlan } from '../../../subscription/plan-change.ts'
import { safeText } from '../../../subscription/client-live.tsx'
import { LIVE_MODEL, LIVE_PROVIDER } from '../../../subscription/contracts.ts'
import { createDifferences, describeShape } from '../../../subscription/differences.ts'
import { redactSecrets, safeFailure } from '../../../subscription/failures.ts'
import { Lines, WAIT } from '../../../subscription/lines.ts'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { byLine, deaf, rig, status, text } from './final/rig.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const SAVED = { ...WAIT }
const cleanups: Array<() => unknown> = []
beforeEach(() => { WAIT.restMs = 20; WAIT.restMaxMs = 200; WAIT.attendedMs = 4_000; WAIT.unattendedMs = 4_000 })
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) { try { await fn() } catch { /* every cleanup runs */ } }
  vi.useRealTimers()
  Object.assign(WAIT, SAVED)
})
const sig = (): AbortSignal => new AbortController().signal
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'atk30-'))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

// ── harness (the shapes of tests/r6/v30/atk27-v30.spec.ts) ─────────────────────────────────────────
const OFF = 'deepseek-api'
function plan(official: boolean | 'unset', goLimit = 1): Any {
  const ds: Any = { id: 'ds-1', label: '官方', route: OFF, group: 'ds-main', limit: 4, enabled: official !== false, providerRef: 'deepseek' }
  if (official !== 'unset') ds.paidApproved = official
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: goLimit },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      { id: 'ds-main', route: OFF, label: '官方', limit: 4 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: goLimit, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: false, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      ds,
    ],
  }
}
const TARGETS: Record<string, Any> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFF]: { route: OFF, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: Any): Any => {
  const t = TARGETS[ep.route]
  if (!t) throw Error('NOT_CONFIGURED')
  return t
}
/** In-memory store: `locked` refuses save() like SQLITE_BUSY; `readBusy` reads like LocalEndpointStore on a SELECT-level
 * busy (every endpoint off, unreadable). */
class FlakyStore {
  locked = false
  readBusy = false
  unreadable = false
  #plan: Any
  constructor(initial: Any) { this.#plan = structuredClone(initial) }
  read(): Any {
    this.unreadable = this.readBusy
    if (!this.readBusy) return structuredClone(this.#plan)
    const p = plan(false)
    return { ...p, revision: 0, endpoints: p.endpoints.map(({ paidApproved: _p, ...e }: Any) => ({ ...e, enabled: false })) }
  }
  save(next: Any): Any {
    this.read()
    if (this.locked || this.unreadable) throw Object.assign(new Error('database is locked'), { errcode: 5 })
    if (next.revision !== this.#plan.revision) throw new Error('设置没存上：别处刚改过设置。请再试一次。')
    this.#plan = structuredClone({ ...next, revision: this.#plan.revision + 1 })
    return structuredClone(this.#plan)
  }
  disk(): Any { return structuredClone(this.#plan) }
}
function lines(store: Any, file?: string, extra: Any = {}): Any {
  const l = new Lines({ store, registry: DEFAULT_REGISTRY, target, ...file ? { file } : {}, ...extra })
  cleanups.push(() => l.dispose())
  return l
}
function sqlite(initial: Any): { db: string; store: Any } {
  const db = join(tempDir(), 'endpoints.sqlite')
  const store = new LocalEndpointStore(db, initial)
  cleanups.push(() => store.close())
  return { db, store }
}
/** Another program holding the write lock on endpoints.sqlite. */
function lockDb(db: string, mode = 'IMMEDIATE'): () => void {
  const locker = new DatabaseSync(db)
  locker.exec(`PRAGMA busy_timeout=0; BEGIN ${mode}`)
  let open = true
  const release = () => {
    if (!open) return
    open = false
    try { locker.exec('ROLLBACK') } catch { /* already rolled back */ }
    locker.close()
  }
  cleanups.push(release)
  return release
}
const withOfficial = (p: Any, on: boolean): Any => {
  const next = structuredClone(p)
  for (const e of next.endpoints) if (e.route === OFF) { e.enabled = on; e.paidApproved = on }
  return next
}
const officialOn = (p: Any): boolean => p.endpoints.some((e: Any) => e.route === OFF && e.enabled)
/** Go (one lane) held by T3's work, so the owner's next request is offered the official balance if it is on. */
async function holdGo(l: Any): Promise<void> {
  const hold = await l.acquire('t3-hold', sig(), undefined, undefined, { background: true, subscriptionOnly: true })
  cleanups.push(() => hold.finish({ state: 'cancelled' }))
}
/** Where a request goes within `ms`, or 'waiting'. */
async function nextRoute(l: Any, sid: string, options?: Any, ms = 60): Promise<string> {
  const ac = new AbortController()
  let route = 'waiting'
  void l.acquire(sid, ac.signal, undefined, undefined, options).then((s: Any) => {
    route = s.route
    s.finish({ state: 'cancelled' })
  }, () => {})
  await sleep(ms)
  ac.abort()
  return route
}

// ── Spend · the official balance's off and consent ───────────────────────────────────────────────
describe('Spend · the off stands until the owner turns it on, and only consent turns it on (lines.ts)', () => {
  it('A1-04 / BLK-2 an official row ON but never consented (paidApproved unset, real SQLite) is off, shown off, never paid', async () => {
    const seed = sqlite(plan('unset'))
    expect(seed.store.read().endpoints.find((e: Any) => e.route === OFF)).toMatchObject({ enabled: true })
    const l = lines(seed.store)
    expect(l.isOfficialEnabled(), '0.2.25–0.2.27: usable only with paidApproved === true').toBe(false)
    await holdGo(l)
    expect(await nextRoute(l, 'owner-1')).not.toBe(OFF)
    expect(l.view('owner-1').channels.find((c: Any) => c.id === OFF)?.paidApproved).not.toBe(true)
    expect(officialOn(l.endpointPlan()), 'the panel shows it off').toBe(false)
    const edit = l.endpointPlan()
    edit.endpoints.find((e: Any) => e.id === 'go-1').label = 'Go 主号'
    l.save(edit)
    expect(officialOn(seed.store.read()), 'an unrelated save is no consent').toBe(false)
  })

  it('A1-03 / BLK-1 a plan read before the off cannot turn it on again while the off waits for the disk (real SQLite)', async () => {
    const { db, store } = sqlite(plan(true))
    const l = lines(store, join(tempDir(), 'lines.json'))
    await holdGo(l)
    const stale = l.endpointPlan()
    const release = lockDb(db)
    l.save(withOfficial(l.endpointPlan(), false), true)
    release()
    expect(l.officialOffUnsaved(), 'precondition: the off waits for the disk').toBe(true)
    stale.endpoints.find((e: Any) => e.id === 'go-1').label = 'Go 主号'
    try { l.save(stale) } catch { /* a refusal is also safe */ }
    expect(officialOn(store.read()), 'endpoints.sqlite').toBe(false)
    expect(l.isOfficialEnabled()).toBe(false)
    expect(await nextRoute(l, 'owner-1')).not.toBe(OFF)
  }, 30_000)

  it('BLK-1 (402) an old draft saved after a 402 the disk refused keeps the official balance off', async () => {
    const store = new FlakyStore(plan(true))
    const l = lines(store)
    await holdGo(l)
    const draft = l.endpointPlan()
    const paid = await l.acquire('owner-1', sig())
    expect(paid.route).toBe(OFF)
    store.locked = true
    paid.admit()
    paid.finish({ state: 'refused', reason: 'billing' })
    store.locked = false
    draft.endpoints.find((e: Any) => e.id === 'go-1').label = 'Go 主号'
    try { l.save(draft) } catch { /* a refusal is also safe */ }
    expect(l.isOfficialEnabled()).toBe(false)
    expect(officialOn(store.disk())).toBe(false)
  })

  it('control: the owner flipping only the switch on a plan read after the off turns it on at once', () => {
    const store = new FlakyStore(plan(true))
    const l = lines(store)
    store.locked = true
    l.save(withOfficial(l.endpointPlan(), false), true)
    store.locked = false
    l.save(withOfficial(l.endpointPlan(), true), true)
    expect(l.isOfficialEnabled()).toBe(true)
    expect(officialOn(store.disk())).toBe(true)
    l.save(withOfficial(l.endpointPlan(), false))
    expect(l.isOfficialEnabled(), '普通保存（saveEndpoints）不动官方开关').toBe(true)
  })

  it('A1-01 / EDGE1 a busy read at the retry is no proof the off is on disk: the off stays, reload() does not revive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const store = new FlakyStore(plan(true))
    const l = lines(store)
    store.locked = true
    l.save(withOfficial(l.endpointPlan(), false), true)
    store.locked = false
    store.readBusy = true
    await vi.advanceTimersByTimeAsync(1_500)
    expect(l.officialOffUnsaved(), 'still waiting for the disk').toBe(true)
    store.readBusy = false
    l.reload()
    expect(officialOn(store.disk()) || l.isOfficialEnabled()).toBe(false)
  })

  it('A1-01 a 402 while the stored row cannot be read: lines.json keeps the off, a restart stays off', async () => {
    const dir = tempDir()
    const db = join(dir, 'endpoints.sqlite'), file = join(dir, 'lines.json')
    const store = new LocalEndpointStore(db, plan(false))
    store.save({ ...plan(true), revision: store.read().revision })
    const l = new Lines({ store, registry: DEFAULT_REGISTRY, target, file })
    await holdGo(l)
    const raw = new DatabaseSync(db)
    const row = raw.prepare('SELECT rev, body FROM endpoint_config WHERE singleton=1').get() as Any
    raw.prepare('UPDATE endpoint_config SET body=? WHERE singleton=1').run('{"futureSchema":99}')
    const paid = await l.acquire('owner-1', sig())
    expect(paid.route).toBe(OFF)
    paid.admit()
    paid.finish({ state: 'refused', reason: 'billing' })
    expect(JSON.parse(readFileSync(file, 'utf8')).officialOff, 'the mark is kept').toBe(true)
    raw.prepare('UPDATE endpoint_config SET body=? WHERE singleton=1').run(row.body)
    raw.close()
    l.dispose()
    store.close()
    const again = new LocalEndpointStore(db, plan(false))
    cleanups.push(() => again.close())
    expect(lines(again, file).isOfficialEnabled(), 'after a restart').toBe(false)
  }, 30_000)

  it('A1-02 endpoints.sqlite locked at start (lines.json holds the off): the off reaches the disk once the lock goes', async () => {
    WAIT.diskRetryMs = 25
    const dir = tempDir()
    const db = join(dir, 'endpoints.sqlite'), file = join(dir, 'lines.json')
    const seed = new LocalEndpointStore(db, plan(false))
    seed.save({ ...plan(true), revision: seed.read().revision })
    seed.close()
    const sw = new DatabaseSync(db)
    sw.exec('PRAGMA journal_mode=DELETE;')
    sw.close()
    writeFileSync(file, JSON.stringify({ version: 1, lines: {}, officialOff: true, offBy: 'user' }))
    const release = lockDb(db, 'EXCLUSIVE')
    const { store } = { store: new LocalEndpointStore(db, plan(false)) }
    cleanups.push(() => store.close())
    expect(store.unreadable, 'precondition: locked at start').toBe(true)
    const l = lines(store, file)
    release()
    await sleep(400)
    expect(l.officialOffUnsaved()).toBe(false)
    expect(officialOn(store.read()), 'written once the lock went').toBe(false)
  }, 30_000)

  it('EDGE2 the off holds in memory; it is said to survive a restart only when lines.json took the mark', () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'not-a-dir'), 'x')
    const full = new FlakyStore(plan(true))
    const l = lines(full, join(dir, 'not-a-dir', 'lines.json'))
    full.locked = true
    l.save(withOfficial(l.endpointPlan(), false), true)
    expect(l.isOfficialEnabled()).toBe(false)
    expect(l.officialOffUnsaved()).toBe(true)
    expect(l.officialOffKept(), 'lines.json refused the mark too').toBe(false)
    const ok = new FlakyStore(plan(true))
    const k = lines(ok, join(dir, 'lines.json'))
    ok.locked = true
    k.save(withOfficial(k.endpointPlan(), false), true)
    expect(k.officialOffKept()).toBe(true)
  })
})

// ── Spend · T3, orphans and the session table ────────────────────────────────────────────────────
describe('Spend · T3 work, orphans and a full session table never reach the official balance', () => {
  it('A1-05 a Bridge mark and the owner\'s own pick survive a flood of T3 sessions; the table stays bounded', async () => {
    const l = lines(new FlakyStore(plan(true)))
    const stop = l.requireSubscription('bridge-observed-root')
    cleanups.push(stop)
    l.pick('owner-pinned-go', 'go', 'user')
    for (let i = 0; i < 515; i++) l.pick(`t3-hist-${i}`, 'go', 't3')
    expect(l.isSubscriptionOnly('bridge-observed-root')).toBe(true)
    expect(l.view('owner-pinned-go').pick).toBe('go')
    await holdGo(l)
    expect(await nextRoute(l, 'bridge-observed-root')).not.toBe(OFF)
    expect(await nextRoute(l, 'owner-pinned-go')).not.toBe(OFF)
    for (let i = 515; i < 2_600; i++) l.pick(`t3-hist-${i}`, 'go', 't3')
    expect(l.view('t3-hist-0').pick, 'past the hard cap T3\'s oldest picks go').toBe('auto')
    expect(l.isSubscriptionOnly('bridge-observed-root')).toBe(true)
    expect(l.view('owner-pinned-go').pick).toBe('go')
  }, 30_000)

  it('A1-06 lines.acquire: T3 by its t3- id, and a request naming no session, stay on subscriptions', async () => {
    const l = lines(new FlakyStore(plan(true)))
    await holdGo(l)
    expect(await nextRoute(l, 'owner-1'), 'control: the owner overflows to the official balance').toBe(OFF)
    expect(await nextRoute(l, 't3-no-options')).not.toBe(OFF)
    expect(await nextRoute(l, '')).not.toBe(OFF)
    expect(await nextRoute(l, '   ')).not.toBe(OFF)
  })

  it('A1-06 the plugin: an unknown session, a subagent whose parent is gone and a blank session id never pay', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    const r = await rig(call => call.line === 'deepseek' ? text(call.model, 'paid') : status(429, 'Too many concurrent requests'))
    cleanups.push(() => { vi.useRealTimers(); return r.close() })
    const owner = await r.create('owner-main')
    await r.setOfficial('owner-main', true)
    const drive = async <T>(work: Promise<T>, maxMs = 15_000): Promise<T> => {
      let done = false
      const p = work.finally(() => { done = true })
      await clockUntil(() => done, maxMs)
      return await p
    }
    const ask = async (sid: string): Promise<void> => {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), 1_500)
      try {
        await drive((async () => {
          const req = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(sid), signal: ac.signal,
            messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'ping' }] })] }
          for await (const _ of r.ctx.llm.stream(req as never)) { /* drain */ }
        })())
      } catch { /* refused or cut off: what counts is where it went */ } finally { clearTimeout(timer) }
    }
    await ask('unknown-session-999')
    await ask('')
    const orphan = await r.create('orphan-child', { origin: 'subagent', parentSession: 'ghost-parent-disposed' })
    await drive(r.turn(orphan, 'SUB: wake up'))
    expect(byLine(r.calls, 'deepseek'), 'none of them paid').toBe(0)
    await drive(r.turn(owner, 'my own question'))
    expect(byLine(r.calls, 'deepseek'), 'control: the owner\'s own conversation still overflows').toBe(1)
  }, 60_000)
})

describe('Spend · under the user\'s cap on all lines the official balance never takes the owner\'s seat', () => {
  it('RV-1 cap 2, official on, the owner on one seat: a subagent waits, never pays (lines, plugin); the owner\'s own next step takes that seat on a subscription', async () => {
    for (const options of [{ background: true }]) {
      const l = lines(new FlakyStore(plan(true, 4)))
      l.setTotalLimit(2)
      const owner = await l.acquire('owner-main', sig())
      expect(owner.route).toBe('go')
      let got = 'waiting'
      const waiting = l.acquire('owner-sub', sig(), undefined, undefined, options).then((s: Any) => { got = s.route; return s })
      await sleep(60)
      expect(got, `${JSON.stringify(options)}: Go has 3 seats free, the cap leaves the last one to the owner`).toBe('waiting')
      const next = await l.acquire('owner-other', sig())
      expect(next.route, 'the owner\'s next fresh message takes the seat left').toBe('go')
      owner.finish({ state: 'ok' })
      next.finish({ state: 'ok' })
      const seat = await waiting
      expect(seat.route, 'with the owner done the work goes on a subscription').toBe('go')
      seat.finish({ state: 'ok' })
    }
    // The cap's last seat is the owner's: a next step in another of the owner's conversations uses it, on Go.
    const own = lines(new FlakyStore(plan(true, 4)))
    own.setTotalLimit(2)
    const first = await own.acquire('owner-main', sig())
    expect(await nextRoute(own, 'owner-other', { unattended: true })).toBe('go')
    first.finish({ state: 'ok' })
    // 0.5.0 INV-04.2a: while Go still has its last healthy free seat, background work waits rather than overflowing to paid;
    // only once Go is truly full (0 healthy free subscription seats) and the cap still has room does it overflow to official.
    const roomy = lines(new FlakyStore(plan(true, 2)))
    roomy.setTotalLimit(6)
    const owner = await roomy.acquire('owner-main', sig())
    expect(await nextRoute(roomy, 'owner-sub', { background: true }), 'INV-04.2a: healthy subscription has 1 seat free -> never pushed to paid').toBe('waiting')
    const owner2 = await roomy.acquire('owner-2', sig())
    expect(owner2.route).toBe('go')
    expect(await nextRoute(roomy, 'owner-sub', { background: true }), 'control: subscriptions truly full & cap has room -> overflows to official').toBe(OFF)
    owner.finish({ state: 'ok' })
    owner2.finish({ state: 'ok' })
    // The plugin: the owner's subagent (index.ts gives it no subscription-only mark) under cap 2, with Go free.
    const r = await rig(call => call.line === 'deepseek' ? text(call.model, 'paid') : deaf(call.model))
    cleanups.push(() => r.close())
    await r.create('owner-main')
    await r.create('sub-1', { origin: 'subagent', parentSession: 'owner-main' })
    await r.setOfficial('owner-main', true)
    await r.rpc('owner-main', { kind: 'setTotalLimit', limit: 2 })
    const start = (sid: string): void => {
      const ac = new AbortController()
      cleanups.push(() => ac.abort(new Error('test over')))
      const req = { provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(sid), signal: ac.signal,
        messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })] }
      void (async () => { try { for await (const _ of r.ctx.llm.stream(req as never)) { /* drain */ } } catch { /* cut */ } })()
    }
    start('owner-main')
    for (let i = 0; i < 100 && r.calls.length === 0; i++) await sleep(20)
    expect(byLine(r.calls, 'go'), 'precondition: the owner is on Go').toBe(1)
    start('sub-1')
    await sleep(800)
    expect(byLine(r.calls, 'deepseek'), 'the subagent waits under the cap').toBe(0)
    expect(r.calls.length, 'and takes no second seat').toBe(1)
  }, 30_000)
})

// ── Keys ─────────────────────────────────────────────────────────────────────────────────────────
describe('Keys · one shape list for errors, meters, differences.json and the panel', () => {
  const vendor = {
    'Google AIza': 'AIza' + 'SyD1234567890abcdef1234567890abcdef',
    'Groq gsk_': 'gsk_' + 'AbCdEf1234567890GhIjKlMnOpQrStUvWxYz123456789012',
    'HuggingFace hf_': 'hf_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz12345678',
    'xAI xai-': 'xai-AbCdEf1234567890GhIjKlMnOpQrStUvWxYz123456789012',
    'AWS STS ASIA': 'ASIAIOSFODNN7EXAMPLE',
    'Stripe whsec_': 'whsec_AbCdEf1234567890GhIjKlMnOpQrStUv',
    'npm npm_': 'npm_' + 'AbCdEf1234567890GhIjKlMnOpQrStUvWxYz',
    'dotted sk-': 'sk-v1.0123456789abcdef0123456789abcdef',
  }
  it('A1-09 errors: the eight vendor shapes are redacted; İ, failure.code, KEY_sk- and lower-case bearer still hold', () => {
    for (const [name, tok] of Object.entries(vendor)) {
      const out = redactSecrets(`upstream rejected token ${tok}`, [])
      expect(out.includes(tok) || out.includes(tok.slice(-12)), name).toBe(false)
    }
    const known = 'sk-' + 'knownSecretValue999999'
    expect(redactSecrets('İİİ key=' + known.toUpperCase(), [known])).not.toContain('KNOWNSECRET')
    const code = safeFailure({ code: 'ERR_' + known.slice(0, 14), message: 'echo ' + known.slice(0, 14) } as never, [known])
    expect(code.code + code.message).not.toContain('knownSecret')
    expect(redactSecrets('KEY_sk-1234567890abcdef', [])).not.toContain('1234567890')
    expect(redactSecrets('auth: bearer abcdef1234567890', [])).not.toContain('abcdef1234567890')
    expect(redactSecrets('rate_limit_exceeded on opencode-go, retry in 20s', []), 'plain words pass').toBe('rate_limit_exceeded on opencode-go, retry in 20s')
  })

  it('A1-10 a quota read failing with a key in its message: the meter, the panel line and an account check show no key', async () => {
    const store = new FlakyStore(plan(false))
    for (const secret of ['SK_LIVE_9F8E7D6C5B4A3210', 'KEY_sk-1234567890abcdef', 'AKIA' + 'IOSFODNN7EXAMPLE', vendor['Groq gsk_']]) {
      const fail = async () => { throw new Error(`quota read failed: ${secret}`) }
      const l = lines(store, undefined, { check: fail })
      await l.refresh()
      const reason = String(l.view('s1').meters.go?.reason ?? '')
      expect(reason, secret).not.toContain(secret.slice(-10))
      expect(safeText(`quota read failed: ${secret}`, 120), `panel: ${secret}`).toBeUndefined()
      const host = { read: () => plan(false), check: () => {}, save: () => {}, verify: fail }
      const bound = await runAccountCommand({ kind: 'bindAccount', route: 'go', ref: 'opencode-go-2', label: 'Go 2', source: 'opencode-go', share: true },
        host as never) as { reason?: string }
      expect(String(bound.reason), `account: ${secret}`).not.toContain(secret.slice(-10))
    }
    expect(safeText('额度读不到', 120), 'plain text passes').toBe('额度读不到')
  })

  it('A1-11 differences.json keeps no nested, segmented or vendor key', () => {
    const file = join(tempDir(), 'differences.json')
    const diffs = createDifferences({ file, pluginVersion: '0.3.0', dshVersion: '0.3.0-rc.2' })
    const nested = ['hf_' + 'abcdef1234567890', 'gsk_' + 'abcdef123456789', 'xai-abcdef123456789', 'ASIA1234567890ABCD', 'k_9f8e_7d6c_5b4a_32',
      'hf_' + 'abcdefgh_ijklmnop_qrstuvwx', 'akia1234567890abcd']
    for (const k of nested) for (let i = 0; i < 3; i++) diffs.note('schema_changed', 'go', 'data.{id}', describeShape({ outer: { [k]: 'val' } }))
    const raw = readFileSync(file, 'utf8')
    for (const k of nested) expect(raw, k).not.toContain(k)
    expect(describeShape({ choices: [{ delta: { content: 'x' } }], usage: { prompt_tokens: 1 } }), 'plain keys stay').toContain('prompt_tokens')
  })
})

// ── Stop ─────────────────────────────────────────────────────────────────────────────────────────
describe('Stop · a stream that hangs and ignores its abort holds nothing', () => {
  /** The physical Go stream as a half-open socket: the request goes out (header gate passes), then next() and return()
   * never settle, whatever the abort says. */
  const hangGo = (r: Any): void => {
    r.ctx.on('llm/stream', (options: Any, next: () => AsyncIterable<StreamChunk>) => {
      if (options.provider !== 'opencode-go') return next()
      return {
        [Symbol.asyncIterator]() {
          const real = next()[Symbol.asyncIterator]()
          let sent = false
          return {
            next: () => {
              if (!sent) void real.next().catch(() => {})
              sent = true
              return new Promise<never>(() => {})
            },
            return: () => new Promise<never>(() => {}),
          }
        },
      }
    })
  }
  const request = (sid: string, signal?: AbortSignal) => ({ provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: SessionId(sid),
    ...signal ? { signal } : {}, messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] })] })

  it('A3-03 the owner stops: the stop returns at once and the seat comes back', async () => {
    const r = await rig(call => call.line === 'go' ? deaf(call.model) : text(call.model, 'other'), { drop: ['ollama-cloud'] })
    cleanups.push(() => r.close())
    hangGo(r)
    await r.create('owner-main')
    const ac = new AbortController()
    const it = (r.ctx.llm.stream(request('owner-main', ac.signal) as never) as AsyncIterable<StreamChunk>)[Symbol.asyncIterator]()
    const first = it.next()
    for (let i = 0; i < 100 && byLine(r.calls, 'go') === 0; i++) await sleep(20)
    expect(byLine(r.calls, 'go'), 'precondition: the request went out on Go').toBe(1)
    ac.abort(new Error('user stopped'))
    const settled = await Promise.race([first.then(() => true, () => true), sleep(1_000).then(() => false)])
    expect(settled, 'the stop does not wait for the hung stream').toBe(true)
    const done = await Promise.race([Promise.resolve(it.return?.()).then(() => true, () => true), sleep(1_000).then(() => false)])
    expect(done).toBe(true)
    await sleep(50)
    const view = await r.rpc('owner-main', { kind: 'read' })
    expect(view.capacity.totalInFlight, 'no seat left out').toBe(0)
  }, 30_000)

  it('A3-03 a first token that never comes and a return() that never settles do not hold the failover', async () => {
    const r = await rig(call => call.line === 'go' ? deaf(call.model) : text(call.model, 'from-ollama'), { sf: { firstTokenTimeoutMs: 300 } })
    cleanups.push(() => r.close())
    hangGo(r)
    await r.create('owner-main')
    const out: string[] = []
    const run = (async () => {
      for await (const c of r.ctx.llm.stream(request('owner-main') as never) as AsyncIterable<StreamChunk>) {
        if (c.type === 'text-delta') out.push(c.text)
      }
    })()
    const finished = await Promise.race([run.then(() => true, () => true), sleep(10_000).then(() => false)])
    expect(finished, 'the step moved on').toBe(true)
    expect(byLine(r.calls, 'ollama')).toBeGreaterThan(0)
    expect(out.join('')).toContain('from-ollama')
  }, 30_000)

  it('RV-2 a source that finishes, then hangs in return(): the step ends, a stop returns at once, the seat comes back', async () => {
    const r = await rig(call => text(call.model, 'answer'), { drop: ['ollama-cloud'] })
    cleanups.push(() => r.close())
    r.ctx.on('llm/stream', (options: Any, next: () => AsyncIterable<StreamChunk>) => {
      if (options.provider !== 'opencode-go') return next()
      return {
        [Symbol.asyncIterator]() {
          const real = next()[Symbol.asyncIterator]()
          return { next: () => real.next(), return: () => new Promise<never>(() => {}) }
        },
      }
    })
    await r.create('owner-main')
    const inFlight = async () => (await r.rpc('owner-main', { kind: 'read' })).capacity.totalInFlight
    // Nobody stops: the step still ends, with its finish.
    const seen: string[] = []
    const drain = (async () => {
      for await (const c of r.ctx.llm.stream(request('owner-main') as never) as AsyncIterable<StreamChunk>) seen.push(c.type)
    })()
    const ended = await Promise.race([drain.then(() => true, () => true), sleep(3_000).then(() => false)])
    expect(ended, 'the step ends though return() never settles').toBe(true)
    expect(seen).toContain('finish')
    expect(await inFlight(), 'no seat left out').toBe(0)
    // The owner stops while the source hangs in return(): the stop does not wait for it.
    const ac = new AbortController()
    const it = (r.ctx.llm.stream(request('owner-main', ac.signal) as never) as AsyncIterable<StreamChunk>)[Symbol.asyncIterator]()
    for (let n = await it.next(); !n.done && n.value.type !== 'block-end'; n = await it.next()) { /* up to the answer's end */ }
    const last = it.next()
    await sleep(200)
    const took = stopwatch()
    ac.abort(new Error('user stopped'))
    const stopped = await Promise.race([last.then(() => true, () => true), sleep(2_000).then(() => false)])
    expect(stopped, 'the stop returns').toBe(true)
    expect(took(), 'at once, not after the close wait').toBeLessThan(500)
    const done = await Promise.race([Promise.resolve(it.return?.()).then(() => true, () => true), sleep(2_000).then(() => false)])
    expect(done).toBe(true)
    await sleep(50)
    expect(await inFlight(), 'no seat left out').toBe(0)
    expect(byLine(r.calls, 'go')).toBe(2)
  }, 30_000)

  it('A3-04 the last queued request leaving takes the queue\'s timer with it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const l = lines(new FlakyStore(plan(false)))
    const hold = await l.acquire('owner-hold', sig())
    const base = vi.getTimerCount()
    const ac = new AbortController()
    const waiting = l.acquire('owner-2', ac.signal).catch(() => 'left')
    expect(l.queued()).toBe(1)
    expect(vi.getTimerCount(), 'a wake for the queue').toBeGreaterThan(base)
    ac.abort()
    expect(await waiting).toBe('left')
    expect(vi.getTimerCount(), 'no timer left for a queue that is empty').toBe(base)
    hold.finish({ state: 'ok' })
  })
})

// ── Compat ───────────────────────────────────────────────────────────────────────────────────────
describe('Compat · the panel sends back what it does not edit', () => {
  it('A4-02 monthlyResetDay stays when another cell is changed and saved, and endpoints.monthly-resets.json keeps it', () => {
    const p = plan(false)
    p.groups[0].monthlyResetDay = 15
    const rename = { group: 'go-main', set: { label: '改个名字' } }
    const sent = changePlan(p, rename)
    expect(sent.groups.find((g: Any) => g.id === 'go-main')?.monthlyResetDay).toBe(15)
    const dir = tempDir()
    const store = new LocalEndpointStore(join(dir, 'endpoints.sqlite'), plan(false))
    cleanups.push(() => store.close())
    store.save({ ...p, revision: store.read().revision })
    const days = () => JSON.parse(readFileSync(join(dir, 'endpoints.monthly-resets.json'), 'utf8')).groups
    expect(days(), 'precondition: an older version wrote the reset day').toEqual({ 'go-main': 15 })
    store.save(changePlan(store.read(), rename))
    expect(days(), 'a panel save keeps it').toEqual({ 'go-main': 15 })
    expect(store.read().groups.find((g: Any) => g.id === 'go-main')?.monthlyResetDay).toBe(15)
  })
})
