import { createHook } from 'node:async_hooks'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { getCallSites } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LOG_CLOSE_WAIT_MS, LOG_FLUSH_MS, LOG_KEEP_DAYS, LOG_LINE_CHECK_MS, LOG_MAX_LINE_BYTES, LOG_MAX_TOTAL_BYTES, LOG_MERGE_MS,
  commandFields, createRunLog, fitLine, localDay, logFileOf, safeCode, safeId, safeText, sessionTag, type RunLogFs,
} from '../../../subscription/run-log.ts'

const DIR = 'C:/fake/state/smart-flash-subscriptions/logs'
/** An in-memory directory: sizes can be seeded without writing megabytes. */
function memFs(seed: Record<string, number> = {}) {
  const files = new Map<string, { size: number; text: string }>()
  for (const [name, size] of Object.entries(seed)) files.set(name, { size, text: '' })
  const fail = { append: false as boolean | 'hang' | 'sync', mkdir: false, unlink: new Set<string>() }
  const appended: string[] = []
  const fs: RunLogFs = {
    mkdir: async () => { if (fail.mkdir) throw Object.assign(Error('EACCES'), { code: 'EACCES' }) },
    readdir: async () => [...files.keys()],
    size: async file => files.get(basename(file))!.size,
    unlink: async file => {
      if (fail.unlink.has(basename(file))) throw Object.assign(Error('EBUSY'), { code: 'EBUSY' })
      files.delete(basename(file))
    },
    append: (file, data) => {
      if (fail.append === 'sync') throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' })
      if (fail.append === 'hang') return new Promise<void>(() => {})
      if (fail.append) return Promise.reject(Object.assign(Error('ENOSPC'), { code: 'ENOSPC' }))
      const name = basename(file)
      const e = files.get(name) ?? { size: 0, text: '' }
      e.size += Buffer.byteLength(data)
      e.text += data
      files.set(name, e)
      appended.push(name)
      return Promise.resolve()
    },
  }
  const rows = (name?: string): Record<string, unknown>[] => [...files.entries()]
    .filter(([n]) => name === undefined || n === name)
    .flatMap(([, f]) => f.text.split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>))
  const total = () => [...files.values()].reduce((n, f) => n + f.size, 0)
  return { fs, files, fail, rows, total, appended }
}
const at = (y: number, m: number, d: number, h = 10, min = 0, s = 0) => new Date(y, m - 1, d, h, min, s).getTime()
const lease = (ep = 'go-2', label: string = 'Go 2', billing = 'subscription') =>
  ({ route: ep.replace(/-\d+$/, ''), endpointId: ep, billing, receipt: () => ({ label, effort: 'high' }) })

afterEach(() => { vi.useRealTimers() })

describe('run log: what a line says', () => {
  it('writes one row per request step with times, tokens and the account, and never the session id', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, version: '0.3.1', fs: m.fs })
    const trace = log.request({ session: 'session-PLAIN-ID-1', who: 'user', aux: false, hops: 1 })
    await vi.advanceTimersByTimeAsync(300)
    trace.leased(lease())
    trace.admitted(true)
    await vi.advanceTimersByTimeAsync(1500)
    trace.finished({ state: 'ok', usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 50 }, metrics: { ttftMs: 800, totalMs: 1490 } })
    const paid = log.request({ session: 'session-PLAIN-ID-1', who: 'user' })
    paid.leased(lease('deepseek-api-1', 'DeepSeek 官方', 'payg'))
    paid.admitted(true)
    paid.finished({ state: 'cancelled' })
    await log.flush()
    const rows = m.rows(logFileOf('2026-12-19'))
    expect(rows[0]).toMatchObject({ k: 'start', v: '0.3.1' })
    expect(rows[1]).toEqual({
      t: expect.stringMatching(/^2026-12-19T10:00:01\.800[+-]\d{2}:\d{2}$/), k: 'req', s: sessionTag('session-PLAIN-ID-1'), who: 'user',
      route: 'go', ep: 'go-2', acct: 'Go 2', hop: 1, waitMs: 300, res: 'ok', ttftMs: 800, totalMs: 1490, in: 1000, out: 50, cr: 900, eff: 'high',
    })
    expect(rows[2]).toMatchObject({ k: 'req', route: 'deepseek-api', off: 1, res: 'cancel' })
    expect(JSON.stringify(rows)).not.toContain('PLAIN-ID')
    expect(sessionTag('session-PLAIN-ID-1')).toMatch(/^[0-9a-f]{10}$/)
    await log.dispose()
  })

  it('keeps warm usage apart from chat and other auxiliary calls even when failures merge', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    const send = (aux: boolean, warm: boolean, state: 'ok' | 'refused') => {
      const t = log.request({ session: 'a', aux, warm })
      t.leased(lease())
      t.admitted(true)
      t.finished(state === 'ok'
        ? { state, usage: { inputTokens: 100, cacheReadTokens: 900, outputTokens: 1 } }
        : { state, reason: 'rate' })
    }
    send(false, false, 'ok')
    send(true, true, 'ok')
    send(true, false, 'ok')
    send(true, true, 'refused')
    send(true, false, 'refused')
    send(true, true, 'refused')
    await log.dispose()
    const req = m.rows().filter(r => r.k === 'req')
    expect(req.filter(r => r.res === 'ok').map(r => [r.aux, r.purpose])).toEqual([
      [undefined, undefined], [1, 'cache-warm'], [1, 'other'],
    ])
    expect(req[1]).toMatchObject({ in: 1000, cr: 900, out: 1 })
    expect(req.filter(r => r.res === 'fail').map(r => [r.purpose, r.n ?? 1])).toEqual([
      ['cache-warm', 2], ['other', 1],
    ])
  })

  it('names the model only when it is another one than Flash 1214, and never merges two models into one failure', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    for (const model of [undefined, 'kimi-k3.1-pro', 'glm-5.3', 'https://a.example/x']) {
      const trace = log.request({ session: 'a', ...model ? { model } : {} })
      trace.leased(lease())
      trace.admitted(true)
      trace.finished({ state: 'refused', reason: 'rate' })
    }
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    expect(m.rows().filter(r => r.k === 'req').map(r => r.m)).toEqual([undefined, 'kimi-k3.1-pro', 'glm-5.3', '[redacted]'])
    await log.dispose()
  })

  it('logs a request that got no line, a refusal, an unsent seat, failures, differences and switches', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    log.request({ session: 'a' }).failed(Object.assign(Error('满'), { code: 'SMART_FLASH_LIVE_NO_ROUTE' }), false)
    log.request({ session: 'a' }).failed(Object.assign(Error('aborted'), { name: 'AbortError' }), true)
    const refused = log.request({ session: 'a', who: 't3', aux: true })
    refused.leased(lease('ollama-1', 'Ollama'))
    refused.admitted(true)
    refused.finished({ state: 'refused', reason: 'rate' })
    const unsent = log.request({ session: 'a' })
    unsent.leased(lease())
    unsent.admitted(false)
    unsent.finished({ state: 'ok' }) // one line per try at most
    log.failure('a', 'HTTP_429', false, 'RATE_LIMITED')
    log.difference('unknown_error', 'go', 'WEIRD_CODE')
    log.command('official', true, 'a', 'user')
    log.command(...commandFields({ kind: 'setKeepWarm', on: false })!, 'a', 'user')
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    const rows = m.rows()
    const of = (k: string) => rows.filter(r => r.k === k)
    expect(of('req').map(r => [r.res, r.code ?? r.why, r.ep])).toEqual(expect.arrayContaining([
      ['noline', 'SMART_FLASH_LIVE_NO_ROUTE', undefined], ['cancel', 'AbortError', undefined], ['fail', 'rate', 'ollama-1'], ['unsent', undefined, 'go-2'],
    ]))
    expect(of('req').find(r => r.res === 'fail')).toMatchObject({ who: 't3', aux: 1 })
    expect(of('req')).toHaveLength(4)
    expect(of('fail')).toEqual([expect.objectContaining({ code: 'HTTP_429', raw: 'RATE_LIMITED', s: sessionTag('a') })])
    expect(of('diff')).toEqual([expect.objectContaining({ kind: 'unknown_error', line: 'go', code: 'WEIRD_CODE' })])
    expect(of('cmd').map(r => [r.name, r.v])).toEqual([['official', 1], ['setKeepWarm', 0]])
    expect(commandFields({ kind: 'read' })).toBeUndefined()
    expect(commandFields({ kind: 'setSharePolicy', policy: { mode: 'ratio', weights: { a: 1 } } })).toEqual(['setSharePolicy', 'ratio'])
    await log.dispose()
  })

  it('reports lines resting, paused and back, looking at most once per LOG_LINE_CHECK_MS and only after a request', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    let states = [
      { id: 'go-1', route: 'go', label: 'Go', checkState: 'ok' },
      { id: 'go-2', route: 'go', label: 'Go 2', checkState: 'cooldown', reason: '被限流' },
    ]
    let probes = 0
    const log = createRunLog({ dir: DIR, fs: m.fs, probe: () => { probes++; return states } })
    await vi.advanceTimersByTimeAsync(LOG_LINE_CHECK_MS * 3)
    expect(probes).toBe(0)
    const end = () => { const t = log.request({ session: 's' }); t.leased(lease()); t.admitted(true); t.finished({ state: 'ok' }) }
    end()
    await vi.advanceTimersByTimeAsync(10)
    expect(probes).toBe(1)
    states = [{ ...states[0]! }, { id: 'go-2', route: 'go', label: 'Go 2', checkState: 'ok' }]
    end()
    end()
    await vi.advanceTimersByTimeAsync(LOG_LINE_CHECK_MS)
    expect(probes).toBe(2)
    states = [{ ...states[0]!, checkState: 'fail', reason: '要去 DSH 修 key' }, states[1]!]
    end()
    await vi.advanceTimersByTimeAsync(LOG_LINE_CHECK_MS + LOG_FLUSH_MS)
    const lines = m.rows().filter(r => r.k === 'line')
    expect(lines.map(r => [r.ep, r.from, r.to, r.why])).toEqual([
      ['go-2', undefined, 'rest', '被限流'], ['go-2', 'rest', 'ok', undefined], ['go-1', 'ok', 'pause', '[文本]'],
    ])
    await log.dispose()
  })
})

describe('run log: never a secret, an address or a path', () => {
  it('turns anything that may be a key, a URL, a path or a high-entropy string into [redacted]', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    const bad = [
      'my sk-' + 'abcdefghijklmnop key', 'https://ollama.com/v1', 'C:\\Users\\owner\\AppData', '/home/owner/.dsh', 'owner@example.org',
      'Bearer abcdefghijklmnopqrstu', 'Q2xhdWRlIGlzIGF3ZXNvbWUhIQ', 'a1b2c3d4e5f6g7h8', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0',
      'ollama.com', 'github_pat_' + '11ABCDEFG0123456789',
    ]
    for (const label of bad) {
      const t = log.request({ session: label })
      t.leased({ route: label, endpointId: label, billing: 'subscription', receipt: () => ({ label, effort: label }) })
      t.admitted(true)
      t.finished({ state: 'refused', reason: label })
      log.failure(label, label, false, label)
      log.difference(label, label, label)
      log.command(label, label, label, label)
    }
    await log.dispose()
    const text = [...m.files.values()].map(f => f.text).join('')
    for (const s of bad) {
      expect(text).not.toContain(s)
      expect(text).not.toContain(JSON.stringify(s).slice(1, -1))
    }
    for (const leak of ['sk-', 'https', 'ollama.com', 'Users', 'owner', 'Bearer', 'eyJ', 'github_pat', '@']) expect(text).not.toContain(leak)
    expect(text).toContain('[redacted]')
    // What is plainly a name, an id or a code is kept as it is.
    expect(safeText('Go 账号 2')).toBe('Go 账号 2')
    expect(safeText('OpenCode Go 3')).toBe('OpenCode Go 3')
    expect(safeId('ollama-cloud-2')).toBe('ollama-cloud-2')
    expect(safeCode('HTTP_429')).toBe('HTTP_429')
    expect(safeCode('UND_ERR_SOCKET')).toBe('UND_ERR_SOCKET')
    expect(safeCode('free text with spaces')).toBe('[redacted]')
  })

  it('keeps a difference only as kind, line and a closed code: a shape or free text is left out', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    log.difference('schema_changed', 'go', 'object{choices:array,usage:object}')
    log.difference('unknown_error', 'go', 'the model said something odd about C:\\x')
    await log.dispose()
    const diffs = m.rows().filter(r => r.k === 'diff')
    expect(diffs).toHaveLength(2)
    for (const d of diffs) expect(d.code).toBeUndefined()
  })
})

describe('run log: bounded', () => {
  it('cuts a line to LOG_MAX_LINE_BYTES and keeps it valid JSON', async () => {
    const long = fitLine({ t: 'x', k: 'req', acct: '账'.repeat(3000) })
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(LOG_MAX_LINE_BYTES)
    expect(JSON.parse(long)).toMatchObject({ k: 'req', cut: 1 })
    const wide = fitLine(Object.fromEntries([['t', 'x'], ['k', 'req'], ...Array.from({ length: 300 }, (_, i) => [`f${i}`, 'v'.repeat(30)])]))
    expect(JSON.parse(wide)).toEqual({ t: 'x', k: 'req', cut: 1 })
    // Through the log: a name a thousand characters long still makes one short line.
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    for (const label of ['名'.repeat(500), 'x'.repeat(5000)]) {
      const t = log.request({ session: 's' })
      t.leased(lease('go-2', label))
      t.admitted(true)
      t.finished({ state: 'ok' })
    }
    await log.dispose()
    const text = [...m.files.values()][0]!.text
    for (const line of text.split('\n').filter(Boolean)) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(LOG_MAX_LINE_BYTES)
    expect(m.rows().filter(r => r.k === 'req').map(r => r.acct)).toEqual([`${'名'.repeat(40)}…`, '[redacted]'])
  })

  it('merges the same failure within LOG_MERGE_MS into one line with a count, and never merges successes', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    const noLine = () => log.request({ session: 's' }).failed(Object.assign(Error('满'), { code: 'SMART_FLASH_LIVE_NO_ROUTE' }), false)
    const ok = () => { const t = log.request({ session: 's' }); t.leased(lease()); t.admitted(true); t.finished({ state: 'ok' }) }
    for (let i = 0; i < 5; i++) {
      noLine()
      log.failure('s', 'HTTP_429', false)
      ok()
      await vi.advanceTimersByTimeAsync(1000)
    }
    log.failure('s', 'HTTP_503', false)
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS)
    noLine()
    await log.dispose()
    const rows = m.rows()
    const noLines = rows.filter(r => r.res === 'noline')
    expect(noLines.map(r => r.n)).toEqual([5, undefined])
    expect(noLines[0]!.last).toMatch(/T10:00:04\.000/)
    expect(rows.filter(r => r.k === 'fail').map(r => [r.code, r.n])).toEqual([['HTTP_429', 5], ['HTTP_503', undefined]])
    expect(rows.filter(r => r.res === 'ok')).toHaveLength(5)
    expect(rows.filter(r => r.res === 'ok').some(r => 'n' in r)).toBe(false)
  })

  it('starts a new file each local day', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19, 23, 59, 57) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs })
    log.command('setKeepAwake', true)
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    vi.setSystemTime(at(2026, 12, 20, 9))
    log.command('setKeepAwake', false)
    await log.dispose()
    expect([...m.files.keys()].sort()).toEqual([logFileOf('2026-12-19'), logFileOf('2026-12-20')])
    expect(m.rows(logFileOf('2026-12-19')).map(r => r.k)).toEqual(['start', 'cmd'])
    expect(m.rows(logFileOf('2026-12-20')).map(r => [r.k, r.v])).toEqual([['cmd', 0], ['stop', undefined]])
  })

  it(`keeps ${LOG_KEEP_DAYS} days: older files go, other files are never touched`, async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const seed: Record<string, number> = { 'notes.txt': 10, 'run-x.jsonl': 10 }
    for (let d = 1; d <= 19; d++) seed[logFileOf(localDay(at(2026, 12, d)))] = 100
    const m = memFs(seed)
    const log = createRunLog({ dir: DIR, fs: m.fs })
    await log.flush()
    const kept = [...m.files.keys()].filter(n => n.startsWith('run-2026')).sort()
    expect(kept).toHaveLength(LOG_KEEP_DAYS)
    expect(kept[0]).toBe(logFileOf('2026-12-06'))
    expect(kept.at(-1)).toBe(logFileOf('2026-12-19'))
    expect(m.files.has('notes.txt') && m.files.has('run-x.jsonl')).toBe(true)
    await log.dispose()
  })

  it(`never lets all files pass ${LOG_MAX_TOTAL_BYTES / 1024 / 1024} MB: the oldest day goes first`, async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const room = 600
    const m = memFs({
      [logFileOf('2026-12-10')]: 30_000_000, [logFileOf('2026-12-12')]: 30_000_000,
      [logFileOf('2026-12-15')]: LOG_MAX_TOTAL_BYTES - 60_000_000 - room, 'notes.txt': 5_000_000,
    })
    const log = createRunLog({ dir: DIR, fs: m.fs })
    for (let i = 0; i < 10; i++) log.command('setKeepAwake', i % 2 === 0, `s${i}`)
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    expect(m.files.has(logFileOf('2026-12-10'))).toBe(false)
    expect(m.files.has(logFileOf('2026-12-12'))).toBe(true)
    expect(m.files.has('notes.txt')).toBe(true)
    expect(m.total() - 5_000_000).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    expect(m.rows(logFileOf('2026-12-19')).filter(r => r.k === 'cmd')).toHaveLength(10)
    await log.dispose()
  })

  it('drops (and counts) what today alone cannot fit, then the next day makes room and says how many were lost', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs({ [logFileOf('2026-12-19')]: LOG_MAX_TOTAL_BYTES - 10 })
    const log = createRunLog({ dir: DIR, fs: m.fs })
    log.command('setKeepAwake', true)
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
    expect(m.files.get(logFileOf('2026-12-19'))!.size).toBe(LOG_MAX_TOTAL_BYTES - 10)
    vi.setSystemTime(at(2026, 12, 20, 8))
    log.command('setKeepAwake', false)
    await log.dispose()
    expect(m.files.has(logFileOf('2026-12-19'))).toBe(false)
    const rows = m.rows(logFileOf('2026-12-20'))
    expect(rows[0]).toMatchObject({ k: 'drop', n: 2 })
    expect(rows.map(r => r.k)).toEqual(['drop', 'cmd', 'stop'])
  })

  it('a file it cannot delete stays counted: the batch is dropped rather than passing the cap', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs({ [logFileOf('2026-12-10')]: LOG_MAX_TOTAL_BYTES - 5 })
    m.fail.unlink.add(logFileOf('2026-12-10'))
    const log = createRunLog({ dir: DIR, fs: m.fs })
    await log.flush()
    expect(m.total()).toBeLessThanOrEqual(LOG_MAX_TOTAL_BYTES)
    expect(m.files.has(logFileOf('2026-12-19'))).toBe(false)
    await log.dispose()
  })
})

describe('run log: a refusing disk drops log lines only', () => {
  it('never throws or rejects when the disk refuses, and writes again (with a drop count) once it takes', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const unhandled: unknown[] = []
    const onUnhandled = (e: unknown) => { unhandled.push(e) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const m = memFs()
      m.fail.append = true
      m.fail.mkdir = true
      const log = createRunLog({ dir: DIR, fs: m.fs, probe: () => { throw Error('view broke') } })
      const t = log.request({ session: 's' })
      t.leased(lease())
      t.admitted(true)
      t.finished({ state: 'ok' })
      await vi.advanceTimersByTimeAsync(LOG_FLUSH_MS * 2)
      m.fail.mkdir = false
      await vi.advanceTimersByTimeAsync(LOG_FLUSH_MS * 2)
      m.fail.append = 'sync'
      log.command('setKeepAwake', true)
      await vi.advanceTimersByTimeAsync(LOG_MERGE_MS + LOG_FLUSH_MS)
      expect(m.files.size).toBe(0)
      m.fail.append = false
      log.command('setKeepAwake', false)
      await log.dispose()
      const rows = m.rows()
      expect(rows[0]).toMatchObject({ k: 'drop', n: 3 })
      expect(rows.map(r => r.k)).toEqual(['drop', 'cmd', 'stop'])
      vi.useRealTimers()
      await new Promise(r => setImmediate(r))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('lets go of a write that hangs after LOG_CLOSE_WAIT_MS on unload, leaving no timer', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    m.fail.append = 'hang'
    const log = createRunLog({ dir: DIR, fs: m.fs })
    await vi.advanceTimersByTimeAsync(LOG_FLUSH_MS)
    let done = false
    void log.dispose().then(() => { done = true })
    await vi.advanceTimersByTimeAsync(LOG_CLOSE_WAIT_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('run log: unload', () => {
  it('writes what it held, then leaves no timer and ignores anything after', async () => {
    vi.useFakeTimers({ now: at(2026, 12, 19) })
    const m = memFs()
    const log = createRunLog({ dir: DIR, fs: m.fs, probe: () => [] })
    log.failure('s', 'HTTP_429', false)
    log.failure('s', 'HTTP_429', false)
    const t = log.request({ session: 's' })
    t.leased(lease())
    t.admitted(true)
    expect(vi.getTimerCount()).toBe(1)
    await log.dispose()
    expect(vi.getTimerCount()).toBe(0)
    t.finished({ state: 'ok' })
    log.failure('s', 'HTTP_500', false)
    log.command('pick', 'go', 's')
    log.request({ session: 's' }).failed(Error('x'), false)
    await vi.advanceTimersByTimeAsync(LOG_MERGE_MS * 2)
    expect(vi.getTimerCount()).toBe(0)
    expect(m.rows().map(r => [r.k, r.n])).toEqual([['start', undefined], ['fail', 2], ['stop', undefined]])
    await log.dispose()
  })

  it('on the real disk: a day file under the directory, and no timer of run-log.ts alive after dispose', async () => {
    const live = new Map<number, { timer: { _destroyed?: boolean } }>()
    const hook = createHook({
      init(id, type, _trigger, resource) {
        if (type !== 'Timeout') return
        if (getCallSites(32).some(f => (f.scriptName ?? '').replace(/\\/g, '/').includes('/subscription/run-log.ts'))) {
          live.set(id, { timer: resource as { _destroyed?: boolean } })
        }
      },
      destroy(id) { live.delete(id) },
    }).enable()
    const home = await mkdtemp(join(tmpdir(), 'sf-runlog-'))
    try {
      const dir = join(home, 'state', 'logs')
      const log = createRunLog({ dir, version: '0.3.1' })
      const t = log.request({ session: 'real-disk' })
      t.leased(lease())
      t.admitted(true)
      t.finished({ state: 'ok', usage: { inputTokens: 1, outputTokens: 2 } })
      log.failure('real-disk', 'HTTP_503', false)
      expect(live.size).toBeGreaterThan(0)
      await log.dispose()
      await new Promise(r => setImmediate(r))
      expect([...live.values()].filter(t => !t.timer._destroyed)).toEqual([])
      const names = await readdir(dir)
      expect(names).toEqual([logFileOf(localDay(Date.now()))])
      const text = await readFile(join(dir, names[0]!), 'utf8')
      expect(text.trim().split('\n').map(l => (JSON.parse(l) as { k: string }).k)).toEqual(['start', 'req', 'fail', 'stop'])
      expect(text).not.toContain('real-disk')
    } finally {
      hook.disable()
      await rm(home, { recursive: true, force: true })
    }
  })
})
