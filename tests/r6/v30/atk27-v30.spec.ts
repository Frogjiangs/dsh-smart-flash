/**
 * 0.3.0 (a-v30) · the 0.2.27 blocker suite (b27/v27-fixed tests/r6/audit/atk27-blockers.spec.ts) on the lite core, plus
 * the reverify-a-final findings. Each case asserts the safety property, so it is red on a-plus and green once fixed.
 *   B1 the official switch's off never depends on the disk (lines.ts Lines instead of 0.2.27's SubscriptionRouter)
 *   B2 error redaction (failures.ts): U+0130, any-case shapes, `_` edges, failure.code and keep[]
 *   B3 differences (differences.ts); the panel card and the codes step.ts records: subscription-ui/draft-boundary.spec.tsx, service/differences.spec.ts
 *   B4 keep-warm stops after prepareCall resolves (cache-warmer.ts, 0.2.27 BLK-4), unchanged from 0.2.27
 * Red on a-plus: `ATK27_ROOT=<a-plus/dsh-smart-flash> npx vitest run --config vitest.v30.config.mjs tests/r6/v30/atk27-v30.spec.ts`
 * (B4 then fails at load: a-plus has no cache-warmer.ts). Offline: temp dirs, in-memory stores, no network.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path, { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any
const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.ATK27_ROOT ? path.resolve(process.env.ATK27_ROOT) : path.resolve(here, '../../..')
const load = (rel: string): Promise<Any> => import(pathToFileURL(path.join(ROOT, rel)).href)

let L: Any, Store: Any, Ch: Any, A: Any, D: Any
beforeAll(async () => {
  [L, Store, Ch, A, D] = await Promise.all([
    load('subscription/lines.ts'), load('src/endpoint-store.ts'), load('subscription/channels.ts'),
    load('subscription/failures.ts'), load('subscription/differences.ts'),
  ])
})

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) { try { await fn() } catch { /* every cleanup runs */ } }
  vi.useRealTimers()
})
const sig = (): AbortSignal => new AbortController().signal
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'atk27-v30-'))
  cleanups.push(() => rmSync(d, { recursive: true, force: true }))
  return d
}

// ── B1 harness ──────────────────────────────────────────────────────────────────────────────────
const OFF = 'deepseek-api'
function plan(official: boolean, goLimit = 1): Any {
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

/** In-memory store whose disk can be "locked": save() throws the way SQLITE_BUSY / read-only does. */
class FlakyStore {
  locked = false
  saves = 0
  #plan: Any
  constructor(initial: Any) { this.#plan = structuredClone(initial) }
  read(): Any { return structuredClone(this.#plan) }
  save(next: Any): Any {
    this.saves++
    if (this.locked) throw Object.assign(new Error('database is locked'), { errcode: 5 })
    if (next.revision !== this.#plan.revision) throw new Error('设置没存上：别处刚改过设置。请再试一次。')
    this.#plan = structuredClone({ ...next, revision: this.#plan.revision + 1 })
    return structuredClone(this.#plan)
  }
}
function lines(store: Any, file?: string): Any {
  const l = new L.Lines({ store, registry: Ch.DEFAULT_REGISTRY, target, ...file ? { file } : {} })
  cleanups.push(() => l.dispose())
  return l
}
const withOfficial = (p: Any, on: boolean): Any => {
  const next = structuredClone(p)
  for (const e of next.endpoints) {
    if (e.route !== OFF) continue
    e.enabled = on
    e.paidApproved = on
  }
  return next
}
const officialStored = (store: Any): boolean => store.read().endpoints.some((e: Any) => e.route === OFF && e.enabled)
/** Go (one lane) held by T3's work, so the owner's next request is offered the official balance while it is on. */
async function ownerOnOfficial(l: Any): Promise<{ hold: Any; pending: Any }> {
  const hold = await l.acquire('t3-a', sig(), undefined, undefined, { background: true, subscriptionOnly: true })
  cleanups.push(() => hold.finish({ state: 'cancelled' }))
  const pending = await l.acquire('owner-1', sig())
  return { hold, pending }
}
/** Where the owner's next request goes within `ms`, or 'waiting' (never official once the switch is off). */
async function nextRoute(l: Any, sid: string, ms = 60): Promise<string> {
  const ac = new AbortController()
  let route = 'waiting'
  void l.acquire(sid, ac.signal).then((s: Any) => {
    route = s.route
    s.finish({ state: 'cancelled' })
  }, () => {})
  await sleep(ms)
  ac.abort()
  return route
}

describe('B1 · 关官方余额不依赖写盘（endpoints.sqlite 被锁/只读）', () => {
  it('B1a 真实 SQLite 写锁：关立即在内存生效（不抛错、可读提示），未准入官方租约不再准入，下一句 0 次走官方；锁放开后台写盘', async () => {
    const saved = { ...L.WAIT }
    L.WAIT.diskRetryMs = 40
    cleanups.push(() => Object.assign(L.WAIT, saved))
    const dir = tempDir()
    const db = join(dir, 'endpoints.sqlite'), file = join(dir, 'lines.json')
    const store = new Store.LocalEndpointStore(db, plan(true))
    cleanups.push(() => store.close())
    const l = lines(store, file)
    const { pending } = await ownerOnOfficial(l)
    expect(pending.route, 'baseline: the owner is on the official balance').toBe(OFF)
    const locker = new DatabaseSync(db)
    locker.exec('PRAGMA busy_timeout=0;')
    locker.exec('BEGIN IMMEDIATE')
    let released = false
    const release = () => {
      if (released) return
      released = true
      try { locker.exec('ROLLBACK') } catch { /* already rolled back */ }
      locker.close()
    }
    cleanups.push(release)
    let error: unknown
    try { l.save(withOfficial(l.endpointPlan(), false), true) } catch (e) { error = e }
    expect(String((error as Error | undefined)?.message ?? ''), 'switching official OFF must not fail on a locked disk').toBe('')
    expect(l.officialOffUnsaved()).toBe(true)
    expect(l.isOfficialEnabled()).toBe(false)
    expect(pending.admit(), 'an official lease not yet admitted must not admit after OFF').toBe(false)
    pending.finish({ state: 'unsent' })
    expect(await nextRoute(l, 'owner-2'), 'no new official request after OFF').toBe('waiting')
    expect(l.endpointPlan().endpoints.find((e: Any) => e.route === OFF)?.enabled).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf8')), 'lines.json marks the owner off for a restart').toMatchObject({ officialOff: true, offBy: 'user' })
    expect(officialStored(store), 'the disk still says ON while locked').toBe(true)
    release()
    await sleep(300)
    expect(officialStored(store), 'the off reaches the disk once it is writable').toBe(false)
    expect(l.officialOffUnsaved()).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf8')).officialOff).toBeUndefined()
    expect(l.isOfficialEnabled()).toBe(false)
  }, 30_000)

  it('B1b 只读盘：先停后存；锁着时重试不复活，放开后退避重试写进盘', async () => {
    const store = new FlakyStore(plan(true))
    const l = lines(store)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    store.locked = true
    l.save(withOfficial(l.endpointPlan(), false), true)
    expect(l.officialOffUnsaved()).toBe(true)
    expect(l.isOfficialEnabled()).toBe(false)
    expect(officialStored(store), 'the disk still says ON while locked').toBe(true)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(l.isOfficialEnabled(), 'retries under the lock never bring it back').toBe(false)
    store.locked = false
    await vi.advanceTimersByTimeAsync(65_000)
    expect(officialStored(store), 'the switch-off reaches the disk once it is writable').toBe(false)
    expect(l.isOfficialEnabled()).toBe(false)
    expect(l.officialOffUnsaved()).toBe(false)
  })

  it('B1c 待落盘期间 reload() 不复活；卸载前最后写一次；锁着重启仍是关，且不误报「官方余额不足」', async () => {
    const dir = tempDir()
    const file = join(dir, 'lines.json')
    const store = new FlakyStore(plan(true))
    const l = lines(store, file)
    store.locked = true
    l.save(withOfficial(l.endpointPlan(), false), true)
    l.reload()
    expect(l.isOfficialEnabled(), 'reload() while the switch-off is unwritten keeps it OFF').toBe(false)
    l.dispose()
    expect(officialStored(store), 'still locked at unload: the disk keeps ON').toBe(true)
    const again = lines(store, file)
    expect(again.isOfficialEnabled(), 'a restart reads the lines.json mark and stays OFF').toBe(false)
    const row = again.view('owner').endpoints.find((e: Any) => e.route === OFF)
    expect(row?.reason ?? '', 'the owner turned it off: not a 402').not.toMatch(/余额不足/)
    store.locked = false
    again.dispose()
    expect(officialStored(store), 'dispose() writes the pending switch-off once').toBe(false)
  })

  it('B1d 开官方、或关官方同时改订阅线：遇锁照旧报错；打开绝不放行，关的部分照样立即生效', async () => {
    const store = new FlakyStore(plan(false, 2))
    const l = lines(store)
    store.locked = true
    expect(() => l.save(withOfficial(l.endpointPlan(), true), true)).toThrow(/locked/)
    expect(l.isOfficialEnabled(), 'switching ON never takes effect without the disk').toBe(false)

    const store2 = new FlakyStore(plan(true, 2))
    const l2 = lines(store2)
    store2.locked = true
    const mixed = withOfficial(l2.endpointPlan(), false)
    mixed.endpoints.find((e: Any) => e.id === 'go-1').limit = 1
    expect(() => l2.save(mixed, true)).toThrow(/官方余额已关闭.*其他改动没存上/)
    expect(l2.isOfficialEnabled(), 'the off half is in force at once').toBe(false)
    expect(l2.endpointPlan().endpoints.find((e: Any) => e.id === 'go-1')?.limit, 'subscription lines are not changed without the disk').toBe(2)
  })

  it('B1e 写进盘后再次打开即生效；之后的关照常写盘、无残留重试定时器', async () => {
    const store = new FlakyStore(plan(true))
    const l = lines(store)
    store.locked = true
    l.save(withOfficial(l.endpointPlan(), false), true)
    store.locked = false
    l.save(withOfficial(l.endpointPlan(), true), true)
    expect(l.isOfficialEnabled(), 'the owner turned it on again and the disk took it').toBe(true)
    expect(l.officialOffUnsaved()).toBe(false)
    const timers = process.getActiveResourcesInfo().filter(x => x === 'Timeout').length
    l.save(withOfficial(l.endpointPlan(), false), true)
    expect(officialStored(store)).toBe(false)
    expect(process.getActiveResourcesInfo().filter(x => x === 'Timeout').length).toBeLessThanOrEqual(timers)
  })
})

// ── B2 ─────────────────────────────────────────────────────────────────────────────────────────
describe('B2 · 错误脱敏（failures.ts safeFailure / redactSecrets）', () => {
  const knownMixed = 'OlLaMa_SecretKey_9A8B7C6D'
  const knownSk = 'sk-' + 'AbCdEfGhIjKlMnOpQrStUv'
  it('B2a U+0130 不让已知 Key（原文、Base64、混合大小写截断）漏网', () => {
    const b64 = Buffer.from(knownSk).toString('base64'), tail = knownSk.slice(3)
    const message = `\u0130nvalid credential ${knownMixed} b64=${b64} tail=${tail}`
    const out = A.safeFailure({ status: 401, code: 'AUTH_ERR', message }, [knownMixed, knownSk])
    for (const leak of [knownMixed, b64, tail]) expect(out.message).not.toContain(leak)
    expect(out.message).toContain('\u0130nvalid')
  })
  it('B2b 任意大小写的 bearer / SK- / SK_LIVE_ / GHP_ 形貌，以及 `_` 前缀后的 sk- 一律打码', () => {
    const msg = 'Authorization: bearer UnkSecretTok987654 / SK-UpperSecret1234567890 / SK_LIVE_9F8E7D6C5B4A_3210'
      + ' / GHP_abcdefghij1234567890 / KEY_sk-Abcdefghijkl1234'
    const out = A.safeFailure({ status: 401, code: 'AUTH_ERR', message: msg }, [])
    for (const leak of ['UnkSecretTok987654', 'SK-UpperSecret1234567890', 'SK_LIVE_9F8E7D6C5B4A_3210', 'GHP_abcdefghij1234567890', 'sk-' + 'Abcdefghijkl1234']) {
      expect(out.message).not.toContain(leak)
    }
  })
  it('B2c failure.code 同样脱敏；脏 code 不再护住正文里的同一串；keep[] 里的形貌词也护不住', () => {
    const unknownSk = 'sk-' + 'OtherLeak9876543210AbCd', trunc = knownSk.slice(0, 14)
    const a = A.safeFailure({ status: 401, code: unknownSk, message: `rejected key ${unknownSk}` }, [knownSk])
    const b = A.safeFailure({ status: 401, code: trunc, message: `rejected prefix ${trunc}` }, [knownSk])
    const c = A.safeFailure({ code: `KEY_${knownSk.slice(3, 17)}`, message: `bad key ${knownSk.slice(0, 20)}` }, [knownSk])
    for (const [out, leak] of [[a, unknownSk], [b, trunc], [c, knownSk.slice(3, 17)]] as const) {
      expect(out.code).not.toContain(leak)
      expect(out.message).not.toContain(leak)
    }
    expect(A.redactSecrets(`x ${unknownSk} y`, [], [unknownSk])).not.toContain(unknownSk)
  })
  it('B2d 干净的错误码与线路名原样保留（不误伤诊断）', () => {
    const message = 'rate_limit_exceeded on opencode-go, retry later'
    const out = A.safeFailure({ status: 429, code: 'rate_limit_exceeded', message }, [knownSk], ['opencode-go'])
    expect(out.code).toBe('rate_limit_exceeded')
    expect(out.message).toContain('rate_limit_exceeded on opencode-go')
  })
})

// ── B3 ─────────────────────────────────────────────────────────────────────────────────────────
describe('B3 · 差异记录（differences.ts）', () => {
  const tokens = ['SK_LIVE_9F8E7D6C5B4A_3210', 'sk_live_' + 'a1b2c3d4e5', 'sk_live_' + 'abcdefgh_ijklmnop', 'AK_PROD_8A7B6C5D4E3F_9988',
    'ghp_' + '1234567890abcdef1234567890ABCDEF', 'akiaiosfodnn7example', 'xoxb-' + '1234567890-abcdefghij', 'Pq7Rs8Tu9Vw0Xy1Za2b', '7c1d9e3f5a0b2c4d6e']
  it('B3a 主流 Token 与嵌套键不落盘 differences.json、不进 unread()', () => {
    const file = join(tempDir(), 'differences.json')
    const diffs = D.createDifferences({ file, pluginVersion: '0.3.0', dshVersion: '0.3.0' })
    for (const t of tokens) for (let i = 0; i < 3; i++) diffs.note('unknown_error', 'go', 'known error code', t)
    const shaped = D.describeShape({ ['sk_live_' + 'a1b2c3d4']: 'v', SK_LIVE_9F8E7D6C_1234: { inner: 'x' }, Pq7Rs8Tu9Vw0Xy1Za2b: 1 })
    for (let i = 0; i < 3; i++) diffs.note('schema_changed', 'go', 'known StreamChunk', shaped)
    const raw = readFileSync(file, 'utf8')
    for (const t of [...tokens, 'sk_live_' + 'a1b2c3d4', 'SK_LIVE_9F8E7D6C_1234']) expect(raw, t).not.toContain(t)
    for (const item of diffs.unread()) for (const t of tokens) expect(item.observed).not.toContain(t)
  })
  it('B3b 普通差异照常记录原文（不误伤）；长度不同的同一形状只占一条', () => {
    const file = join(tempDir(), 'differences.json')
    const diffs = D.createDifferences({ file, pluginVersion: '0.3.0', dshVersion: '0.3.0' })
    diffs.note('unknown_error', 'go', 'known error code', 'UPSTREAM_SCHEMA_GONE')
    diffs.note('schema_changed', 'go', 'known StreamChunk', 'object{choices:array(1),usage:object}')
    for (let n = 1; n < 30; n++) diffs.note('schema_changed', 'go', 'known StreamChunk', D.describeShape({ text: 'x'.repeat(n) }))
    const observed = diffs.list().map((i: Any) => i.observed)
    expect(observed.slice(0, 2)).toEqual(['UPSTREAM_SCHEMA_GONE', 'object{choices:array(1),usage:object}'])
    expect(observed.length, 'one item per shape, whatever its lengths').toBe(3)
  })
})
