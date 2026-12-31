import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LocalEndpointStore } from '../../../src/endpoint-store.ts'
import { createChannelRegistry } from '../../../subscription/channels.ts'
import { createSmartFlashOwner } from '../../../subscription/gateway-owner.ts'
import { Lines } from '../../../subscription/lines.ts'
import { LOG_DIR, localDay, localStamp, logFileOf } from '../../../subscription/run-log.ts'
import { createSavings } from '../../../subscription/savings.ts'
import { ownerFixture, peer as ownerPeer } from '../0617/owner/fixture.ts'

const usage = { inputTokens: 100, cacheReadTokens: 800, outputTokens: 100 }
type Stats = ReturnType<typeof createSavings>
let root: string, open: Stats[]
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-shared-usage-'))
  open = []
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date(2026, 2, 31, 12))
})
afterEach(() => { for (const s of open) s.dispose(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }) })
/** Another DSH on the same folder. */
async function dsh() { const s = createSavings(root); open.push(s); await s.ready; return s }
const answer = (s: Stats, n: number, client?: string) => { for (let i = 0; i < n; i++) s.settle('go', 'g', { state: 'ok', usage, ...client && { client } }, false) }
const seen = (s: Stats) => Object.fromEntries((s.view(['pi', 'codex-cli']).savings?.tools ?? []).map(r => [r.tools[0] ?? r.kind, (r.month.input + r.month.output) / 1000]))

it.each([[0, 1], [1, 0]])('two DSH on one folder keep each other\'s usage, whichever closes last (%s, %s)', async (first, last) => {
  const both = [await dsh(), await dsh()]
  answer(both[0]!, 30, 'pi')
  answer(both[1]!, 1)
  both[first]!.dispose()
  // The one still open shows it without having sent anything since.
  expect(seen(both[last]!)).toEqual({ pi: 30, dsh: 1 })
  both[last]!.dispose()
  expect(seen(await dsh())).toEqual({ pi: 30, dsh: 1 })
})

it('adds only what is new at each write, and folds a finished month once', async () => {
  const a = await dsh(), b = await dsh()
  for (let i = 1; i <= 3; i++) {
    answer(a, 2, 'pi')
    answer(b, 1, 'codex-cli')
    vi.advanceTimersByTime(60_000)
    expect(seen(a)).toEqual({ pi: 2 * i, 'codex-cli': i })
    expect(seen(b)).toEqual({ pi: 2 * i, 'codex-cli': i })
  }
  vi.setSystemTime(new Date(2026, 3, 1, 12))
  answer(a, 1, 'pi')
  answer(b, 1, 'codex-cli')
  vi.advanceTimersByTime(60_000)
  a.dispose()
  b.dispose()
  const rows = JSON.parse(readFileSync(join(root, 'savings.v1.json'), 'utf8')).rows as { read: number; who?: number }[]
  expect(rows.filter(r => r.who === undefined).map(r => r.read)).toEqual([9 * 800])
  expect(seen(await dsh())).toEqual({ pi: 1, 'codex-cli': 1 })
})

it('does not double-import prior run logs when two DSH instances start simultaneously', async () => {
  const before = new Date(2026, 2, 30, 12).getTime()
  mkdirSync(join(root, LOG_DIR), { recursive: true })
  writeFileSync(join(root, LOG_DIR, logFileOf(localDay(before))), JSON.stringify({
    t: localStamp(before), k: 'req', res: 'ok', route: 'go', in: 1_000, cr: 800, out: 100,
  }))
  const a = createSavings(root), b = createSavings(root)
  open.push(a, b)
  await Promise.all([a.ready, b.ready])
  expect(a.view().savings?.month[0]?.read).toBe(800)
  expect(b.view().savings?.month[0]?.read).toBe(800)
  a.dispose(); b.dispose()
  expect((await dsh()).view().savings?.month[0]?.read).toBe(800)
})

it('a second DSH without the gateway picks up newly connected tools from clients.json', async () => {
  vi.useRealTimers()
  const f = await ownerFixture()
  const ac = new AbortController()
  const store = new LocalEndpointStore(join(f.root, 'endpoints.sqlite'))
  const registry = createChannelRegistry()
  const lines = new Lines({ store, registry, target() { throw Error('unused') } })
  const peer = createSmartFlashOwner({
    root: f.root, endSignal: ac.signal, current: () => true,
    lines, store, registry, connection: { homedir: f.root, env: {} },
    profileOf: () => { throw Error('unused') }, otherModels: () => [], getProviderSeq: () => 0,
    resolveCredential: async () => { throw Error('unused') },
    transport: async function* () { throw Error('unused') },
  })
  try {
    await vi.waitFor(async () => {
      expect(await peer.command({ kind: 'gatewayStatus' }, ownerPeer())).toMatchObject({ enabled: false, errorCode: 'OWNER_LOCKED' })
    })
    await f.issue('hermes', 'openai-chat')
    expect(peer.tools()).toEqual(['hermes'])
    await f.issue('pi', 'openai-chat')
    expect([...peer.tools()].sort()).toEqual(['hermes', 'pi'])
  } finally {
    ac.abort()
    await peer.stop()
    lines.dispose()
    store.close()
    await f.close()
  }
})
