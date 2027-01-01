/** Smart Flash 0.9.16 Track 4:
 * R3: incomplete / unreadable account store must not wipe custom subscription session picks.
 * R2: LocalEndpointStore.read() reads main + v2 tables in a single read-only SQLite snapshot.
 * R1: picks.json uses locked read-merge-atomic-write with timestamped auto revocations and 0.9.15/0.9.9 compat. */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { defaultEndpoints, type EndpointConfig, type EndpointPlan } from '../../../src/endpoints.ts'
import { DEFAULT_REGISTRY, OFFICIAL_BALANCE_ROUTE, createChannelRegistry, isLivePickValue } from '../../../subscription/channels.ts'
import { asObject } from '../../../subscription/files.ts'
import { planForDesktop } from '../../../subscription/host-providers-helpers.ts'
import { Lines } from '../../../subscription/lines.ts'
import { sessionTag } from '../../../subscription/run-log.ts'
import { parsePicks } from '../../../subscription/sessions.ts'
import { MAX_PICKS } from '../../../subscription/shared-settings.ts'

const CC_PROFILE = {
  displayName: 'Command Code',
  api: 'openai-completions' as const,
  apiKeyEnv: 'FIXTURE_CC_KEY',
  baseURL: 'https://api.commandcode.ai/provider/v1',
  models: [{ id: 'deepseek/deepseek-v4.1-flash' }],
}
const CC_EP: EndpointConfig = {
  id: 'cc-1',
  label: 'cc',
  route: 'command-code',
  group: 'cc-main',
  limit: 1,
  enabled: true,
  providerRef: 'command-code',
}

let root: string
let now = Date.UTC(2026, 11, 30, 12, 0, 0)
const cleanups: (() => void)[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-t4-pin-'))
  now = Date.UTC(2026, 11, 30, 12, 0, 0)
  vi.spyOn(Date, 'now').mockImplementation(() => now)
})

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
})

const filePath = (name: string) => join(root, name)
const readText = (name: string) => readFileSync(filePath(name), 'utf8')
const readDoc = (name: string) => JSON.parse(readText(name)) as Record<string, unknown>
const writeDoc = (name: string, value: unknown) =>
  writeFileSync(filePath(name), typeof value === 'string' ? value : JSON.stringify(value))

function openStore(seed: EndpointPlan = planForDesktop(DEFAULT_REGISTRY)): LocalEndpointStore {
  const store = new LocalEndpointStore(filePath('endpoints.sqlite'), seed)
  cleanups.push(() => store.close())
  return store
}

function openWindow(opts: {
  seed?: EndpointPlan
  custom?: boolean
  officialOn?: boolean
} = {}) {
  const seed = structuredClone(opts.seed ?? planForDesktop(DEFAULT_REGISTRY))
  if (opts.officialOn) {
    const paid = seed.endpoints.find(e => e.route === OFFICIAL_BALANCE_ROUTE)
    if (paid) paid.enabled = paid.paidApproved = true
  }
  const store = openStore(seed)
  let bindings = store.read().endpoints
  const registry = opts.custom
    ? createChannelRegistry(() => ({ 'command-code': CC_PROFILE }), () => bindings)
    : DEFAULT_REGISTRY
  const lines = new Lines({
    store,
    registry,
    file: filePath('lines.json'),
    sharePolicyFile: filePath('share-policy.json'),
    onExternalPlan: next => { bindings = next },
    target: ep => ({
      route: ep.route,
      provider: ep.providerRef ?? ep.route,
      model: 'deepseek-v4.1-flash',
      baseURL: ep.route === 'command-code' ? CC_PROFILE.baseURL : 'https://example.invalid',
    }),
  })
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    lines.dispose()
    store.close()
  }
  cleanups.push(close)
  return { store, lines, close }
}

function seedCustomStore(): void {
  const store = openStore()
  const p = store.read()
  p.groups.push({ id: 'cc-main', route: 'command-code', label: 'cc', limit: 1 })
  p.endpoints.push(CC_EP)
  store.save(p)
  store.close()
}

/** Exact 0.9.15 / 0.9.9 parsePicks logic frozen for cross-version compatibility assertions. */
function parsePicks0915(raw: Record<string, unknown> | undefined): [string, unknown][] {
  const rows: unknown[] = Array.isArray(raw?.picks) ? raw.picks.slice(-200) : []
  return rows.flatMap((row): [string, unknown][] => {
    const [tag, choice] = Array.isArray(row) ? row as unknown[] : []
    const { pick, picked } = asObject(choice) ?? {}, { by, at, note } = asObject(picked) ?? {}
    if (typeof tag !== 'string' || !isLivePickValue(pick)) return []
    if (by === 'fallback') return [[tag, { pick, picked: { by, ...typeof note === 'string' ? { note } : {} } }]]
    return typeof at === 'number' && Number.isFinite(at) ? [[tag, { pick, picked: { ...by === 'user' ? { by } : {}, at } }]] : []
  })
}

describe('R3: incomplete or unreadable store preserves custom subscription picks', () => {
  it('does not wipe a custom subscription pick when endpoint_config_v2 is temporarily incomplete', () => {
    seedCustomStore()
    const w1 = openWindow({ custom: true })
    w1.lines.pick('chat-cc', 'command-code', 'user')
    expect(w1.lines.view('chat-cc').pick).toBe('command-code')
    w1.close()

    // Simulate a newer version adding an unrecognized field in endpoint_config_v2.
    const db = new DatabaseSync(filePath('endpoints.sqlite'))
    cleanups.push(() => { if (db.isOpen) db.close() })
    const origRow = db.prepare('SELECT body FROM endpoint_config_v2 WHERE singleton=1').get() as { body: string }
    const futureDoc = JSON.parse(origRow.body) as { endpoints: Record<string, unknown>[] }
    futureDoc.endpoints[0]!.futureField = 1
    db.prepare('UPDATE endpoint_config_v2 SET body=? WHERE singleton=1').run(JSON.stringify(futureDoc))

    const degraded = openWindow({ custom: true })
    expect(degraded.store.incomplete).toBe(true)
    expect(degraded.store.unreadable).toBe(false)
    expect(degraded.lines.view('chat-cc').pick).toBe('command-code')
    expect(parsePicks(readDoc('picks.json'))).toEqual([
      [sessionTag('chat-cc'), { pick: 'command-code', picked: { by: 'user', at: now } }],
    ])
    degraded.close()

    // Restore readable extension table: custom subscription pick must still be active.
    db.prepare('UPDATE endpoint_config_v2 SET body=? WHERE singleton=1').run(origRow.body)
    db.close()

    const recovered = openWindow({ custom: true })
    expect(recovered.store.incomplete).toBe(false)
    expect(recovered.lines.view('chat-cc').pick).toBe('command-code')
    expect(recovered.lines.isAuto('chat-cc')).toBe(false)
    recovered.close()
  })

  it('does not wipe a custom subscription pick when the account store is unreadable', () => {
    seedCustomStore()
    const w1 = openWindow({ custom: true })
    w1.lines.pick('chat-cc', 'command-code', 'user')
    w1.close()

    const lock = new DatabaseSync(filePath('endpoints.sqlite'))
    cleanups.push(() => { if (lock.isOpen) lock.close() })
    lock.exec('PRAGMA user_version=31')
    lock.close()

    const lockedWin = openWindow({ custom: true })
    expect(lockedWin.store.unreadable).toBe(true)
    expect(parsePicks(readDoc('picks.json'))).toEqual([
      [sessionTag('chat-cc'), { pick: 'command-code', picked: { by: 'user', at: now } }],
    ])
    lockedWin.close()
  })

  it('still falls back a custom subscription pick when store is complete and endpoint was truly removed', () => {
    seedCustomStore()
    const w1 = openWindow({ custom: true })
    w1.lines.pick('chat-cc', 'command-code', 'user')
    const next = w1.lines.endpointPlan()
    next.endpoints = next.endpoints.filter(e => e.id !== 'cc-1')
    next.groups = next.groups.filter(g => g.id !== 'cc-main')
    w1.lines.save(next)
    expect(w1.store.incomplete).toBe(false)
    expect(w1.lines.view('chat-cc').pick).toBe('auto')
    expect(w1.lines.view('chat-cc').message).toContain('改回「自动」')
    w1.close()
  })
})

describe('R2: single read-only SQLite snapshot eliminates torn reads between main and v2 tables', () => {
  it('returns a consistent snapshot when another window commits between reading endpoint_config and endpoint_config_v2', () => {
    const initial = planForDesktop(DEFAULT_REGISTRY)
    const mine = openStore(initial)
    const peer = openStore(initial)
    const first = peer.read()
    first.endpoints[0]!.enabled = !first.endpoints[0]!.enabled
    peer.save(first)

    const before = mine.read()
    expect(mine.incomplete).toBe(false)
    const beforeIds = before.endpoints.map(e => e.id)

    const realPrepare = DatabaseSync.prototype.prepare
    let armed = true
    let interleaved = false
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (armed && /SELECT\s+rev\s*,\s*body\s+FROM\s+endpoint_config_v2/i.test(sql)) {
        armed = false
        interleaved = true
        const next = peer.read()
        next.endpoints[0]!.enabled = !next.endpoints[0]!.enabled
        peer.save(next)
      }
      return realPrepare.call(this, sql)
    })

    try {
      const snap = mine.read()
      expect(mine.incomplete).toBe(false)
      expect(mine.unreadable).toBe(false)
      expect(snap.endpoints.map(e => e.id)).toEqual(beforeIds)
      // Whether two SELECTs inside BEGIN DEFERRED (sees rev 1) or a single joined SELECT, no accounts are ever dropped.
      expect([before.revision, before.revision + 1]).toContain(snap.revision)
      if (interleaved) {
        expect(snap.revision).toBe(before.revision)
      }
    } finally {
      spy.mockRestore()
    }

    const after = mine.read()
    expect(mine.incomplete).toBe(false)
    expect(after.endpoints.map(e => e.id)).toEqual(beforeIds)
    if (interleaved) expect(after.revision).toBe(before.revision + 1)
  })

  it('prevents concurrent peer save during syncPlan from dropping custom account or wiping its pick', () => {
    seedCustomStore()
    const win = openWindow({ custom: true })
    const peer = openStore()
    win.lines.pick('chat-cc', 'command-code', 'user')

    const flip = () => {
      const next = peer.read()
      next.endpoints[0]!.enabled = !next.endpoints[0]!.enabled
      peer.save(next)
    }
    flip()

    const realPrepare = DatabaseSync.prototype.prepare
    let armed = true
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (armed && /SELECT\s+rev\s*,\s*body\s+FROM\s+endpoint_config_v2/i.test(sql)) {
        armed = false
        flip()
      }
      return realPrepare.call(this, sql)
    })
    try {
      win.lines.syncPlan()
      expect(win.store.incomplete).toBe(false)
      expect(win.lines.endpointPlan().endpoints.some(e => e.id === 'cc-1')).toBe(true)
      expect(win.lines.view('chat-cc').pick).toBe('command-code')
    } finally {
      spy.mockRestore()
    }

    win.lines.syncPlan()
    expect(win.lines.isAuto('chat-cc')).toBe(false)
    expect(win.lines.view('chat-cc').pick).toBe('command-code')
  })

  it('still reports incomplete and archives verbatim when endpoint_config_v2 is genuinely stale on disk', () => {
    const store = openStore(defaultEndpoints())
    const plan = store.read()
    plan.groups.push({ id: 'extra', route: 'deepseek-api', label: 'API', limit: 1 })
    plan.endpoints.push({ id: 'extra-1', group: 'extra', route: 'deepseek-api', label: 'API', limit: 1, enabled: false, paidApproved: false })
    const saved = store.save(plan)
    store.close()

    const db = new DatabaseSync(filePath('endpoints.sqlite'))
    const staleBody = JSON.stringify({ ...saved, revision: saved.revision - 1 })
    db.prepare('UPDATE endpoint_config_v2 SET rev=?, body=? WHERE singleton=1').run(saved.revision - 1, staleBody)
    db.close()

    const reopened = openStore(defaultEndpoints())
    const read = reopened.read()
    expect(reopened.incomplete).toBe(true)
    expect(read.revision).toBe(saved.revision)
    const verifyDb = new DatabaseSync(filePath('endpoints.sqlite'))
    try {
      expect(verifyDb.prepare('SELECT body FROM endpoint_config_kept').all()).toEqual([{ body: staleBody }])
    } finally {
      verifyDb.close()
    }
  })
})

describe('R1: multi-window locked merge, timestamped auto revocations, and legacy compat', () => {
  it('preserves independent picks made in two windows across restart and live view', () => {
    const a = openWindow()
    const b = openWindow()

    now += 10
    a.lines.pick('chat-A', 'go', 'user')
    expect(b.lines.isAuto('chat-A')).toBe(false)
    now += 10
    b.lines.pick('chat-B', 'ollama', 'user')

    // Live sync across windows.
    expect(a.lines.isAuto('chat-B')).toBe(false)
    expect(a.lines.view('chat-B').pick).toBe('ollama')
    expect(b.lines.view('chat-A').pick).toBe('go')

    a.close()
    b.close()

    const c = openWindow()
    expect(c.lines.view('chat-A').pick).toBe('go')
    expect(c.lines.view('chat-B').pick).toBe('ollama')
    expect([c.lines.isAuto('chat-A'), c.lines.isAuto('chat-B')]).toEqual([false, false])
  })

  it('keeps switch-back-to-auto revoked when another window writes later or flushes a stale unsaved pick', () => {
    const a = openWindow()
    const b = openWindow()

    // Window A picks chat-A -> go, disk succeeds.
    now += 10
    a.lines.pick('chat-A', 'go', 'user')
    // Window B switches chat-A back to auto at a later timestamp.
    now += 20
    b.lines.pick('chat-A', 'auto', 'user')
    // Window A now picks a different session chat-C -> ollama; must NOT revive chat-A.
    now += 20
    a.lines.pick('chat-C', 'ollama', 'user')

    a.close()
    b.close()

    const c = openWindow()
    expect(c.lines.view('chat-A').pick).toBe('auto')
    expect(c.lines.view('chat-C').pick).toBe('ollama')
    c.close()

    // Stale unsaved retry race: A tries to pick chat-X while SQLite lock is held, B later revokes chat-X to auto,
    // then A flushes on shutdown -> A's earlier pick must NOT revive chat-X.
    const a2 = openWindow()
    const b2 = openWindow()
    const lock = new DatabaseSync(filePath('endpoints.sqlite'))
    try {
      lock.exec('BEGIN IMMEDIATE')
      now += 10
      a2.lines.pick('chat-X', 'go', 'user')
      expect(a2.lines.view('chat-X').pick).toBe('go')
    } finally {
      lock.exec('ROLLBACK')
      lock.close()
    }
    now += 20
    b2.lines.pick('chat-X', 'go', 'user')
    now += 20
    b2.lines.pick('chat-X', 'auto', 'user')
    // A2 shuts down and flushes its pending earlier pick (at t+10 < revocation at t+50).
    a2.close()
    b2.close()

    const after = openWindow()
    expect(after.lines.view('chat-X').pick).toBe('auto')
    expect(after.lines.isAuto('chat-X')).toBe(true)
    after.close()
  })

  it('prefers revocation over a stale pick retry on an exact timestamp tie, and allows a later re-pin', () => {
    const a = openWindow()
    const b = openWindow()
    const lock = new DatabaseSync(filePath('endpoints.sqlite'))
    try {
      lock.exec('BEGIN IMMEDIATE')
      a.lines.pick('chat-tie', 'go', 'user')
    } finally {
      lock.exec('ROLLBACK')
      lock.close()
    }
    // Same millisecond `now`!
    b.lines.pick('chat-tie', 'auto', 'user')
    a.close()
    expect(b.lines.view('chat-tie').pick).toBe('auto')
    b.close()

    const c = openWindow()
    expect(c.lines.view('chat-tie').pick).toBe('auto')
    // Later re-pin supersedes the earlier revocation marker.
    now += 100
    c.lines.pick('chat-tie', 'ollama', 'user')
    c.close()

    const d = openWindow()
    expect(d.lines.view('chat-tie').pick).toBe('ollama')
    // Once cleared map becomes empty again, `cleared` key is omitted from picks.json.
    expect(Object.keys(readDoc('picks.json'))).toEqual(['version', 'picks'])
  })

  it('holds pending picks during SQLite settings lock contention and merges alongside peer picks on flush', () => {
    const a = openWindow()
    const b = openWindow()
    const lock = new DatabaseSync(filePath('endpoints.sqlite'))
    try {
      lock.exec('BEGIN IMMEDIATE')
      now += 10
      a.lines.pick('chat-A', 'go', 'user')
      expect(a.lines.view('chat-A').pick).toBe('go')
      expect(existsSync(filePath('picks.json'))).toBe(false)
    } finally {
      lock.exec('ROLLBACK')
      lock.close()
    }
    now += 10
    b.lines.pick('chat-B', 'ollama', 'user')
    a.close()
    b.close()

    const c = openWindow()
    expect(c.lines.view('chat-A').pick).toBe('go')
    expect(c.lines.view('chat-B').pick).toBe('ollama')
  })

  it('keeps backward and forward compatibility with 0.9.15/0.9.9 picks.json and future v2 files', () => {
    // 1. Legacy 0.9.15 / 0.9.9 picks.json (no `cleared` field).
    const legacyTag = sessionTag('legacy-chat')
    writeDoc('picks.json', {
      version: 1,
      picks: [[legacyTag, { pick: 'go', picked: { by: 'user', at: now - 1000 } }]],
    })

    const w = openWindow()
    expect(w.lines.view('legacy-chat').pick).toBe('go')
    now += 10
    w.lines.pick('new-chat', 'ollama', 'user')
    // With no revocations, serialized shape stays identical to 0.9.15/0.9.9 (`version` + `picks`, compact JSON).
    const raw1 = readText('picks.json')
    const doc1 = JSON.parse(raw1) as Record<string, unknown>
    expect(raw1).toBe(JSON.stringify(doc1))
    expect(Object.keys(doc1)).toEqual(['version', 'picks'])
    expect(parsePicks0915(doc1)).toHaveLength(2)

    // After switching legacy-chat back to auto, 0.9.15/0.9.9 parser still reads ONLY live picks cleanly.
    now += 10
    w.lines.pick('legacy-chat', 'auto', 'user')
    const doc2 = readDoc('picks.json')
    expect(doc2.version).toBe(1)
    expect(parsePicks0915(doc2)).toEqual([
      [sessionTag('new-chat'), { pick: 'ollama', picked: { by: 'user', at: now - 10 } }],
    ])

    // Simulate an older 0.9.15/0.9.9 window removing new-chat without writing `cleared`:
    // our 0.9.16 window writing another session must NOT revive new-chat on disk,
    // while keeping its own active in-memory session safe from silent downgrade (no `cleared` marker).
    writeDoc('picks.json', { version: 1, picks: [] })
    now += 10
    w.lines.pick('another-chat', 'go', 'user')
    expect(parsePicks(readDoc('picks.json'))).toEqual([
      [sessionTag('another-chat'), { pick: 'go', picked: { by: 'user', at: now } }],
    ])
    expect(w.lines.view('new-chat').pick).toBe('ollama')
    expect(w.lines.view('another-chat').pick).toBe('go')
    w.close()
    const restarted = openWindow()
    expect(restarted.lines.view('new-chat').pick).toBe('auto')
    expect(restarted.lines.view('another-chat').pick).toBe('go')
    restarted.close()

    // 2. Future v2 picks.json is untouched byte-for-byte; two windows merge inside picks.v1.json.
    const futureBytes = JSON.stringify({ version: 2, picks: [], future: true })
    writeDoc('picks.json', futureBytes)
    if (existsSync(filePath('picks.v1.json'))) rmSync(filePath('picks.v1.json'))
    const v1a = openWindow()
    const v1b = openWindow()
    now += 10
    v1a.lines.pick('v1-A', 'go', 'user')
    now += 10
    v1b.lines.pick('v1-B', 'ollama', 'user')
    v1a.close()
    v1b.close()

    expect(readText('picks.json')).toBe(futureBytes)
    const v1c = openWindow()
    expect(v1c.lines.view('v1-A').pick).toBe('go')
    expect(v1c.lines.view('v1-B').pick).toBe('ollama')
  })

  it('merges reconcilePicks fallback without clobbering another window’s pick', () => {
    const a = openWindow({ officialOn: true })
    const b = openWindow({ officialOn: true })

    now += 10
    a.lines.pick('chat-pay', OFFICIAL_BALANCE_ROUTE, 'user')
    now += 10
    b.lines.pick('chat-sub', 'go', 'user')

    // Window A turns official balance off -> reconcilePicks moves chat-pay to fallback, must preserve chat-sub.
    const offPlan = a.lines.endpointPlan()
    for (const ep of offPlan.endpoints) if (ep.route === OFFICIAL_BALANCE_ROUTE) ep.enabled = false
    a.lines.save(offPlan, true)

    a.close()
    b.close()

    const c = openWindow()
    expect(c.lines.view('chat-pay').pick).toBe('auto')
    expect(c.lines.view('chat-pay').message).toContain('官方余额已关闭')
    expect(c.lines.view('chat-sub').pick).toBe('go')
  })

  it(`does not downgrade an active session to auto when another window evicts it at the ${MAX_PICKS}-pick cap without a cleared marker`, () => {
    const a = openWindow()

    now += 10
    a.lines.pick('active-oldest', 'go', 'user')
    const baseDoc = readDoc('picks.json') as { version: number; picks: [string, unknown][] }
    const seededPeers: [string, unknown][] = Array.from({ length: MAX_PICKS - 2 }, (_, idx) => {
      now += 1
      return [sessionTag(`peer-fill-${idx + 1}`), { pick: 'ollama', picked: { by: 'user', at: now } }]
    })
    writeDoc('picks.json', { version: 1, picks: [...baseDoc.picks, ...seededPeers] })

    const b = openWindow()
    now += 1
    b.lines.pick('peer-fill-last', 'ollama', 'user')
    expect(a.lines.view('active-oldest').pick).toBe('go')

    // (MAX_PICKS + 1)-th pick evicts `active-oldest` from picks.json with no `cleared` entry.
    now += 10
    b.lines.pick('peer-overflow', 'ollama', 'user')
    const disk = readDoc('picks.json')
    expect(Array.isArray(disk.picks) && disk.picks.length).toBe(MAX_PICKS)
    expect(disk.cleared).toBeUndefined()

    // Window A's active in-memory session MUST stay pinned to Go.
    expect(a.lines.isAuto('active-oldest')).toBe(false)
    expect(a.lines.view('active-oldest').pick).toBe('go')

    // An explicit switch-to-auto (writing `cleared`) from Window B MUST still sync Window A to auto.
    now += 10
    b.lines.pick('active-oldest', 'auto', 'user')
    expect(a.lines.view('active-oldest').pick).toBe('auto')
    expect(a.lines.isAuto('active-oldest')).toBe(true)
  })
})
