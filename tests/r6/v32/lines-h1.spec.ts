/** 0.3.2 h1 · what changed in lines.ts besides the official-off rewrite, each red on 0.3.0 and green after:
 *   P  the panel's 「下一个新对话走谁」 is the pick's own ranking (it said one line while the request went to another)
 *   J  a rest of our own is ±20% at random; upstream's time is never moved earlier
 *   Q  a Go window is used up at upstream's word (not `ok`, or full), not at 90%; a line that says no time (Ollama's
 *      balance) is waited for and read again within the request's own deadline instead of failing at once
 *   D  the disk: a refused state file is written again on its own (no unload needed); the owner's off while a 402 waits
 *      for the disk is never refused
 * Run on another tree: H1_ROOT=<dsh-smart-flash dir> node node_modules/vitest/vitest.mjs run tests/r6/v32/lines-h1.spec.ts
 * Offline: in-memory stores and temp dirs. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { stopwatch } from '../clock.ts'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const ROOT = process.env.H1_ROOT ? resolve(process.env.H1_ROOT) : resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
let L: Any, Ch: Any
beforeAll(async () => {
  const load = (rel: string) => import(/* @vite-ignore */ pathToFileURL(join(ROOT, rel)).href)
  ;[L, Ch] = await Promise.all([load('subscription/lines.ts'), load('subscription/channels.ts')])
})
const cleanups: Array<() => unknown> = []
let saved: Any
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) { try { await fn() } catch { /* every cleanup runs */ } }
  if (saved) Object.assign(L.WAIT, saved)
})
const shorten = (o: Record<string, number>) => { saved ??= { ...L.WAIT }; Object.assign(L.WAIT, o) }
const sig = () => new AbortController().signal
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'v32-h1-'))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}
const OFF = 'deepseek-api'
const TARGETS: Record<string, Any> = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFF]: { route: OFF, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const target = (ep: Any): Any => TARGETS[ep.route] ?? (() => { throw Error('NOT_CONFIGURED') })()
/** Accounts: go-a, go-b (Go), ol (Ollama), and the official balance (off unless asked). */
function plan(o: { goA?: number; goB?: number; ol?: number; official?: boolean } = {}): Any {
  const g = (id: string, route: string, limit = 0) => ({ id, route, label: id, limit: Math.max(1, limit) })
  const e = (id: string, route: string, group: string, limit = 0) =>
    ({ id, label: id, route, group, limit: Math.max(1, limit), enabled: limit > 0, providerRef: TARGETS[route]!.provider })
  return {
    revision: 1,
    groups: [g('go-a', 'go', o.goA), g('go-b', 'go', o.goB), g('ol', 'ollama', o.ol), g('ds', OFF, 2)],
    endpoints: [e('go-a-1', 'go', 'go-a', o.goA), e('go-b-1', 'go', 'go-b', o.goB), e('ol-1', 'ollama', 'ol', o.ol),
      { ...e('ds-1', OFF, 'ds', 2), enabled: o.official === true, paidApproved: o.official === true }],
  }
}
class Disk {
  locked = false
  #plan: Any
  constructor(p: Any) { this.#plan = structuredClone(p) }
  read(): Any { return structuredClone(this.#plan) }
  save(next: Any): Any {
    if (this.locked) throw new Error('database is locked')
    this.#plan = structuredClone({ ...next, revision: this.#plan.revision + 1 })
    return structuredClone(this.#plan)
  }
  disk(): Any { return structuredClone(this.#plan) }
}
const make = (p: Any, extra: Any = {}): Any => {
  const store = extra.store ?? new Disk(p)
  const l = new L.Lines({ store, registry: Ch.DEFAULT_REGISTRY, target, ...extra })
  cleanups.push(() => l.dispose())
  return l
}
const bind = (ep: Any, meter: Any): Any => ({ ...target(ep), account: `acct-${ep.id}`, checkedAt: Date.now(), ...meter })
const goMeter = (percent: number, status = 'ok', resetMs = 3_600_000, eligible = false): Any => ({
  eligible, windows: [{ key: 'rolling', percent, status, resetsAt: new Date(Date.now() + resetMs).toISOString() }],
})
const ollamaMeter = (usd: number): Any => ({ eligible: usd >= 1, includedUsd: usd, allowanceUsd: 50 })
/** Where a request goes within `ms`: its group, or 'waiting' (taken back), or the refusal. */
async function goesTo(l: Any, sid: string, opts?: Any, ms = 30): Promise<string> {
  const ac = new AbortController()
  let out = 'waiting'
  const p = l.acquire(sid, ac.signal, undefined, undefined, opts).then((s: Any) => {
    out = l.endpointPlan().endpoints.find((e: Any) => e.id === s.endpointId)?.group ?? s.endpointId
    s.finish({ state: 'cancelled' })
  }, (e: Error) => { if (out === 'waiting' && !ac.signal.aborted) out = `refused: ${e.message}` })
  await sleep(ms)
  ac.abort()
  await p
  return out
}
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}

describe('P · 「下一个新对话走谁」 says where a new conversation\'s first message really goes', () => {
  it('a line that failed, its rest over, is as good as any: the fresh message goes where the share says, and the panel names it', async () => {
    shorten({ restMs: 1, jitter: 0 })
    const l = make(plan({ goA: 1, goB: 1 }))
    const s = await l.acquire('x', sig())
    expect(s.endpointId, 'go-a first in the plan').toBe('go-a-1')
    s.admit()
    s.finish({ state: 'refused', reason: 'upstream' })
    await sleep(15)
    const v = l.view('panel')
    expect(await goesTo(l, 'new-1')).toBe('go-a')
    expect(v.nextAuto?.group, 'the panel names the line the request goes to').toBe('go-a')
    expect(v.accounts.filter((a: Any) => a.autoNext).map((a: Any) => a.group)).toEqual(['go-a'])
  })

  it('seeded: speeds, failures, seats, quotas and the three ways to share; the panel and the pick agree every time', async () => {
    shorten({ restMs: 1, jitter: 0 })
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed)
      const pct: Record<string, number> = { 'go-a-1': Math.floor(r() * 90), 'go-b-1': Math.floor(r() * 90) }
      const usd = 1 + r() * 49
      const lim = () => 1 + Math.floor(r() * 2)
      const l = make(plan({ goA: lim(), goB: lim(), ol: r() < 0.7 ? lim() : 0, official: r() < 0.3 }), {
        check: async (ep: Any) => bind(ep, ep.route === 'go' ? { eligible: true, windows: [{ key: 'monthly', percent: pct[ep.id], status: 'ok', resetsAt: new Date(Date.now() + 9 * 86_400_000).toISOString() }] }
          : ep.route === 'ollama' ? ollamaMeter(usd) : { eligible: true, quotaUnknown: true }),
      })
      await l.refresh()
      const mode = (['balance', 'ratio', 'order'] as const)[Math.floor(r() * 3)]!
      if (mode === 'ratio') l.setSharePolicy({ mode, weights: { 'go-a': Math.round(r() * 10) * 10, 'go-b': 50, ol: Math.round(r() * 10) * 10 } })
      if (mode === 'order') l.setSharePolicy({ mode, order: ['ol', 'go-b', 'go-a'].sort(() => r() - 0.5) })
      const held: Any[] = []
      for (const ep of ['go-a-1', 'go-b-1', 'ol-1']) {
        const roll = r()
        if (roll < 0.25) {
          // A speed sample: a slow one now and then.
          l.pick(`speed-${ep}`, ep.startsWith('go') ? 'go' : 'ollama', 'user')
          const s = await l.acquire(`speed-${ep}`, sig()).catch(() => undefined)
          if (s) { s.admit(); s.finish({ state: 'ok', metrics: { ttftMs: r() < 0.5 ? 400 : 9_000, genMs: 1_000, outputTokens: 100 } }) }
        } else if (roll < 0.45) {
          l.pick(`fail-${ep}`, ep.startsWith('go') ? 'go' : 'ollama', 'user')
          const s = await l.acquire(`fail-${ep}`, sig()).catch(() => undefined)
          if (s) { s.admit(); s.finish({ state: 'refused', reason: 'upstream' }) }
        } else if (roll < 0.65) {
          l.pick(`busy-${ep}`, ep.startsWith('go') ? 'go' : 'ollama', 'user')
          const s = await l.acquire(`busy-${ep}`, sig()).catch(() => undefined)
          if (s) held.push(s)
        }
      }
      await sleep(10)
      const v = l.view('panel')
      const went = await goesTo(l, `new-${seed}`, undefined, 15)
      if (went === 'waiting') expect(v.nextAuto?.reason ?? '都在忙', `seed ${seed} (${mode})`).toBe('都在忙，空出来先用它')
      else expect(v.nextAuto?.group, `seed ${seed} (${mode}): the panel said ${v.nextAuto?.group} (${v.nextAuto?.reason}), the request went to ${went}`).toBe(went)
      for (const s of held) s.finish({ state: 'cancelled' })
      l.dispose()
    }
  }, 60_000)
})

describe('J · a rest of our own is ±20% at random; upstream\'s time is never moved earlier', () => {
  it('own backoff lands within ±20% and is not one fixed instant; Retry-After is kept as said', async () => {
    shorten({ restMs: 1_000 })
    const rests: number[] = []
    for (let i = 0; i < 40; i++) {
      const l = make(plan({ goA: 1 }))
      const s = await l.acquire('s', sig())
      s.admit()
      const t = Date.now()
      s.finish({ state: 'refused', reason: 'upstream' })
      rests.push(l.view('s').endpoints.find((e: Any) => e.id === 'go-a-1').retryAtMs - t)
      l.dispose()
    }
    expect(Math.min(...rests)).toBeGreaterThanOrEqual(800 - 5)
    expect(Math.max(...rests)).toBeLessThanOrEqual(1_200 + 5)
    expect(Math.max(...rests) - Math.min(...rests), 'spread, so lines that failed together do not wake together').toBeGreaterThan(100)
    for (let i = 0; i < 20; i++) {
      const l = make(plan({ goA: 1 }))
      const s = await l.acquire('s', sig())
      s.admit()
      const t = Date.now()
      s.finish({ state: 'refused', reason: 'rate', retryMs: 5_000 })
      expect(l.view('s').endpoints.find((e: Any) => e.id === 'go-a-1').retryAtMs - t).toBeGreaterThanOrEqual(5_000)
      l.dispose()
    }
  })
})

describe('Q · used up is upstream\'s word; a line that says no time is waited for within the deadline', () => {
  it('a Go window at 95% and `ok` still takes work; `rate-limited` at 50%, or 100%, does not', async () => {
    for (const [percent, status, expected] of [[95, 'ok', 'go-a'], [50, 'rate-limited', 'refused'], [100, 'ok', 'refused']] as const) {
      const l = make(plan({ goA: 1 }), { check: async (ep: Any) => bind(ep, goMeter(percent, status, 9 * 3_600_000)) })
      await l.refresh()
      expect((await goesTo(l, `u-${percent}`)).replace(/:.*/, ''), `${percent}% ${status}`).toBe(expected)
    }
  })

  it('nobody watching, only Ollama out of its included credit (no date): it waits, reads again, and goes once the reading says so', async () => {
    shorten({ readEveryMs: 40 })
    let usd = 0.2
    let reads = 0
    const l = make(plan({ ol: 1 }), { check: async (ep: Any) => { reads++; return bind(ep, ollamaMeter(usd)) } })
    await l.refresh()
    let got: string | undefined
    const p = l.acquire('night', sig(), undefined, undefined, { unattended: true }).then((s: Any) => { got = s.route; s.finish({ state: 'cancelled' }) }, (e: Error) => { got = `refused: ${e.message}` })
    await sleep(150)
    expect(got, 'still waiting, not failed at once').toBeUndefined()
    expect(reads, 'read again while it waits').toBeGreaterThanOrEqual(3)
    usd = 30
    await sleep(150)
    await p
    expect(got).toBe('ollama')
  })

  it('the user\'s fresh message waits for it only up to its own deadline (not 6 h), then says no time is known', async () => {
    shorten({ readEveryMs: 60, attendedMs: 300 })
    const l = make(plan({ ol: 1 }), { check: async (ep: Any) => bind(ep, ollamaMeter(0.2)) })
    await l.refresh()
    const t0 = Date.now(), took = stopwatch()
    const err = await l.acquire('u', sig()).then(() => undefined, (e: Error) => e)
    const waited = Date.now() - t0, own = took()
    expect(err?.message).toMatch(/不知几点恢复/)
    expect(waited, 'waited for a reading that might bring it back').toBeGreaterThanOrEqual(200)
    expect(own).toBeLessThan(2_000)
  })
})

describe('D · the disk', () => {
  it('a state file the disk refused is written again on its own once the disk takes it (no unload needed)', async () => {
    shorten({ diskRetryMs: 20 })
    const dir = tempDir()
    writeFileSync(join(dir, 'limit-modes.json'), JSON.stringify({ version: 2, groups: {}, endpoints: {} }))
    mkdirSync(join(dir, 'limit-modes.v1.json'))
    const l = make(plan({ goA: 1 }), { file: join(dir, 'lines.json') })
    l.setTotalLimit(3)
    rmSync(join(dir, 'limit-modes.v1.json'), { recursive: true })
    await sleep(300)
    expect(JSON.parse(readFileSync(join(dir, 'limit-modes.v1.json'), 'utf8'))).toMatchObject({ totalLimit: 3 })
  })

  it('the owner\'s off while a 402 waits for a refusing disk is not refused, and says it is not saved yet', async () => {
    const store = new Disk(plan({ goA: 1, official: true }))
    const l = make(undefined, { store })
    const hold = await l.acquire('t3-hold', sig(), undefined, undefined, { background: true, subscriptionOnly: true })
    const paid = await l.acquire('owner', sig())
    expect(paid.route).toBe(OFF)
    store.locked = true
    paid.admit()
    paid.finish({ state: 'refused', reason: 'billing' })
    const off = l.endpointPlan()
    for (const e of off.endpoints) if (e.route === OFF) { e.enabled = false; e.paidApproved = false }
    expect(() => l.save(off, true)).not.toThrow()
    expect(l.officialOffUnsaved()).toBe(true)
    expect(l.isOfficialEnabled()).toBe(false)
    hold.finish({ state: 'cancelled' })
  })
})
