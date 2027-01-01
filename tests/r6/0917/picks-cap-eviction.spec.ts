/** Smart Flash 0.9.17 Track 2 (R8):
 * Expand MAX_PICKS to 2,000 and MAX_CLEARED_PICKS to 1,000 while keeping `picks.json` at `version: 1`
 * (backward-compatible with 0.9.15/0.9.16 `.slice(-200)`), and evict over-cap entries in 3 tiers:
 * 1) confirmed-deleted sessions (via fail-closed `liveSessionTags`),
 * 2) non-open sessions,
 * 3) hard-cap FIFO fallback. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { DEFAULT_REGISTRY, isLivePickValue } from '../../../subscription/channels.ts'
import { asObject } from '../../../subscription/files.ts'
import { planForDesktop } from '../../../subscription/host-providers-helpers.ts'
import { Lines } from '../../../subscription/lines.ts'
import { sessionTag } from '../../../subscription/run-log.ts'
import { MAX_CLEARED_PICKS, MAX_PICKS } from '../../../subscription/shared-settings.ts'
import { liveSessionTagsFromHost, scanLiveSessionTags } from '../../../subscription/state-files.ts'
import { hostFixture, textReply } from '../service/host-fixture.ts'
import { MIN, world, type World } from '../service/seat-decision-rig.ts'

let root: string
let now = Date.UTC(2026, 11, 31, 12, 0, 0)
const cleanups: (() => void | Promise<void>)[] = []

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-r8-picks-'))
  now = Date.UTC(2026, 11, 31, 12, 0, 0)
})

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
})

const filePath = (name: string) => join(root, name)
const readDoc = (name: string) => JSON.parse(readFileSync(filePath(name), 'utf8')) as Record<string, unknown>
const writeDoc = (name: string, value: unknown) => writeFileSync(filePath(name), JSON.stringify(value))

/** Frozen 0.9.15 / 0.9.16 parsePicks (`.slice(-200)`). */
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

function openWindow(opts: { liveSessionTags?: () => ReadonlySet<string> | undefined } = {}) {
  const store = new LocalEndpointStore(filePath('endpoints.sqlite'), planForDesktop(DEFAULT_REGISTRY))
  const lines = new Lines({
    store,
    registry: DEFAULT_REGISTRY,
    file: filePath('lines.json'),
    sharePolicyFile: filePath('share-policy.json'),
    ...(opts.liveSessionTags ? { liveSessionTags: opts.liveSessionTags } : {}),
    target: ep => ({
      route: ep.route,
      provider: ep.providerRef ?? ep.route,
      model: 'deepseek-v4.1-flash',
      baseURL: 'https://example.invalid',
    }),
  } as ConstructorParameters<typeof Lines>[0])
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

function encodeSegment(raw: string): string {
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    out += ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch) ? ch : '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

function writeJsonlSession(sessionsRoot: string, projectDir: string, sessionId: string, filename = 'session.v4.jsonl'): void {
  const dir = join(sessionsRoot, projectDir, encodeSegment(sessionId))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, filename), `{"type":"session","version":4,"id":${JSON.stringify(sessionId)}}\n`)
}

describe('R8: MAX_PICKS=2000, MAX_CLEARED_PICKS=1000, and >200 pick retention', () => {
  it('exports MAX_PICKS=2000 and MAX_CLEARED_PICKS=1000 and retains 250 and 2,000 picks across restart without unexpected billing', async () => {
    expect(MAX_PICKS).toBe(2_000)
    expect(MAX_CLEARED_PICKS).toBe(1_000)

    // 1. Seed 2,000 picks and verify #0 and #1999 survive restart.
    const seedPicks = Array.from({ length: 2_000 }, (_, i) => [
      sessionTag(`survive-${i}`),
      { pick: 'go', picked: { by: 'user', at: now + i } },
    ])
    writeDoc('picks.json', { version: 1, picks: seedPicks })
    const w = openWindow()
    expect(w.lines.view('survive-0').pick).toBe('go')
    expect(w.lines.view('survive-1999').pick).toBe('go')
    expect(w.lines.isAuto('survive-0')).toBe(false)
    w.close()

    // 2. End-to-end world test: 250 sequential picks (> old 200 cap) -> restart -> chat-0 stays on Go, 0 paid charges.
    const sim: World = await world({ lines: { go: 2, ol: 2, pay: 2 }, left: { go: 50, ol: 50 } })
    cleanups.push(() => sim.close())
    for (let i = 0; i < 250; i++) await sim.pick(`chat-${i}`, 'go')

    const back = Date.now() + 5 * 60 * MIN
    sim.readings.go.spent = { back }
    sim.readings.ol.spent = { back }
    await sim.restart()
    await sim.rpc({ kind: 'refresh' })
    await sim.say('chat-0')
    await sim.pass(3 * MIN)

    expect(sim.paid('chat-0')).toBe(0)
    expect(sim.paid()).toBe(0)
    expect((await sim.panel('chat-0')).pick).toBe('go')
    expect((await sim.panel('chat-249')).pick).toBe('go')
  })

  it('caps cleared revocations independently at MAX_CLEARED_PICKS=1000', () => {
    const cleared = Array.from({ length: 1_050 }, (_, i) => [sessionTag(`revoked-${i}`), now + i])
    const picks = Array.from({ length: 1_500 }, (_, i) => [
      sessionTag(`kept-${i}`),
      { pick: 'ollama', picked: { by: 'user', at: now + i } },
    ])
    writeDoc('picks.json', { version: 1, picks, cleared })

    const w = openWindow()
    w.lines.pick('trigger-write', 'go', 'user')
    w.close()

    const disk = readDoc('picks.json') as { version: number; picks: unknown[]; cleared?: unknown[] }
    expect(disk.version).toBe(1)
    expect(disk.picks).toHaveLength(1_501)
    expect(disk.cleared).toHaveLength(1_000)
  })
})

describe('R8: 3-tier over-cap eviction (deleted -> non-open -> FIFO) and fail-closed guards', () => {
  it('evicts confirmed-deleted sessions before older surviving sessions, and never calls liveSessionTags under cap', () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    // 2,000 existing picks: 0..999 live older, 1000..1019 deleted (newer!), 1020..1999 live newer.
    const liveTags = new Set<string>()
    const initialPicks: [string, unknown][] = []
    for (let i = 0; i < 2_000; i++) {
      const id = `s-${i}`
      if (i < 1_000 || i >= 1_020) liveTags.add(sessionTag(id))
      initialPicks.push([sessionTag(id), { pick: 'go', picked: { by: 'user', at: now + i } }])
    }
    writeDoc('picks.json', { version: 1, picks: initialPicks })

    let liveCalls = 0
    const w = openWindow({
      liveSessionTags: () => {
        liveCalls++
        return liveTags
      },
    })

    // Updating an existing pick keeps size at 2,000 (<= MAX_PICKS): must NOT query liveSessionTags!
    now += 10_000
    w.lines.pick('s-0', 'ollama', 'user')
    expect(liveCalls).toBe(0)

    // Add 10 brand-new live sessions to push past MAX_PICKS by 10.
    for (let j = 0; j < 10; j++) {
      const id = `new-${j}`
      liveTags.add(sessionTag(id))
      now += 1
      w.lines.pick(id, 'go', 'user')
    }
    expect(liveCalls).toBeGreaterThan(0)
    w.close()

    const disk = readDoc('picks.json') as { picks: [string, unknown][] }
    expect(disk.picks).toHaveLength(2_000)
    const kept = new Set(disk.picks.map(([t]) => t))

    // All 1,000 older live sessions (0..999) + all 980 newer live sessions (1020..1999) + all 10 new sessions survived!
    for (let i = 0; i < 1_000; i++) expect(kept.has(sessionTag(`s-${i}`)), `older live s-${i}`).toBe(true)
    for (let i = 1_020; i < 2_000; i++) expect(kept.has(sessionTag(`s-${i}`)), `newer live s-${i}`).toBe(true)
    for (let j = 0; j < 10; j++) expect(kept.has(sessionTag(`new-${j}`)), `new-${j}`).toBe(true)

    // The 10 oldest deleted sessions (1000..1009) were evicted; the remaining 10 deleted (1010..1019) stayed under cap.
    for (let i = 1_000; i < 1_010; i++) expect(kept.has(sessionTag(`s-${i}`)), `evicted deleted s-${i}`).toBe(false)
    for (let i = 1_010; i < 1_020; i++) expect(kept.has(sessionTag(`s-${i}`)), `remaining deleted s-${i}`).toBe(true)
  })

  it('fails closed when liveSessionTags returns undefined or throws: skips Tier 1 and protects currently open sessions', () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const initialPicks: [string, unknown][] = Array.from({ length: 2_000 }, (_, i) => [
      sessionTag(`old-${i}`),
      { pick: 'go', picked: { by: 'user', at: now + i } },
    ])
    writeDoc('picks.json', { version: 1, picks: initialPicks })

    for (const mode of ['undefined', 'throws'] as const) {
      const w = openWindow({
        liveSessionTags: mode === 'undefined' ? () => undefined : () => { throw new Error('disk unreadable') },
      })
      // Open `old-0` in memory (Tier 2 protection) while keeping it at index 0 of picks.json; leave `old-1..old-1999` closed.
      w.lines.requireSubscription('old-0')()
      expect(w.lines.view('old-0').pick).toBe('go')
      // Trigger 1 overflow pick.
      now += 10
      w.lines.pick(`overflow-${mode}`, 'ollama', 'user')
      w.close()

      const disk = readDoc('picks.json') as { picks: [string, unknown][] }
      const kept = new Set(disk.picks.map(([t]) => t))
      expect(disk.picks).toHaveLength(2_000)
      // Open oldest session `old-0` is protected by Tier 2; closed `old-1` (or `old-2` on second pass) is evicted.
      expect(kept.has(sessionTag('old-0'))).toBe(true)
      expect(kept.has(sessionTag(`overflow-${mode}`))).toBe(true)
      expect(kept.has(sessionTag(mode === 'undefined' ? 'old-1' : 'old-2'))).toBe(false)
    }
  })

  it('does not misclassify a session closed via session/disposed (still persisted on disk) as deleted', async () => {
    const sim: World = await world({ lines: { go: 2, ol: 2 }, left: { go: 10, ol: 90 } })
    cleanups.push(() => sim.close())

    const sessionsRoot = join(sim.home, 'sessions')
    const stateDir = join(sim.home, 'state', 'smart-flash-subscriptions')

    // Persist `closed-but-live` and 1,990 other live sessions in DSH JSONL layout, plus 10 deleted (not on disk).
    writeJsonlSession(sessionsRoot, '--workspace-a--', 'closed-but-live')
    const seedPicks: [string, unknown][] = [
      [sessionTag('closed-but-live'), { pick: 'go', picked: { by: 'user', at: Date.now() - 100_000 } }],
    ]
    for (let i = 0; i < 10; i++) {
      // Deleted sessions: in picks.json (newer than closed-but-live), NOT in sessionsRoot!
      seedPicks.push([sessionTag(`deleted-${i}`), { pick: 'go', picked: { by: 'user', at: Date.now() - 50_000 + i } }])
    }
    for (let i = 0; i < 1_989; i++) {
      const id = `persisted-${i}`
      writeJsonlSession(sessionsRoot, '--workspace-a--', id)
      seedPicks.push([sessionTag(id), { pick: 'go', picked: { by: 'user', at: Date.now() - 40_000 + i } }])
    }

    await sim.unload()
    writeFileSync(join(stateDir, 'picks.json'), JSON.stringify({ version: 1, picks: seedPicks }))
    await sim.enable()

    // Open then close (`session/disposed`) `closed-but-live` without deleting it from disk.
    sim.talk('closed-but-live')
    expect((await sim.panel('closed-but-live')).pick).toBe('go')
    await sim.release('closed-but-live')

    // Overflow cap by 3 new picks: must evict `deleted-0..2`, NOT `closed-but-live`!
    for (let k = 0; k < 3; k++) await sim.pick(`fresh-${k}`, 'ollama')

    await sim.restart()
    sim.talk('closed-but-live')
    sim.talk('deleted-0')
    sim.talk('fresh-0')
    expect((await sim.panel('closed-but-live')).pick).toBe('go')
    expect((await sim.panel('deleted-0')).pick).toBe('auto')
    expect((await sim.panel('fresh-0')).pick).toBe('ollama')
  })

  it('merges two windows over MAX_PICKS while preferring eviction of deleted sessions', () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const liveTags = new Set<string>()
    const diskPicks: [string, unknown][] = []
    for (let i = 0; i < 1_998; i++) {
      const id = `shared-${i}`
      // Mark 10..19 as deleted; keep 0..9 and 20..1997 live.
      if (i < 10 || i >= 20) liveTags.add(sessionTag(id))
      diskPicks.push([sessionTag(id), { pick: 'go', picked: { by: 'user', at: now + i } }])
    }
    writeDoc('picks.json', { version: 1, picks: diskPicks })

    const a = openWindow({ liveSessionTags: () => liveTags })
    const b = openWindow({ liveSessionTags: () => liveTags })

    // Window B adds 3 live picks -> disk reaches 2,000 (evicts shared-10).
    for (let k = 0; k < 3; k++) {
      const id = `winB-${k}`
      liveTags.add(sessionTag(id))
      now += 10
      b.lines.pick(id, 'ollama', 'user')
    }
    // Window A adds 3 live picks concurrently -> writePicks merges disk + A and trims deleted sessions first.
    for (let k = 0; k < 3; k++) {
      const id = `winA-${k}`
      liveTags.add(sessionTag(id))
      now += 10
      a.lines.pick(id, 'go', 'user')
    }
    a.close()
    b.close()

    const disk = readDoc('picks.json') as { picks: [string, unknown][] }
    expect(disk.picks).toHaveLength(2_000)
    const kept = new Set(disk.picks.map(([t]) => t))
    // Oldest live sessions shared-0..9 + both windows' new picks survived!
    for (let i = 0; i < 10; i++) expect(kept.has(sessionTag(`shared-${i}`))).toBe(true)
    for (let k = 0; k < 3; k++) {
      expect(kept.has(sessionTag(`winA-${k}`))).toBe(true)
      expect(kept.has(sessionTag(`winB-${k}`))).toBe(true)
    }
    // Deleted sessions shared-10..13 were evicted.
    for (let i = 10; i < 14; i++) expect(kept.has(sessionTag(`shared-${i}`))).toBe(false)
  })

  it('keeps picks.json version:1 backward compatible with 0.9.15/0.9.16 parsePicks0915 (.slice(-200))', () => {
    vi.spyOn(Date, 'now').mockImplementation(() => now)

    const initialPicks: [string, unknown][] = Array.from({ length: 499 }, (_, i) => [
      sessionTag(`compat-${i}`),
      { pick: i % 2 === 0 ? 'go' : 'ollama', picked: { by: 'user', at: now + i } },
    ])
    writeDoc('picks.json', { version: 1, picks: initialPicks })

    const w = openWindow()
    now += 1_000
    w.lines.pick('compat-499', 'go', 'user')
    w.close()

    const disk = readDoc('picks.json')
    expect(disk.version).toBe(1)
    expect(Array.isArray(disk.picks) && disk.picks.length).toBe(500)

    const legacy = parsePicks0915(disk)
    expect(legacy).toHaveLength(200)
    expect(legacy[0]![0]).toBe(sessionTag('compat-300'))
    expect(legacy[199]![0]).toBe(sessionTag('compat-499'))
  })

  it('scanLiveSessionTags & liveSessionTagsFromHost validate JSONL layout and fail closed on unknown/SQLite/empty/symlink layouts', () => {
    // 1. Valid DSH 0.3/0.4 JSONL tree with encoded special characters + zstd + _no-cwd + open in-memory session.
    const validRoot = join(root, 'valid-sessions')
    writeJsonlSession(validRoot, '--C-proj--', 'plain-id', 'session.v4.jsonl.zstd')
    writeJsonlSession(validRoot, '_no-cwd', 'chat:with/slash~tilde', 'session.jsonl')
    const tags = scanLiveSessionTags(validRoot, ['unmaterialized-live'])
    expect(tags).toBeDefined()
    expect(tags!.has(sessionTag('plain-id'))).toBe(true)
    expect(tags!.has(sessionTag('chat:with/slash~tilde'))).toBe(true)
    expect(tags!.has(sessionTag('unmaterialized-live'))).toBe(true)
    expect(tags!.has(sessionTag('deleted-id'))).toBe(false)

    // 2. Missing or empty directory -> undefined (fail-closed even when openIds is non-empty).
    expect(scanLiveSessionTags(join(root, 'does-not-exist'), ['open-1'])).toBeUndefined()
    const emptyRoot = join(root, 'empty-sessions')
    mkdirSync(emptyRoot)
    expect(scanLiveSessionTags(emptyRoot, ['open-1'])).toBeUndefined()

    // 3. SQLite / unknown file at root -> undefined.
    const sqliteDir = join(root, 'sqlite-sessions')
    mkdirSync(sqliteDir)
    writeFileSync(join(sqliteDir, 'sessions.sqlite'), '')
    expect(scanLiveSessionTags(sqliteDir)).toBeUndefined()

    // 4. Unknown DSH 0.5 directory or non-jsonl artifact -> undefined.
    const futureDir = join(root, 'future-sessions')
    mkdirSync(join(futureDir, 'v5-buckets'), { recursive: true })
    expect(scanLiveSessionTags(futureDir)).toBeUndefined()

    const futureSessionDir = join(root, 'future-sess-file')
    mkdirSync(join(futureSessionDir, '--proj--', 'sess-1'), { recursive: true })
    writeFileSync(join(futureSessionDir, '--proj--', 'sess-1', 'events.cbor'), 'binary')
    expect(scanLiveSessionTags(futureSessionDir)).toBeUndefined()

    // 5. Symlink/junction inside sessionsRoot -> undefined.
    const symRoot = join(root, 'sym-sessions')
    mkdirSync(symRoot)
    const outsideDir = join(root, 'outside')
    mkdirSync(outsideDir)
    try {
      symlinkSync(outsideDir, join(symRoot, '--linked--'), 'junction')
      expect(scanLiveSessionTags(symRoot)).toBeUndefined()
    } catch { /* ignore if OS disallows even junctions */ }

    // 6. Non-JSONL persistence service (e.g. SqliteSessionPersistence) -> fail-closed undefined even if fallbackRoot has JSONL!
    expect(liveSessionTagsFromHost(
      { constructor: { name: 'SqliteSessionPersistence' }, config: { dbPath: join(root, 'sessions.sqlite') } },
      { list: () => [{ id: 'open-1' }] },
      validRoot,
    )).toBeUndefined()
    expect(liveSessionTagsFromHost(
      { list: async () => [] },
      { list: () => [{ id: 'open-1' }] },
      validRoot,
    )).toBeUndefined()

    // 7. Confirmed JSONL persistence service with config.root -> returns live tags!
    const fromHost = liveSessionTagsFromHost(
      { constructor: { name: 'JsonlSessionPersistence' }, config: { root: validRoot, compression: 'zstd' } },
      { list: () => [{ id: 'open-only' }] },
      join(root, 'unused-fallback'),
    )
    expect(fromHost).toBeDefined()
    expect(fromHost!.has(sessionTag('plain-id'))).toBe(true)
    expect(fromHost!.has(sessionTag('open-only'))).toBe(true)
  })

  it('integrates with real @deepseek-ai/dsh-session-persistence-jsonl hostFixture', async () => {
    const host = await hostFixture(() => textReply('deepseek-v4.1-flash'))
    cleanups.push(() => host.close())

    const handleA = await host.ctx.sessionPersistence.create({
      version: 4,
      id: SessionId('real-persisted-a'),
      createdAt: Date.now(),
      cwd: host.home,
      isSeeded: false,
      delegationDepth: 0,
    })
    await handleA.flush()
    await handleA.close()

    const handleB = await host.ctx.sessionPersistence.create({
      version: 4,
      id: SessionId('real-persisted-b:special/id'),
      createdAt: Date.now(),
      cwd: host.home,
      isSeeded: false,
      delegationDepth: 0,
    })
    await handleB.flush()
    await handleB.close()

    const tags = liveSessionTagsFromHost(
      host.ctx.get('sessionPersistence' as never),
      host.ctx.sessions,
      join(host.home, 'unused-fallback'),
    )
    expect(tags).toBeDefined()
    expect(tags!.has(sessionTag('real-persisted-a'))).toBe(true)
    expect(tags!.has(sessionTag('real-persisted-b:special/id'))).toBe(true)
    expect(tags!.has(sessionTag('never-existed'))).toBe(false)
  })
})
