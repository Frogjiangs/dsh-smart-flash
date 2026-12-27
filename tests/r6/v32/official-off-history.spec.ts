/** 0.3.2 lock ① for the rewrite of 「官方开关关闭＋写盘失败」 (lines.ts): every time this block broke, as a black box, plus a
 * seeded random run of the invariants. Green on 0.3.0 (the tree it replaces) and on the rewrite:
 *   H1 0.2.25 P0 在途关官方死锁 (an off with sends in flight, a legacy row left on)   run.md:521
 *   H2 0.2.25 P0 402 吞 SQLite 锁错致重启重开                                    run.md:521
 *   H3 0.2.25 r3 BLK-1 锁库关官方先内存停＋后台补写 (real SQLite write lock)         run.md:529
 *   H4 0.2.26/0.2.27 BLK-1 r2: 添加账号 / 旧草稿 / 402 后加账号 / 旧 unreadable 标    internal-test-fixture 附录 A
 *   H5–H7 0.3.0 BLK-N1 N2 N3                                                    internal-test-fixture
 *   H8 0.3.0 R7 matrix26 D4 setLimitMode / setTotalLimit on a disk that refuses      internal-test-fixture §2
 *   R  seeded: lock / busy / free, owner off / on / mixed, stale drafts, 402, admits, reload, restart, settings, time
 * Run on another tree: H1_ROOT=<dsh-smart-flash dir> node node_modules/vitest/vitest.mjs run tests/r6/v32/official-off-history.spec.ts
 * Offline: temp dirs, in-memory stores, a local SQLite file; no network, no DSH. */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const ROOT = process.env.H1_ROOT ? resolve(process.env.H1_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
let L: Any, Store: Any, Ch: Any
beforeAll(async () => {
  const load = (rel: string) => import(/* @vite-ignore */ pathToFileURL(join(ROOT, rel)).href)
  ;[L, Store, Ch] = await Promise.all([load('subscription/lines.ts'), load('src/endpoint-store.ts'), load('subscription/channels.ts')])
})
const cleanups: Array<() => unknown> = []
let saved: Any
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) { try { await fn() } catch { /* every cleanup runs */ } }
  vi.useRealTimers()
  if (saved) Object.assign(L.WAIT, saved)
})
const shorten = (o: Record<string, number>) => { saved ??= { ...L.WAIT }; Object.assign(L.WAIT, o) }
const sig = () => new AbortController().signal
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'v32-off-'))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

const OFF = 'deepseek-api'
function plan(official: boolean, extra: { legacyOn?: boolean } = {}): Any {
  return {
    revision: 1,
    groups: [
      { id: 'go-main', route: 'go', label: 'Go', limit: 1 },
      { id: 'ollama-main', route: 'ollama', label: 'Ollama', limit: 1 },
      { id: 'official-main', route: 'official', label: 'legacy', limit: 1 },
      { id: 'ds-main', route: OFF, label: '官方', limit: 4 },
    ],
    endpoints: [
      { id: 'go-1', label: 'Go', route: 'go', group: 'go-main', limit: 1, enabled: true, providerRef: 'opencode-go' },
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: false, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: extra.legacyOn === true },
      { id: 'ds-1', label: '官方', route: OFF, group: 'ds-main', limit: 4, enabled: official, paidApproved: official, providerRef: 'deepseek' },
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
/** In-memory endpoints.sqlite as LocalEndpointStore behaves: `unreadable` is what the last read() found; a busy read
 * serves every line off; save() reads first, then refuses while locked or unreadable; a stale revision is refused. */
class Disk {
  mode: 'ok' | 'locked' | 'busy' = 'ok'
  unreadable = false
  saves = 0
  #plan: Any
  constructor(initial: Any) { this.#plan = structuredClone(initial) }
  read(): Any {
    this.unreadable = this.mode === 'busy'
    if (!this.unreadable) return structuredClone(this.#plan)
    const p = plan(false)
    return { ...p, revision: 0, endpoints: p.endpoints.map((e: Any) => ({ ...e, enabled: false })) }
  }
  save(next: Any): Any {
    this.read()
    if (this.mode !== 'ok') throw Object.assign(new Error('database is locked'), { errcode: 5 })
    if (next.revision !== this.#plan.revision) throw new Error('设置没存上：别处刚改过设置。请再试一次。')
    this.saves++
    this.#plan = structuredClone({ ...next, revision: this.#plan.revision + 1 })
    return structuredClone(this.#plan)
  }
  disk(): Any { return structuredClone(this.#plan) }
}
const make = (store: Any, file?: string, extra: Any = {}): Any => {
  const l = new L.Lines({ store, registry: Ch.DEFAULT_REGISTRY, target, ...file ? { file } : {}, ...extra })
  cleanups.push(() => l.dispose())
  return l
}
const withOfficial = (p: Any, on: boolean): Any => {
  const next = structuredClone(p)
  for (const e of next.endpoints) if (e.route === OFF) { e.enabled = on; e.paidApproved = on }
  return next
}
const relabel = (p: Any, label = 'Go 主号'): Any => {
  const next = structuredClone(p)
  next.endpoints.find((e: Any) => e.id === 'go-1').label = label
  return next
}
const officialOn = (p: Any): boolean => p.endpoints.some((e: Any) => e.route === OFF && (e.enabled || e.paidApproved === true))
const mark = (file: string): Any => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined } }
/** Go's one seat held by T3's work: the owner's next request is offered the official balance while it is on. */
async function holdGo(l: Any): Promise<Any> {
  const hold = await l.acquire('t3-hold', sig(), undefined, undefined, { background: true, subscriptionOnly: true })
  cleanups.push(() => hold.finish({ state: 'cancelled' }))
  return hold
}
/** Where the owner's next request goes right now, or 'waiting' (it is taken back at once). */
async function nextRoute(l: Any, sid = `owner-${Math.random()}`): Promise<string> {
  const ac = new AbortController()
  let route = 'waiting'
  const p = l.acquire(sid, ac.signal).then((s: Any) => { route = s.route; s.finish({ state: 'cancelled' }) }, () => {})
  for (let i = 0; i < 5; i++) await Promise.resolve()
  ac.abort()
  await p
  return route
}
function lockDb(db: string): () => void {
  const locker = new DatabaseSync(db)
  locker.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
  let open = true
  const release = () => {
    if (!open) return
    open = false
    try { locker.exec('ROLLBACK') } catch { /* already */ }
    locker.close()
  }
  cleanups.push(release)
  return release
}

describe('history · the official switch off and a disk that refuses', () => {
  it('H1 0.2.25 an off with one send in flight, one not yet sent and a legacy row left on: never refused, the one in flight ends, nothing new pays', async () => {
    const store = new Disk(plan(true, { legacyOn: true }))
    const l = make(store)
    await holdGo(l)
    const inFlight = await l.acquire('owner-a', sig())
    expect(inFlight.route).toBe(OFF)
    expect(inFlight.admit()).toBe(true)
    const notSent = await l.acquire('owner-b', sig())
    expect(notSent.route).toBe(OFF)
    expect(() => l.save(withOfficial(l.endpointPlan(), false), true)).not.toThrow()
    expect(l.isOfficialEnabled()).toBe(false)
    expect(notSent.admit(), 'a seat taken before the off is not sent after it').toBe(false)
    notSent.finish({ state: 'unsent' })
    expect(await nextRoute(l)).toBe('waiting')
    inFlight.finish({ state: 'ok' })
    expect(l.seatsOut(), 'only the T3 hold is out').toBe(1)
    expect(officialOn(store.disk())).toBe(false)
  })

  it('H2 0.2.25 a 402 while the store refuses: off at once, kept by lines.json across a restart (shown as 余额不足), on disk once the store frees', async () => {
    shorten({ diskRetryMs: 20 })
    const file = join(tempDir(), 'lines.json')
    const store = new Disk(plan(true))
    const l = make(store, file)
    await holdGo(l)
    const paid = await l.acquire('owner', sig())
    store.mode = 'locked'
    paid.admit()
    paid.finish({ state: 'refused', reason: 'billing' })
    expect(l.isOfficialEnabled()).toBe(false)
    expect(mark(file)).toMatchObject({ officialOff: true })
    expect(mark(file).offBy).toBeUndefined()
    l.dispose()
    const again = make(store, file)
    expect(again.isOfficialEnabled(), 'after a restart with the store still refusing').toBe(false)
    expect(again.view('owner').endpoints.find((e: Any) => e.route === OFF)?.reason ?? '').toMatch(/余额不足/)
    store.mode = 'ok'
    await sleep(150)
    expect(officialOn(store.disk())).toBe(false)
    expect(mark(file).officialOff).toBeUndefined()
  })

  it('H3 0.2.25 BLK-1 the owner\'s off under a real SQLite write lock: in force at once, no error, marked, on disk once the lock goes', async () => {
    shorten({ diskRetryMs: 30 })
    const dir = tempDir()
    const db = join(dir, 'endpoints.sqlite'), file = join(dir, 'lines.json')
    const store = new Store.LocalEndpointStore(db, plan(true))
    cleanups.push(() => store.close())
    const l = make(store, file)
    await holdGo(l)
    const release = lockDb(db)
    expect(() => l.save(withOfficial(l.endpointPlan(), false), true)).not.toThrow()
    expect(l.isOfficialEnabled()).toBe(false)
    expect(l.officialOffUnsaved()).toBe(true)
    expect(l.officialOffKept()).toBe(true)
    expect(mark(file)).toMatchObject({ officialOff: true, offBy: 'user' })
    expect(await nextRoute(l)).toBe('waiting')
    release()
    for (let i = 0; i < 40 && l.officialOffUnsaved(); i++) await sleep(50)
    expect(officialOn(store.read())).toBe(false)
    expect(l.officialOffUnsaved()).toBe(false)
    expect(mark(file).officialOff).toBeUndefined()
  }, 30_000)

  it('H4 0.2.27 BLK-1 r2 after an off the disk refused and the lock went: 添加账号, an old draft, a 402 then 添加账号 all keep it off', async () => {
    const addAccount = (p: Any): Any => {
      const next = structuredClone(p)
      next.groups.push({ id: 'go-b', route: 'go', label: 'Go 备用号', limit: 1 })
      next.endpoints.push({ id: 'go-b-1', label: 'Go 备用号', route: 'go', group: 'go-b', limit: 1, enabled: true, providerRef: 'opencode-go-2' })
      return next
    }
    // (a) 添加账号 reads the plan in force and saves it with one more account.
    const a = new Disk(plan(true))
    const la = make(a)
    a.mode = 'locked'
    la.save(withOfficial(la.endpointPlan(), false), true)
    a.mode = 'ok'
    la.save(addAccount(la.endpointPlan()))
    expect(officialOn(a.disk()) || la.isOfficialEnabled()).toBe(false)
    expect(a.disk().endpoints.some((e: Any) => e.id === 'go-b-1'), 'the account is added').toBe(true)
    // (b) a draft read before the off saves something else: its change is kept, the off too.
    const b = new Disk(plan(true))
    const lb = make(b)
    const old = lb.endpointPlan()
    b.mode = 'locked'
    lb.save(withOfficial(lb.endpointPlan(), false), true)
    b.mode = 'ok'
    try { lb.save(relabel(old)) } catch { /* a refusal is safe too */ }
    expect(officialOn(b.disk()) || lb.isOfficialEnabled()).toBe(false)
    // (c) a 402 the disk refused, then 添加账号 from a draft read before it.
    const c = new Disk(plan(true))
    const lc = make(c)
    await holdGo(lc)
    const draft = lc.endpointPlan()
    const paid = await lc.acquire('owner', sig())
    c.mode = 'locked'
    paid.admit()
    paid.finish({ state: 'refused', reason: 'billing' })
    c.mode = 'ok'
    try { lc.save(addAccount(draft)) } catch { /* a refusal is safe too */ }
    expect(officialOn(c.disk()) || lc.isOfficialEnabled()).toBe(false)
  })

  it('H4 0.2.27 BLK-1 r2 a stale unreadable flag: the retry and the end both read first, so the off lands once the lock goes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const d = new Disk(plan(true))
    const l = make(d)
    d.mode = 'busy'
    l.save(withOfficial(l.endpointPlan(), false), true)
    expect(d.unreadable).toBe(true)
    d.mode = 'ok' // the lock went; `unreadable` still says what the last read found
    await vi.advanceTimersByTimeAsync(1_500)
    expect(officialOn(d.disk()), 'the retry read first').toBe(false)
    const e = new Disk(plan(true))
    const k = make(e)
    e.mode = 'busy'
    k.save(withOfficial(k.endpointPlan(), false), true)
    e.mode = 'ok'
    k.dispose()
    expect(officialOn(e.disk()), 'dispose read first').toBe(false)
  })

  it('H5 0.3.0 BLK-N1 a busy read at the retry is no proof the off is on disk: it stays pending, and reload() does not revive', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const d = new Disk(plan(true))
    const l = make(d)
    d.mode = 'locked'
    l.save(withOfficial(l.endpointPlan(), false), true)
    d.mode = 'busy'
    await vi.advanceTimersByTimeAsync(1_500)
    expect(l.officialOffUnsaved()).toBe(true)
    d.mode = 'ok'
    l.reload()
    expect(officialOn(d.disk()) || l.isOfficialEnabled()).toBe(false)
  })

  it('H6 0.3.0 BLK-N2 endpoints.sqlite unreadable at start with the owner\'s off in lines.json: the off reaches it once readable', async () => {
    shorten({ diskRetryMs: 20 })
    const file = join(tempDir(), 'lines.json')
    writeFileSync(file, JSON.stringify({ version: 1, lines: {}, officialOff: true, offBy: 'user' }))
    const d = new Disk(plan(true))
    d.mode = 'busy'
    d.read()
    const l = make(d, file)
    expect(l.isOfficialEnabled()).toBe(false)
    d.mode = 'ok'
    for (let i = 0; i < 20 && l.officialOffUnsaved(); i++) await sleep(25)
    expect(l.officialOffUnsaved()).toBe(false)
    expect(officialOn(d.disk())).toBe(false)
  })

  it('H7 0.3.0 BLK-N3 real SQLite: a draft read before the off passes the revision check after the lock goes, and carries the off', async () => {
    const dir = tempDir()
    const db = join(dir, 'endpoints.sqlite')
    const store = new Store.LocalEndpointStore(db, plan(true))
    cleanups.push(() => store.close())
    const l = make(store, join(dir, 'lines.json'))
    await holdGo(l)
    const stale = l.endpointPlan()
    const release = lockDb(db)
    l.save(withOfficial(l.endpointPlan(), false), true)
    release()
    try { l.save(relabel(stale)) } catch { /* a refusal is safe too */ }
    expect(officialOn(store.read())).toBe(false)
    expect(l.isOfficialEnabled()).toBe(false)
    expect(await nextRoute(l)).toBe('waiting')
  }, 30_000)

  it('H8 0.3.0 R7 a newer limit-modes.json whose .v1.json the disk refuses: setLimitMode / setTotalLimit never throw, in force, no .tmp, written at the end', () => {
    const dir = tempDir()
    const modes = join(dir, 'limit-modes.json')
    const newer = JSON.stringify({ version: 2, future: 'keep', groups: {}, endpoints: {} })
    writeFileSync(modes, newer)
    mkdirSync(join(dir, 'limit-modes.v1.json'))
    const l = make(new Disk(plan(false)), join(dir, 'lines.json'))
    expect(() => l.setLimitMode('go-main', 'fixed', 1)).not.toThrow()
    expect(() => l.setTotalLimit(3)).not.toThrow()
    expect(l.totalLimit()).toBe(3)
    expect(l.view('p').endpoints.find((e: Any) => e.id === 'go-1')).toMatchObject({ limitMode: 'fixed', limit: 1 })
    rmSync(join(dir, 'limit-modes.v1.json'), { recursive: true })
    l.dispose()
    expect(JSON.parse(readFileSync(join(dir, 'limit-modes.v1.json'), 'utf8'))).toMatchObject({ groups: { 'go-main': 'fixed' }, totalLimit: 3 })
    expect(readFileSync(modes, 'utf8'), 'the newer version\'s file is never written').toBe(newer)
    expect(readdirSync(dir).filter(n => n.includes('.tmp'))).toEqual([])
  })
})

// ── R · seeded random run ────────────────────────────────────────────────────────────────────────
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}
const SEEDS = 40, STEPS = 70

describe(`R · the official off on a disk that comes and goes (${SEEDS} seeds × ${STEPS} steps)`, () => {
  it('holds: off is off at once and stays off (restarts included) until the owner\'s on reaches the disk; nothing pays after an off; settles to the disk', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = rng(seed)
      const file = join(tempDir(), 'lines.json')
      const d = new Disk(plan(true))
      let l = make(d, file)
      // Go's seat held by T3's work (none while an unreadable store shows every line off; taken again later).
      const tryHold = () => l.acquire('t3-hold', sig(), undefined, undefined, { background: true, subscriptionOnly: true }).catch(() => undefined)
      let hold: Any = await tryHold()
      /** The owner's word on the switch as the system must keep it: 'off' after any off or 402, 'on' only after an on the disk took. */
      let want: 'on' | 'off' = 'on'
      let inFlight: Any[] = [], notSent: Any[] = [], drafts: Any[] = []
      const log: string[] = []
      const check = (op: string) => {
        const where = `seed ${seed} after ${log.join(' ')} [${op}]`
        expect(!l.isOfficialEnabled() || want === 'on', `${where}: official on in memory after an off`).toBe(true)
        if (officialOn(d.disk()) && want === 'off') {
          expect(mark(file)?.officialOff, `${where}: the disk still says on, and lines.json does not keep the off`).toBe(true)
        }
      }
      for (let step = 0; step < STEPS; step++) {
        const x = r()
        let op: string
        if (x < 0.08) { op = 'lock'; d.mode = 'locked' }
        else if (x < 0.14) { op = 'busy'; d.mode = 'busy' }
        else if (x < 0.26) { op = 'free'; d.mode = 'ok' }
        else if (x < 0.34) {
          op = 'off'
          const wasOn = l.isOfficialEnabled()
          let err: unknown
          try { l.save(withOfficial(l.endpointPlan(), false), true) } catch (e) { err = e }
          if (wasOn) expect(err, `seed ${seed}: the owner's off was refused`).toBeUndefined()
          // Refused only while it showed off already (an unreadable store shows every line off): nothing changed.
          if (!err) want = 'off'
        } else if (x < 0.42) {
          op = 'on'
          const free = d.mode === 'ok'
          let err: unknown
          try { l.save(withOfficial(l.endpointPlan(), true), true) } catch (e) { err = e }
          if (!err) {
            expect(free, `seed ${seed}: an on took effect without the disk`).toBe(true)
            want = 'on'
          }
        } else if (x < 0.47) {
          op = 'off+edit'
          const wasOn = l.isOfficialEnabled()
          let err: unknown
          try { l.save(relabel(withOfficial(l.endpointPlan(), false), `Go ${step}`), true) } catch (e) { err = e }
          if (wasOn || !err) want = 'off'
        } else if (x < 0.52) { op = 'draft'; drafts.push(l.endpointPlan()) }
        else if (x < 0.58 && drafts.length) {
          op = 'stale'
          try { l.save(relabel(drafts[Math.floor(r() * drafts.length)], `old ${step}`)) } catch { /* refused */ }
        } else if (x < 0.66) {
          op = 'ask'
          const ac = new AbortController()
          let seat: Any
          const p = l.acquire(`owner-${step}`, ac.signal).then((s: Any) => { seat = s }, () => {})
          for (let i = 0; i < 5; i++) await Promise.resolve()
          if (!seat) {
            ac.abort()
            await p
          } else if (seat.route !== OFF) seat.finish({ state: 'cancelled' })
          else {
            expect(l.isOfficialEnabled() && want === 'on', `seed ${seed} after ${log.join(' ')}: an official seat while off`).toBe(true)
            if (r() < 0.5) notSent.push(seat)
            else {
              expect(seat.admit()).toBe(true)
              inFlight.push(seat)
            }
          }
        } else if (x < 0.70 && notSent.length) {
          op = 'admit'
          const s = notSent.shift()
          const sent = s.admit()
          if (sent) expect(l.isOfficialEnabled() && want === 'on', `seed ${seed} after ${log.join(' ')}: sent after an off`).toBe(true)
          if (sent) inFlight.push(s)
          else s.finish({ state: 'unsent' })
        } else if (x < 0.75 && inFlight.length) {
          op = '402'
          inFlight.shift().finish({ state: 'refused', reason: 'billing' })
          want = 'off'
        } else if (x < 0.79 && inFlight.length) { op = 'done'; inFlight.shift().finish({ state: 'ok' }) }
        else if (x < 0.83) { op = 'reload'; l.reload() }
        else if (x < 0.87) {
          op = 'settings'
          // limit-modes.json settings never throw (R7); a fixed number goes into endpoints.sqlite and may be refused.
          expect(() => l.setTotalLimit(r() < 0.5 ? null : 50)).not.toThrow()
          expect(() => l.setLimitMode('go-main', 'auto')).not.toThrow()
          try { l.setLimitMode('ds-main', 'fixed', 1 + Math.floor(r() * 4)) } catch { /* the store refused */ }
        } else if (x < 0.93) { op = 'time'; await vi.advanceTimersByTimeAsync(Math.floor(r() * 70_000)) }
        else {
          op = 'restart'
          l.dispose()
          inFlight = []; notSent = []; drafts = []
          l = make(d, file)
          hold = await tryHold()
        }
        if (!hold && op !== 'restart') hold = await tryHold()
        log.push(op)
        check(op)
      }
      // Settle: the disk frees, time passes, DSH reads it again (index.ts reload): memory, disk and lines.json agree.
      d.mode = 'ok'
      await vi.advanceTimersByTimeAsync(130_000)
      l.reload()
      const where = `seed ${seed} after ${log.join(' ')}`
      expect(l.isOfficialEnabled(), `${where}: memory`).toBe(want === 'on')
      expect(officialOn(d.disk()), `${where}: endpoints.sqlite`).toBe(want === 'on')
      expect(mark(file)?.officialOff, `${where}: lines.json mark`).toBeUndefined()
      expect(l.officialOffUnsaved()).toBe(false)
      for (const s of [...inFlight, ...notSent]) s.finish({ state: 'cancelled' })
      hold?.finish({ state: 'cancelled' })
      expect(l.seatsOut(), `${where}: seats`).toBe(0)
      l.dispose()
      expect(vi.getTimerCount(), `${where}: timers left after dispose`).toBe(0)
      expect(existsSync(file) ? readdirSync(dirname(file)).filter(n => n.includes('.tmp')) : []).toEqual([])
    }
  }, 120_000)
})
