import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createSavings } from '../../../subscription/savings.ts'
import * as catalog from '../../../subscription/profiles/savings.ts'
import { createRunLog, fitLine, localDay, logFileOf, LOG_KEEP_DAYS, LOG_MAX_TOTAL_BYTES,
  LOG_MAX_LINE_BYTES, LOG_MERGE_MS, sessionTag } from '../../../subscription/run-log.ts'

const date = new Date(2026, 11, 20, 12), now = date.getTime(), day = Date.UTC(2026, 11, 20) / 86_400_000
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-ledger-'))
  vi.spyOn(Date, 'now').mockReturnValue(now)
})
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })
const path = (name: string) => join(root, name)
const text = (name: string) => readFileSync(path(name), 'utf8')
const save = (name: string, data: unknown) => writeFileSync(path(name), JSON.stringify(data))
const row = { day, provider: 1, read: 10, rescued: 1, warmRead: 20, warmMiss: 1, warmOutput: 1 }
const usage = { inputTokens: 5, outputTokens: 2, cacheReadTokens: 9, cacheWriteTokens: 1 }
const savings = 'savings.v1.json'

it('keeps provider numbers stable, combines legacy rows, drops invalid counters and expires calendar day 62', async () => {
  expect(['other', 'go', 'ollama', 'deepseek', 'command-code', 'synthetic', 'nanogpt', 'mimo', 'minimax',
    'kimi', 'qwen-token-plan', 'volcengine-ark-coding'].map(route => catalog.providerId(route))).toEqual([0,1,2,3,4,5,6,7,8,9,10,11])
  save(savings, { version: 1, before: 0, rows: [row, row, { ...row, day: day - 61 }, { ...row, day: day - 62 },
    { ...row, read: -1 }, { ...row, rescued: 0.5 }, { ...row, warmMiss: 2 ** 53 }, { ...row, warmRead: null }, { ...row, warmOutput: '1' }] })
  const first = createSavings(root)
  await first.ready
  expect(first.view().savings?.week).toMatchObject([{ provider: 'OpenCode Go', read: 20, rescued: 2 }])
  first.dispose()
  expect(JSON.parse(text(savings))).toMatchObject({ version: 1, before: 0, told: 0,
    rows: [{ ...row, read: 20, rescued: 2, warmRead: 40, warmMiss: 2, warmOutput: 2 }, { ...row, day: day - 61 }] })
})

it('downgrade keeps unknown provider counters private until the catalog is upgraded again', async () => {
  const next = { ...row, provider: 123, read: 43, futureCounter: 8, who: 1, acct: 2, miss: 10, output: 5 }
  save(savings, { version: 1, before: 0, told: 0, rows: [row,
    { ...next, decimal: 1.5, note: 'private-text', nested: { name: 'private-text' } }, { ...next, day: day - 62 }] })
  for (let i = 0; i < 2; i++) {
    const old = createSavings(root)
    await old.ready
    expect(old.view().savings?.week).toMatchObject([{ provider: 'OpenCode Go', read: 10 + 9 * i }])
    old.settle('go', 'g', { state: 'ok', usage }, false)
    old.dispose()
  }
  const kept = JSON.parse(text(savings)).rows.filter((r: typeof row) => r.provider === 123)
  // Only nonnegative safe integers are part of a v1 row. Other data needs its own versioned file.
  expect(kept).toEqual([next])
  expect(text(savings)).not.toContain('private-text')
  const name = catalog.providerName
  vi.spyOn(catalog, 'providerName').mockImplementation(id => id === 123 ? 'New plan' : name(id))
  const upgraded = createSavings(root)
  await upgraded.ready
  expect(upgraded.view().savings?.week).toMatchObject([{ provider: 'New plan', read: 43 }, { provider: 'OpenCode Go', read: 28 }])
  upgraded.dispose()
})

it.each(['torn', 'newer'])('savings reads %s via the existing backup or historical double-v1 side file', async mode => {
  const future = '{"version":9,"before":123,"rows":[{"cost":42}]}'
  const other = mode === 'torn' ? savings + '.bak' : 'savings.v1.v1.json'
  save(other, { version: 1, before: 0, rows: [row] })
  writeFileSync(path(savings), mode === 'torn' ? '{' : future)
  const old = createSavings(root)
  await old.ready
  old.settle('go', 'g', { state: 'ok', usage }, false)
  old.dispose()
  const restarted = createSavings(root)
  await restarted.ready
  expect(restarted.view().savings?.month[0]?.read).toBe(19)
  restarted.dispose()
  if (mode === 'newer') expect(text(savings)).toBe(future)
  else expect(JSON.parse(text(other)).rows).toEqual([row])
})

it('daily UTF-8 log keeps unknown events, heals a torn tail, merges refusals, redacts and backfills only once', async () => {
  expect([LOG_KEEP_DAYS, LOG_MAX_TOTAL_BYTES, LOG_MAX_LINE_BYTES, LOG_MERGE_MS]).toEqual([14, 64 * 1024 ** 2, 2048, 60_000])
  expect(JSON.parse(fitLine({ k: 'diff', text: '汉'.repeat(1000) })).cut).toBe(1)
  const dir = path('logs'), name = join('logs', logFileOf(localDay(now)))
  expect(name).toBe(join('logs', 'run-2026-12-20.jsonl'))
  mkdirSync(dir)
  const future = { t: new Date(now - 8000).toISOString(), k: 'future', description: '保留', cr: 999 }
  writeFileSync(path(name), JSON.stringify(future) + '\n{"k":')
  const log = createRunLog({ dir, version: '0.9.3', now: () => now - 2000, closeWaitMs: 5000 })
  const session = 'private-session-1234', secret = 'Bearer sk-fixture-do-not-echo'
  for (const state of ['refused', 'refused', 'ok']) {
    const trace = log.request({ session, who: 'user', hops: state === 'ok' ? 1 : 0 })
    trace.leased({ route: 'go', endpointId: 'a', billing: 'subscription', receipt: () => ({ label: secret }) })
    trace.finished({ state, reason: secret, ...state === 'ok' && { usage } })
  }
  const warm = log.request({ session, aux: true, warm: true })
  warm.leased({ route: 'go', endpointId: 'a' })
  warm.finished({ state: 'ok', usage })
  log.failure(session, secret, true, secret)
  log.command('setKeepWarm', false, session)
  await log.dispose()
  const bytes = text(name)
  expect(bytes).not.toMatch(/private-session|do-not-echo/)
  const rows = bytes.trim().split('\n').map(raw => {
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(2048)
    return JSON.parse(raw)
  })
  expect(rows[0]).toEqual(future)
  expect(rows[1]).toMatchObject({ k: 'start', v: '0.9.3', t: expect.stringMatching(/[+-]\d\d:\d\d$/) })
  expect(rows.at(-1).k).toBe('stop')
  expect(rows.filter(r => r.res === 'fail')).toMatchObject([{ n: 2 }])
  expect(sessionTag(session)).toMatch(/^[a-f0-9]{10}$/)
  expect(rows.filter(r => r.res === 'ok')).toMatchObject([
    { s: sessionTag(session), route: 'go', ep: 'a', in: 15, out: 2, cr: 9, hop: 1 },
    { aux: 1, purpose: 'cache-warm', in: 15, out: 2, cr: 9 },
  ])
  const old = JSON.stringify({ ...rows.find(r => r.res === 'ok'), t: new Date(now - 14 * 86_400_000).toISOString() })
  writeFileSync(path('logs/run-2026-12-06.jsonl'), old + '\n')
  writeFileSync(path(name), bytes + '{"k":')
  for (let i = 0; i < 2; i++) {
    const ledger = createSavings(root)
    await ledger.ready
    expect(ledger.view().savings?.week[0]?.read).toBe(9)
    ledger.dispose()
    expect(JSON.parse(text(savings))).toMatchObject({ before: 0, rows: [{ read: 9, warmRead: 9, warmMiss: 6, warmOutput: 2 }] })
  }
})
