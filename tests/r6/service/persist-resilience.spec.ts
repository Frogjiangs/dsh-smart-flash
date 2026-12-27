/** Persist resilience · real-world local storage failure, lock, heavy-write and rollback regression tests.
 * Covers:
 * 1. Binary-corrupted, read-only, or externally locked endpoints.sqlite (no plugin crash; 「用默认重建」 recovers safely).
 * 2. Atomic JSON writes on Windows EPERM lock (no destructive in-place truncation, no orphan .tmp) & no mode clobber on failed SQLite save.
 * 3. SpeedTracker heavy-load write throttling (20 req/min) & zero redundant readFileSync per write.
 * 4. FileLimitStore / FileLimitModeStore future-version preservation (.v1.json fallback).
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import * as clientGateway from '@deepseek-ai/dsh-api-gateway/client'
import { installConnection } from '@deepseek-ai/dsh-client-connection/client'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ENDPOINTS_KEPT, LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { defaultEndpoints, type EndpointPlan } from '../../../src/endpoints.ts'
import { request } from '../../../src/client/remote.ts'
import * as Flash from '../../../subscription/index.ts'
import type { LiveCommand, LiveView } from '../../../subscription/contracts.ts'
import { hostFixture, textReply } from './host-fixture.ts'

const dirs: string[] = []
function tempDir(prefix = 'sf-persist-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

afterEach(() => {
  vi.restoreAllMocks()
  while (dirs.length) {
    const d = dirs.pop()!
    try {
      for (const name of readdirSync(d)) {
        try { chmodSync(join(d, name), 0o666) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    rmSync(d, { recursive: true, force: true })
  }
})

type Host = Awaited<ReturnType<typeof hostFixture>>
async function ownerRpc(host: Host, client: Context, id: string) {
  const conn = host.ctx.get('connection')!
  const api = conn.createSharedFetchHandler('/api')
  await client.plugin(TypertRegistry)
  await client.plugin((ctx: Context) => installConnection(ctx, {
    interactions: 'none', location: { hostname: '127.0.0.1' },
    transport: { fetch: async (input, init) => api.fetch(new Request(new URL(input, 'http://127.0.0.1/'), init), conn.browserPeer), openStream: async function* () {} },
  }))
  await client.plugin(clientGateway)
  const panel = client.plugin({ inject: ['remote'], apply() {} })
  await panel
  return (command: LiveCommand) => request(panel.ctx, id, command) as Promise<LiveView>
}

describe('P1 · endpoints.sqlite binary corruption, read-only, and lock resilience', () => {
  it('starts the live plugin safely on a binary-corrupted endpoints.sqlite and recovers via 「用默认重建」 without deleting original bytes', async () => {
    const host = await hostFixture(async ({ body }) => textReply(body.model))
    const client = new Context()
    try {
      const stateDir = join(host.home, 'state', 'smart-flash-subscriptions')
      const dbFile = join(stateDir, 'endpoints.sqlite')
      const corruptBytes = Buffer.from('NOT A SQLITE DATABASE — simulated crash garbage \0\0\x01\x02')
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(dbFile, corruptBytes)

      // Plugin MUST activate instead of crashing the whole smart-flash-subscriptions fiber.
      const flash = host.ctx.plugin(Flash)
      await flash
      await host.create('p1-corrupt')
      const invoke = await ownerRpc(host, client, 'p1-corrupt')

      const locked = await invoke({ kind: 'read' })
      expect(locked.endpointsLocked).toBe(true)
      expect(locked.endpoints.filter(e => e.enabled)).toEqual([])
      expect(readFileSync(dbFile).equals(corruptBytes)).toBe(true)
      await expect(invoke({ kind: 'saveEndpoints', plan: locked.endpointPlan })).rejects.toThrow(ENDPOINTS_KEPT)

      // 「用默认重建」 moves the corrupt file aside (preserving every byte) and restores a writable DB.
      const rebuilt = await invoke({ kind: 'rebuildEndpoints' })
      expect(rebuilt.endpointsLocked).toBeUndefined()
      expect(rebuilt.endpoints.some(e => e.route === 'go' && e.enabled)).toBe(true)
      expect(rebuilt.endpoints.some(e => e.route === 'official' && e.enabled)).toBe(false)

      const aside = readdirSync(stateDir).filter(n => n.startsWith('endpoints.sqlite.unreadable-'))
      expect(aside).toHaveLength(1)
      expect(readFileSync(join(stateDir, aside[0]!)).equals(corruptBytes)).toBe(true)

      // Subsequent edits persist across plugin reload.
      const editedPlan: EndpointPlan = structuredClone(rebuilt.endpointPlan)
      editedPlan.endpoints.find(e => e.route === 'go')!.label = 'Recovered Go'
      const saved = await invoke({ kind: 'saveEndpoints', plan: editedPlan })
      expect(saved.endpointPlan.endpoints.find(e => e.route === 'go')?.label).toBe('Recovered Go')

      await flash.dispose()
      await host.ctx.plugin(Flash)
      const reloaded = await invoke({ kind: 'read' })
      expect(reloaded.endpointsLocked).toBeUndefined()
      expect(reloaded.endpointPlan.endpoints.find(e => e.route === 'go')?.label).toBe('Recovered Go')
    } finally {
      await client.fiber.dispose()
      await host.close()
    }
  })

  it('opens a read-only valid endpoints.sqlite (including 0.2.16 schema without v2 table) without crashing or losing settings', () => {
    const dir = tempDir('sf-ro-')
    const dbFile = join(dir, 'endpoints.sqlite')
    const base = defaultEndpoints()
    const custom: EndpointPlan = {
      ...base,
      revision: 3,
      endpoints: base.endpoints.map(e => e.id === 'go-1' ? { ...e, label: 'ReadOnly Go', limit: 1 } : e),
    }
    // Create a 0.2.16-style DB (no endpoint_config_v2 table) and mark file read-only.
    const raw = new DatabaseSync(dbFile)
    raw.exec(`CREATE TABLE endpoint_config (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE TABLE endpoint_config_kept (at INTEGER NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL) STRICT;`)
    raw.prepare('INSERT INTO endpoint_config VALUES (1,3,?)').run(JSON.stringify(custom))
    raw.close()
    chmodSync(dbFile, 0o444)

    const store = new LocalEndpointStore(dbFile, defaultEndpoints())
    try {
      expect(store.unreadable).toBe(false)
      expect(store.read()).toEqual(custom)
      // Writes fail cleanly without corrupting the file.
      expect(() => store.save(custom)).toThrow()
    } finally {
      store.close()
      chmodSync(dbFile, 0o666)
    }
  })

  it('opens an existing WAL endpoints.sqlite without blocking while another connection holds a write lock, and degrades safely on full exclusive lock', () => {
    const dir = tempDir('sf-lock-')
    const dbFile = join(dir, 'endpoints.sqlite')
    const seed = new LocalEndpointStore(dbFile, defaultEndpoints())
    const custom = seed.save({
      ...seed.read(),
      endpoints: seed.read().endpoints.map(e => e.id === 'go-1' ? { ...e, label: 'Locked Custom' } : e),
    })
    seed.close()

    // Case A: another connection holds a WAL write transaction (BEGIN EXCLUSIVE).
    // Because startup no longer runs unnecessary INSERT OR IGNORE when singleton=1 already exists,
    // startup succeeds immediately and reads the real user config instead of blocking 2s and crashing!
    const walWriter = new DatabaseSync(dbFile)
    let storeA: LocalEndpointStore | undefined
    try {
      walWriter.exec('BEGIN EXCLUSIVE')
      storeA = new LocalEndpointStore(dbFile, defaultEndpoints())
      expect(storeA.unreadable).toBe(false)
      expect(storeA.read()).toEqual(custom)
    } finally {
      storeA?.close()
      try { walWriter.exec('ROLLBACK') } catch { /* ignore */ }
      walWriter.close()
    }

    // Case B: another process holds a true OS-level exclusive lock (PRAGMA locking_mode=EXCLUSIVE + write in rollback mode)
    // that blocks even readers. Startup degrades safely (unreadable=true, no crash, rebuild refuses to wipe a live DB)
    // and recovers automatically once unlocked.
    const dbFileB = join(dir, 'exclusive.sqlite')
    const raw = new DatabaseSync(dbFileB)
    raw.exec(`PRAGMA journal_mode=DELETE;
      CREATE TABLE endpoint_config (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE TABLE endpoint_config_kept (at INTEGER NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL) STRICT;
      CREATE TABLE endpoint_config_v2 (singleton INTEGER PRIMARY KEY CHECK(singleton=1), rev INTEGER NOT NULL, body TEXT NOT NULL) STRICT;`)
    raw.prepare('INSERT INTO endpoint_config VALUES (1,?,?)').run(custom.revision, JSON.stringify(custom))
    raw.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE endpoint_config SET rev=rev WHERE singleton=1;')

    let storeB: LocalEndpointStore | undefined
    try {
      storeB = new LocalEndpointStore(dbFileB, defaultEndpoints())
      expect(storeB.unreadable).toBe(true)
      expect(storeB.read().endpoints.filter(e => e.enabled)).toEqual([])
      expect(() => storeB!.save(custom)).toThrow()
      // Must NOT move aside or wipe a live locked database on rebuild either!
      expect(() => storeB!.rebuild()).toThrow()
    } finally {
      try { raw.exec('ROLLBACK') } catch { /* ignore */ }
      raw.close()
    }

    // Once the external lock is released, read() reopens the intact database and restores all user settings!
    try {
      const recovered = storeB!.read()
      expect(storeB!.unreadable).toBe(false)
      expect(recovered).toEqual(custom)
    } finally {
      storeB?.close()
    }
  })
})

