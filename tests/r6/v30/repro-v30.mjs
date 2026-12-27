#!/usr/bin/env node
// a-v30 copy of internal-test-fixture identical except BLK-1's last acquire (bounded, see there)
// and one line wrapped under 160 columns.
// Independent re-verification of Smart Flash 0.3.0 candidate `a-plus` (reverify-a-final).
// Offline, read-only on the target tree: every state file goes to a fresh system temp dir; no network, no DSH.
//
//   node --experimental-transform-types internal-test-fixture [targetTree] [--json]
//
// Default target: internal-test-fixture Each case prints LEAK/HOLD/REPRO lines; a REPRO or LEAK line
// means the defect reproduces on the target. Exit code 1 when any blocker-class case reproduces.
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const asJson = args.includes('--json')
const target = resolve(args.find(a => !a.startsWith('--')) ?? join(here, '../a-plus/dsh-smart-flash'))
const imp = rel => import(pathToFileURL(join(target, rel)).href)
const sha = rel => createHash('sha256').update(readFileSync(join(target, rel))).digest('hex').slice(0, 16)

const { Lines, WAIT } = await imp('subscription/lines.ts')
const { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE } = await imp('subscription/channels.ts')
const { LocalEndpointStore } = await imp('src/endpoint-store.ts')
const { redactSecrets, safeFailure } = await imp('subscription/failures.ts')
const { createDifferences, describeShape } = await imp('subscription/differences.ts')

const temps = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'reverify-a-final-')); temps.push(d); return d }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const sig = () => new AbortController().signal
const results = []
const record = (id, cls, reproduced, detail) => {
  results.push({ id, cls, reproduced, detail })
  if (!asJson) console.log(`${reproduced ? (cls === 'leak' ? 'LEAK ' : 'REPRO') : 'HOLD '} [${id}] ${JSON.stringify(detail)}`)
}

const OFF = OFFICIAL_BALANCE_ROUTE
const T = {
  go: { route: 'go', provider: 'opencode-go', model: 'deepseek-v4.1-flash', baseURL: 'https://opencode.ai/inference/go/openai/v1' },
  ollama: { route: 'ollama', provider: 'ollama-cloud', model: 'deepseek-v4.1-flash:1214', baseURL: 'https://ollama.com/v1' },
  [OFF]: { route: OFF, provider: 'deepseek', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
}
const targetOf = ep => { const t = T[ep.route]; if (!t) throw Error('NOT_CONFIGURED'); return t }
function plan({ official = true, goLimit = 1, ollama = false } = {}) {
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
      { id: 'ollama-1', label: 'Ollama', route: 'ollama', group: 'ollama-main', limit: 1, enabled: ollama, providerRef: 'ollama-cloud' },
      { id: 'official-1', label: 'legacy', route: 'official', group: 'official-main', limit: 1, enabled: false },
      { id: 'ds-1', label: '官方', route: OFF, group: 'ds-main', limit: 4, enabled: official, paidApproved: official, providerRef: 'deepseek' },
    ],
  }
}
const timeouts = () => process.getActiveResourcesInfo().filter(x => x === 'Timeout').length
const withOfficial = (p, on) => {
  const next = structuredClone(p)
  for (const ep of next.endpoints) if (ep.route === OFF) { ep.enabled = on; ep.paidApproved = on }
  return next
}
/** A second SQLite connection holding the write lock (a backup/sync tool, antivirus, another DSH process). */
function lockDb(file) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=0;')
  db.exec('BEGIN IMMEDIATE')
  return { release: () => { try { db.exec('ROLLBACK') } catch { /* */ } db.close() } }
}

// ---------------------------------------------------------------- BLK-1: user turns the official balance OFF while the store is locked
async function blk1() {
  const dir = tmp()
  const db = join(dir, 'endpoints.sqlite')
  const store = new LocalEndpointStore(db, plan({ official: true }))
  const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, file: join(dir, 'lines.json') })
  const before = lines.isOfficialEnabled()
  const hold = await lines.acquire('t3-a', sig(), undefined, undefined, { background: true, subscriptionOnly: true })
  const pending = await lines.acquire('owner-1', sig()) // Go is held: the owner's message gets an official lease
  const lock = lockDb(db)
  const t0 = performance.now()
  let error
  try { lines.save(withOfficial(lines.endpointPlan(), false)) } catch (e) { error = String(e?.message ?? e) }
  const blockedMs = Math.round(performance.now() - t0)
  const afterOff = lines.isOfficialEnabled()
  const pendingAdmitted = pending.admit()
  pending.finish({ state: 'ok', metrics: { ttftMs: 1, genMs: 1, totalMs: 2, outputTokens: 1 } })
  // v30 copy: on a fixed tree the owner's next turn queues for Go (official is off), so the wait is bounded here, as the
  // R9 case below bounds its own; the original awaits it unbounded and never settles once the bug is gone.
  const ac = new AbortController()
  let nextRoute = 'waiting (not official)'
  void lines.acquire('owner-2', ac.signal).then(next => { nextRoute = next.route; next.finish({ state: 'cancelled' }) }, () => {})
  await sleep(60)
  ac.abort()
  lock.release()
  await sleep(150)
  const afterRelease = lines.isOfficialEnabled()
  const disk = store.read().endpoints.find(e => e.route === OFF)
  hold.finish({ state: 'cancelled' })
  lines.dispose()
  store.close?.()
  record('BLK-1 off-under-lock', 'stop+money', afterOff || pendingAdmitted || nextRoute === OFF,
    { before, error, blockedMs, officialStillOn: afterOff, pendingOfficialLeaseAdmitted: pendingAdmitted, nextOwnerRoute: nextRoute,
      stillOnAfterLockReleased: afterRelease, diskOfficialEnabled: disk?.enabled })
}

// ---------------------------------------------------------------- P0-E control: the 402 auto-disable under the same real lock
async function p0e402() {
  const dir = tmp()
  const db = join(dir, 'endpoints.sqlite')
  const file = join(dir, 'lines.json')
  const store = new LocalEndpointStore(db, plan({ official: true }))
  const saved = { ...WAIT }
  WAIT.diskRetryMs = 40
  const base = timeouts()
  const lines = new Lines({ store, registry: DEFAULT_REGISTRY, target: targetOf, file })
  const hold = await lines.acquire('t3-a', sig(), undefined, undefined, { background: true, subscriptionOnly: true })
  const paid = await lines.acquire('owner-1', sig())
  const lock = lockDb(db)
  paid.admit()
  paid.finish({ state: 'refused', reason: 'billing' })
  const memOff = !lines.isOfficialEnabled()
  const mark = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).officialOff === true : false
  const ac = new AbortController()
  let leased
  void lines.acquire('owner-2', ac.signal).then(s => { leased = s.route; s.finish({ state: 'cancelled' }) }, () => {})
  await sleep(60)
  ac.abort()
  lock.release()
  await sleep(250)
  const diskOff = store.read().endpoints.find(e => e.route === OFF)
  hold.finish({ state: 'cancelled' })
  const timersBeforeDispose = timeouts() - base
  lines.dispose()
  await sleep(5)
  const timersAfterDispose = timeouts() - base
  // restart while a 402 mark is pending and the store still refuses
  const dir2 = tmp()
  const db2 = join(dir2, 'endpoints.sqlite')
  const file2 = join(dir2, 'lines.json')
  const store2 = new LocalEndpointStore(db2, plan({ official: true }))
  const l1 = new Lines({ store: store2, registry: DEFAULT_REGISTRY, target: targetOf, file: file2 })
  const h1 = await l1.acquire('t3-a', sig(), undefined, undefined, { background: true, subscriptionOnly: true })
  const p1 = await l1.acquire('owner-1', sig())
  const lock2 = lockDb(db2)
  p1.admit(); p1.finish({ state: 'refused', reason: 'billing' })
  h1.finish({ state: 'cancelled' })
  l1.dispose()
  const l2 = new Lines({ store: store2, registry: DEFAULT_REGISTRY, target: targetOf, file: file2 })
  const restartOff = !l2.isOfficialEnabled()
  lock2.release()
  await sleep(250)
  const restartDiskOff = store2.read().endpoints.find(e => e.route === OFF)?.enabled === false
  l2.dispose()
  Object.assign(WAIT, saved)
  const ok = memOff && mark && leased === undefined && diskOff?.enabled === false && timersAfterDispose <= 0 && restartOff && restartDiskOff
  record('P0-E 402-under-lock (control)', 'stop', !ok,
    { memOff, linesJsonMark: mark, officialLeaseWhileLocked: leased ?? null, diskOffAfterRelease: diskOff?.enabled === false,
      timersBeforeDispose, timersAfterDispose, restartStillOff: restartOff, restartWrittenOnceFree: restartDiskOff })
}

// ---------------------------------------------------------------- M3 / R9 / M4 router checks
async function router() {
  const mk = (p, extra = {}) => new Lines({ store: memStore(p), registry: DEFAULT_REGISTRY, target: targetOf, ...extra })
  // M3: T3 may not pin the official balance; the owner may when it is on.
  const l = mk(plan({ official: true }))
  let t3Err
  try { l.pick('t3-x', OFF, 't3') } catch (e) { t3Err = String(e.message) }
  let userErr
  try { l.pick('owner', OFF, 'user') } catch (e) { userErr = String(e.message) }
  l.dispose()
  record('M3 T3 pins official', 'money', t3Err === undefined, { t3Refused: t3Err ?? null, ownerPinAllowed: userErr === undefined })

  // R9: a long request never moves to the official line for its length.
  const windows = { go: 128_000, ollama: 128_000, [OFF]: 1_000_000 }
  const r9 = mk(plan({ official: true, goLimit: 2 }), { contextWindow: ep => windows[ep.route] })
  const s = await r9.acquire('owner', sig(), undefined, undefined, { minContextTokens: 600_000 })
  const r9route = s.route
  s.finish({ state: 'cancelled' })
  // pinned line that cannot serve: fall back to subscriptions, never official (Go busy → waits)
  const busy = await r9.acquire('other-owner', sig())
  const busy2 = await r9.acquire('other-owner-2', sig())
  r9.pick('owner-pin', 'ollama', 'user')
  const ac = new AbortController()
  let pinnedRoute
  void r9.acquire('owner-pin', ac.signal).then(x => { pinnedRoute = x.route; x.finish({ state: 'cancelled' }) }, () => {})
  await sleep(40)
  ac.abort()
  busy.finish({ state: 'cancelled' }); busy2.finish({ state: 'cancelled' })
  r9.dispose()
  record('R9 long/pinned never official', 'money', r9route === OFF || pinnedRoute === OFF,
    { longRequestRoute: r9route, pinnedUnservableRoute: pinnedRoute ?? 'waiting (not official)' })

  // M4: Go has one lane, official on. Who gets what?
  const m4 = mk(plan({ official: true, goLimit: 1 }))
  const t3 = await m4.acquire('t3-w', sig(), undefined, undefined, { background: true, subscriptionOnly: true })
  const owner = await m4.acquire('owner', sig())
  const m4a = { t3: t3.route, ownerWhileT3Holds: owner.route }
  owner.finish({ state: 'cancelled' }); t3.finish({ state: 'cancelled' })
  const owner2 = await m4.acquire('owner', sig())
  const ac2 = new AbortController()
  let t3b
  void m4.acquire('t3-w', ac2.signal, undefined, undefined, { background: true, subscriptionOnly: true })
    .then(x => { t3b = x.route; x.finish({ state: 'cancelled' }) }, () => {})
  await sleep(40)
  const t3WhileOwnerHolds = t3b ?? 'waiting'
  owner2.finish({ state: 'cancelled' })
  await sleep(20)
  ac2.abort()
  m4.dispose()
  // same with official OFF: the owner queues for Go instead of paying
  const m4off = mk(plan({ official: false, goLimit: 1 }))
  const t3c = await m4off.acquire('t3-w', sig(), undefined, undefined, { background: true, subscriptionOnly: true })
  const ac3 = new AbortController()
  let ownerOff
  void m4off.acquire('owner', ac3.signal).then(x => { ownerOff = x.route; x.finish({ state: 'cancelled' }) }, () => {})
  await sleep(40)
  const ownerOffWhileT3 = ownerOff ?? 'waiting'
  t3c.finish({ state: 'cancelled' })
  await sleep(20)
  ac3.abort()
  m4off.dispose()
  record('M4 one Go lane (design)', 'info', false,
    { ...m4a, t3WhileOwnerHolds, ownerAfterT3Releases: t3WhileOwnerHolds === 'waiting' ? 'n/a' : t3WhileOwnerHolds,
      officialOff_ownerWhileT3Holds: ownerOffWhileT3, ownerGotGoAfterT3Finished: ownerOff ?? null })
}
function memStore(p) {
  const s = {
    plan: structuredClone(p), read: () => structuredClone(s.plan),
    save: next => { s.plan = structuredClone({ ...next, revision: next.revision + 1 }); return structuredClone(s.plan) },
  }
  return s
}

// ---------------------------------------------------------------- BLK-2: error redaction (failures.ts)
function blk2() {
  const hex = n => createHash('sha256').update('reverify' + n).digest('hex')
  const b62 = (seed, n) => {
    const a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    const h = createHash('sha512').update(seed).digest()
    let out = ''
    for (let i = 0; i < n; i++) out += a[h[i % h.length] % 62]
    return out
  }
  // Fake keys in the three real shapes (never real credentials).
  const dsKey = 'sk-' + hex('ds').slice(0, 32)                        // DeepSeek: sk- + 32 lower hex
  const goKey = 'sk-' + b62('go', 48)                                  // OpenCode Go: sk- + mixed case
  const olKey = hex('ol').slice(0, 32) + '.' + b62('ol', 24)          // Ollama: 32 hex . mixed suffix
  const keys = [dsKey, goKey, olKey]
  const I = '\u0130'
  const leaks = (out, k) => {
    if (out.includes(k)) return 'whole'
    const t = k.toLowerCase()
    for (let n = Math.min(24, k.length); n >= 12; n--) for (let i = 0; i + n <= k.length; i++) if (out.includes(k.slice(i, i + n))) return `piece${n}`
    return t && out.toLowerCase().includes(t) ? 'whole(ci)' : false
  }
  const b64 = k => Buffer.from(k).toString('base64')
  const vec = []
  const run = (name, text, k, real) => {
    const out = redactSecrets(text, keys, ['go', 'ollama', 'deepseek'])
    const l = leaks(out, k)
    vec.push({ name, real, leaked: l, out: out.slice(0, 120) })
  }
  for (const [label, k] of [['ds', dsKey], ['go', goKey], ['ollama', olKey]]) {
    run(`${label} raw, no İ (control)`, `401 invalid key ${k} rejected`, k, true)
    run(`${label} raw + İ`, `401 invalid key ${k} rejected İstanbul`.replace('İstanbul', I + 'stanbul'), k, true)
    run(`${label} base64 + İ`, `auth ${b64(k)} ${I}`, b64(k), true)
    run(`${label} base64, no İ (control)`, `auth ${b64(k)}`, b64(k), true)
  }
  // Unknown (not configured) tokens: case-sensitive SECRET_SHAPE
  const unk = 'Zq' + b62('unk', 30)
  run('unknown lower "bearer <tok>"', `upstream said bearer ${unk}`, unk, false)
  run('unknown "SK-<tok>"', `upstream said SK-${unk}`, 'SK-' + unk, false)
  // failure.code: kept as is unless it holds a WHOLE known key; also added to keep[]
  const piece = goKey.slice(3, 17)
  const f1 = safeFailure({ code: `KEY_${piece}`, message: `bad key ${goKey.slice(0, 20)}`, status: 401 }, keys, [])
  const f2 = safeFailure({ code: 'sk-' + unk, message: 'x', status: undefined }, keys, [])
  vec.push({ name: 'failure.code holds 14-char piece of known Go key', real: true, leaked: f1.code.includes(piece) ? 'piece14(code)' : false, out: f1.code })
  vec.push({ name: 'failure.code piece protects same text in message (keep[])', real: true,
    leaked: f1.message.includes(piece) ? 'piece14(message)' : false, out: f1.message.slice(0, 140) })
  vec.push({ name: 'failure.code unknown sk- token', real: false, leaked: f2.code.includes(unk) ? 'whole(code)' : false, out: f2.code })
  // Where can failure.code go off the machine? step.ts:1075 → differences only /^[A-Z0-9_]{2,48}$/; bridge → T3 only /^[A-Z0-9_]{1,64}$/.
  const toDiff = c => /^[A-Z0-9_]{2,48}$/.test(c)
  const toT3 = c => /^[A-Z0-9_]{1,64}$/.test(c)
  const reach = Object.fromEntries([['ds', dsKey], ['go', goKey], ['ollama', olKey]].map(([n, k]) =>
    [n, { asCodeToDiff: toDiff(k), asCodeToT3: toT3(k), upperAsCodeToT3: toT3(k.toUpperCase()) }]))
  const realLeaks = vec.filter(v => v.real && v.leaked)
  for (const v of vec) record(`BLK-2 ${v.name}`, 'leak', Boolean(v.leaked), { leaked: v.leaked, out: v.out })
  record('BLK-2 real-key formats as failure.code (off-machine gates)', 'info', false, reach)
  return realLeaks.length
}

// ---------------------------------------------------------------- BLK-3: differences.ts + panel guard
function blk3() {
  const dir = tmp()
  const d = createDifferences({ file: join(dir, 'differences.json'), pluginVersion: '0.3.0-reverify', dshVersion: '0.0.0' })
  const codes = {
    'SK_LIVE_ (upper, 4-char segment)': 'SK_LIVE_9F8E7D6C5B4A_3210',
    'AK_PROD_': 'AK_PROD_8A7B6C5D4E3F_9988',
    'sk_live_ short': 'sk_live_' + 'a1b2c3d4e5',
    'sk_live_ segmented': 'sk_live_' + 'abcdefgh_ijklmnop',
    'ghp_': 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
    'AKIA': 'AKIA' + 'IOSFODNN7EXAMPL3',
    'github_pat_': 'github_pat_' + '11ABCDEFG0123456789_abcdefghijklmnop',
    'glpat-': 'glpat-' + 'xY9zW8vU7tS6rQ5pO4nM',
    'xoxb-': 'xoxb-' + '123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx',
    'DeepSeek sk-hex': 'sk-' + createHash('sha256').update('d').digest('hex').slice(0, 32),
    'DeepSeek upper SK_HEX': 'SK_' + createHash('sha256').update('d').digest('hex').slice(0, 32).toUpperCase(),
  }
  for (const v of Object.values(codes)) for (let i = 0; i < 3; i++) d.note('unknown_error', 'go', 'known error code', v)
  const nested = {
    ['sk_live_' + 'a1b2c3d4']: 'v', SK_LIVE_9F8E7D6C_1234: { inner: 'x' }, ['ghp_' + 'A1b2C3d4E5f6G7h8I9j0']: 1, ['AKIA' + 'IOSFODNN7EXAMPL3']: 1,
  }
  const shape = describeShape(nested)
  for (let i = 0; i < 3; i++) d.note('schema_changed', 'go', 'usage.{rolling,weekly,monthly}', shape)
  const unread = d.unread()
  const persisted = readFileSync(join(dir, 'differences.json'), 'utf8')
  // Panel guard (client-differences.tsx), evaluated from its source text exactly as written.
  const src = readFileSync(join(target, 'subscription/client-differences.tsx'), 'utf8')
  const grab = name => { const m = new RegExp(`const ${name}=(/.+?/[a-z]*)\\n`).exec(src); return m ? (0, eval)(m[1]) : undefined }
  const SAFE = grab('SAFE_DIFF_TEXT'), SECRET = grab('DIFF_SECRET')
  const safeDiffText = s => SAFE.test(s) && (s.match(/ /g)?.length ?? 0) <= 3 && !SECRET.test(s) && !/eyJ[A-Za-z0-9_-]{4,}/.test(s) ? s : '[opaque]'
  let hostLeaks = 0
  for (const [name, v] of Object.entries(codes)) {
    const passedFilter = /^[A-Z0-9_]{2,48}$/.test(v) // step.ts:1075 only forwards such codes
    const stored = persisted.includes(v)
    const shown = unread.some(i => i.observed === v)
    const ui = safeDiffText(v) === v
    const leaked = stored || shown
    if (leaked && passedFilter) hostLeaks++
    record(`BLK-3 code ${name}`, 'leak', leaked, { reachesDiffViaStep1075: passedFilter, persisted: stored, unread: shown, panelGuardPasses: ui })
  }
  const nestedLeaked = ['sk_live_' + 'a1b2c3d4', 'SK_LIVE_9F8E7D6C_1234', 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0', 'AKIA' + 'IOSFODNN7EXAMPL3'].filter(k => shape.includes(k))
  record('BLK-3 nested keys via describeShape', 'leak', nestedLeaked.length > 0, { shape, leakedKeys: nestedLeaked })
  return hostLeaks + nestedLeaked.length
}

// ---------------------------------------------------------------- main
const files = ['subscription/lines.ts', 'subscription/step.ts', 'subscription/index.ts', 'subscription/failures.ts',
  'subscription/differences.ts', 'subscription/client-differences.tsx', 'src/endpoint-store.ts']
if (!asJson) {
  console.log(`target ${target}`)
  for (const f of files) console.log(`  ${sha(f)}  ${f}`)
}
try {
  await blk1()
  await p0e402()
  await router()
  blk2()
  blk3()
} finally {
  for (const d of temps) { try { rmSync(d, { recursive: true, force: true }) } catch { /* sqlite handle on Windows */ } }
}
const blocking = results.filter(r => r.reproduced && r.cls !== 'info')
if (asJson) console.log(JSON.stringify({ target, sha: Object.fromEntries(files.map(f => [f, sha(f)])), results }, null, 2))
else console.log(`\n${blocking.length} reproduced / ${results.length} cases`)
process.exitCode = blocking.length ? 1 : 0
