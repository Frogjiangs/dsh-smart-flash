/** Offline crash fixtures. Only injected lock and sync failures are simulated. */
import {
  fdatasyncSync, fsyncSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { appendFile, mkdir, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACCOUNT_HOST, ACCOUNT_PROVIDER, type MessagesGateHandlers } from '../../../subscription/account-line.ts'
import { LIVE_CODES } from '../../../subscription/failures.ts'
import { readJsonFile, readState, writeJsonFile, writeState } from '../../../subscription/files.ts'
import type { LinesState } from '../../../subscription/lines-state.ts'
import type { Live, LiveAttempt } from '../../../subscription/live-state.ts'
import { openPaidStepsFile, PAID_STEPS_FILE, type PaidSteps } from '../../../subscription/paid-steps.ts'
import { createRunLog, localDay, logFileOf, sessionTag, type RunLogFs } from '../../../subscription/run-log.ts'
import { installSendGate } from '../../../subscription/send-gate.ts'
import { flush, read } from '../../../subscription/state-files.ts'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, renameSync: vi.fn(fs.renameSync), fsyncSync: vi.fn(fs.fsyncSync), fdatasyncSync: vi.fn(fs.fdatasyncSync) }
})

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sf-v060-storage-')) })
afterEach(() => {
  vi.resetAllMocks()
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
})
const fail = (code: string) => () => { throw Object.assign(Error(code), { code }) }
const noTemps = () => expect(readdirSync(dir).filter(name => name.includes('.tmp.'))).toEqual([])
const fixedTime = new Date(2026, 11, 21, 12).getTime()
const today = () => join(dir, logFileOf(localDay(fixedTime)))

describe('v0.6.0 · durable JSON', () => {
  it('syncs both temps before publication and never rotates damaged bytes over the good backup', () => {
    const file = join(dir, 'lines.json')
    const prior = { version: 1, officialOff: true, offBy: 'user', lines: { a: { limit: 2 } } }
    writeFileSync(file, JSON.stringify(prior, null, 2))
    expect(writeJsonFile(file, { version: 1, lines: {} })).toBe(true)
    const renames = vi.mocked(renameSync).mock
    const syncs = vi.mocked(fsyncSync).mock.invocationCallOrder
    expect(renames.calls.map(([, target]) => target)).toEqual([file + '.bak', file])
    expect(syncs).toHaveLength(2)
    expect(syncs[1]).toBeLessThan(renames.invocationCallOrder[0]!)
    expect(readFileSync(file + '.bak', 'utf8')).toBe(JSON.stringify(prior, null, 2))
    for (const corrupt of ['{"version":', 'invalid JSON', '\0'.repeat(1549)]) {
      writeFileSync(file, corrupt)
      expect(readJsonFile(file)).toEqual(prior)
      expect(readState(file).ours).toEqual(prior)
    }
    expect(writeState(file, { version: 1, lines: {} })).toBe(true)
    expect(readJsonFile(file + '.bak')).toEqual(prior)
    noTemps()
  })

  it('retries five Windows locks, then refuses a locked backup and leaves the state pending', () => {
    const file = join(dir, 'lines.json')
    const rename = vi.mocked(renameSync)
    for (const code of ['EBUSY', 'EPERM', 'EACCES', 'EBUSY', 'EPERM']) rename.mockImplementationOnce(fail(code))
    expect(writeJsonFile(file, { version: 1, officialOff: true })).toBe(true)
    expect(rename).toHaveBeenCalledTimes(6)
    const state = {
      d: { file }, lines: new Map(), unsaved: new Set(['lines']), closed: true, offPending: false, replay: { last: 0, seen: new Map() },
    } as unknown as LinesState
    rename.mockClear().mockImplementation(fail('EACCES'))
    flush(state)
    expect(rename).toHaveBeenCalledTimes(6)
    expect(state.unsaved.has('lines')).toBe(true)
    expect(read(state, 'lines').ours?.officialOff).toBe(true)
    noTemps()
    rename.mockReset()
    flush(state)
    expect(state.unsaved.size).toBe(0)
    expect(readJsonFile(file + '.bak')).toEqual({ version: 1, officialOff: true })
    noTemps()
  })

  it('a failed backup sync cannot replace the primary or its last good backup', () => {
    const file = join(dir, 'config.json')
    writeFileSync(file, '{"rev":2}')
    writeFileSync(file + '.bak', '{"rev":1}')
    const sync = vi.mocked(fsyncSync)
    sync.mockImplementationOnce(sync.getMockImplementation()!).mockImplementationOnce(fail('EIO'))
    expect(writeJsonFile(file, { rev: 3 })).toBe(false)
    expect(readJsonFile(file)).toEqual({ rev: 2 })
    expect(readJsonFile(file + '.bak')).toEqual({ rev: 1 })
    expect(renameSync).not.toHaveBeenCalled()
    noTemps()
  })
})

// The host can ignore a thrown header error. Exercise the real gate all the way to its abort signal.
function messagesAttempt(ledger: PaidSteps, step: string) {
  const stop = new AbortController()
  const sessionId = 's', signal = stop.signal
  const attempt = {
    lease: { provider: ACCOUNT_PROVIDER, model: 'fixture', admit: () => true },
    stop, signal, scope: { signal: new AbortController().signal }, request: { maxTokens: 8, reasoningEffort: 'off' },
    sessionId, step, headerCalls: 0, approved: false,
  } as unknown as LiveAttempt
  let handlers!: MessagesGateHandlers
  const gate = installSendGate({
    ctx: { on() {} }, attempts: new Set([attempt]), context: { getStore: () => attempt },
    hooks: { messagesGate: { arm(_ctx: unknown, h: MessagesGateHandlers) { handlers = h } } },
    ledger, isPaid: () => true,
  } as unknown as Live)
  const body = { model: 'fixture', max_tokens: 8, stream: true, thinking: { type: 'disabled' } }
  expect(handlers.prepare({ hostname: ACCOUNT_HOST, body, sessionId, signal })).toBeUndefined()
  handlers.header({ sessionId, signal })
  return { approved: attempt.approved, aborted: signal.aborted, code: gate.gateFailure(attempt)?.code }
}

describe('v0.6.0 · paid send journal', () => {
  it('flushes before the header returns, rejects a restarted replay, and aborts on double sync failure', () => {
    const ledger = openPaidStepsFile(dir)
    expect(messagesAttempt(ledger, 'one')).toMatchObject({ approved: true, aborted: false })
    expect(fdatasyncSync).toHaveBeenCalledTimes(1)
    expect(messagesAttempt(openPaidStepsFile(dir), 'one')).toMatchObject({ approved: false, aborted: true })
    vi.mocked(fdatasyncSync).mockImplementationOnce(fail('ENOSYS'))
    expect(messagesAttempt(ledger, 'two')).toMatchObject({ approved: true, aborted: false })
    expect(fsyncSync).toHaveBeenCalled()
    vi.mocked(fdatasyncSync).mockImplementationOnce(fail('ENOSYS'))
    vi.mocked(fsyncSync).mockImplementationOnce(fail('EIO'))
    expect(messagesAttempt(ledger, 'three')).toEqual({ approved: false, aborted: true, code: LIVE_CODES.UNVERIFIED })
    vi.mocked(fdatasyncSync).mockImplementationOnce(fail('EIO'))
    expect(messagesAttempt(ledger, 'four')).toEqual({ approved: false, aborted: true, code: LIVE_CODES.UNVERIFIED })
  })

  it('retains every active disk key across a torn tail, a second append and another restart', () => {
    const file = join(dir, PAID_STEPS_FILE)
    const row = (k: string, op = 'add') => JSON.stringify({ op, s: 's', k, at: fixedTime })
    const keys = Array.from({ length: 1_200 }, (_, i) => 'step-' + i)
    writeFileSync(file, [
      ...keys.map(k => row(k)), row('cancelled'), row('cancelled', 'del'),
      row('before-zero') + '\0'.repeat(1549), '{"op":' + row('glued') + row('next'), '{"op":"delete","s":"s","k":',
    ].join('\n'))
    const ledger = openPaidStepsFile(dir)
    expect(ledger.has('s', 'cancelled')).toBe(false)
    expect(ledger.has('s', '')).toBe(true)
    expect(ledger.has('other', '')).toBe(false)
    ledger.add('s', 'after-crash')
    ledger.delete?.('s', 'step-1')
    const restarted = openPaidStepsFile(dir)
    expect(restarted.has('s', 'step-1')).toBe(false)
    expect(restarted.has('s', 'cancelled')).toBe(false)
    const active = [...keys.filter(k => k !== 'step-1'), 'before-zero', 'glued', 'next', 'after-crash']
    expect(active.filter(k => !restarted.has('s', k))).toEqual([])
    expect(readFileSync(file, 'utf8').trim().split('\n').every(line => !!JSON.parse(line))).toBe(true)
    noTemps()
  })

  it('a valid final row without LF survives the next append even if compaction fails', () => {
    const file = join(dir, PAID_STEPS_FILE)
    writeFileSync(file, '{"op":"add","s":"s","k":"prior"}')
    vi.mocked(renameSync).mockImplementationOnce(fail('EIO'))
    openPaidStepsFile(dir).add('s', 'new')
    const loaded = openPaidStepsFile(dir)
    expect(loaded.has('s', 'prior')).toBe(true)
    expect(loaded.has('s', 'new')).toBe(true)
    noTemps()
  })

  it('an unreadable journal prevents approval and a failed cancellation keeps the mark', () => {
    const file = join(dir, PAID_STEPS_FILE)
    mkdirSync(file)
    const locked = openPaidStepsFile(dir)
    expect(locked.has('s', 'new')).toBe(true)
    expect(() => locked.add('s', 'new')).toThrow('Could not persist paid step')
    const ledger = openPaidStepsFile(join(dir, 'writable'))
    ledger.add('s', 'kept')
    vi.mocked(fdatasyncSync).mockImplementationOnce(fail('EIO'))
    ledger.delete?.('s', 'kept')
    expect(ledger.has('s', 'kept')).toBe(true)
  })
})

describe('v0.6.0 · run log', () => {
  it('truncates exactly 1,549 trailing zero bytes and preserves redacted cross-account samples', async () => {
    const file = today()
    const prefix = Buffer.from((JSON.stringify({ k: 'line', acct: '保存历史', ep: 'alpha' }) + '\n').repeat(2_000))
    writeFileSync(file, Buffer.concat([prefix, Buffer.alloc(1_549)]))
    const session = 'private-session-123'
    let time = fixedTime
    const log = createRunLog({ dir, now: () => time, version: '0.6.0' })
    function finish(endpointId: string, route: string, stripped: number, aux = false) {
      const trace = log.request({ session, aux, model: 'https://private.example/prompt' })
      trace.leased({ endpointId, route, billing: 'subscription', receipt: () => ({ label: 'Bearer private-token' }) })
      trace.admitted(true)
      trace.finished({
        state: 'ok', usage: { inputTokens: 10, cacheReadTokens: 8, cacheWriteTokens: 2 },
        metrics: { stripped },
      })
      trace.finished({ state: 'ok', usage: { inputTokens: 999 } })
    }
    try {
      finish('alpha', 'primary', 0)
      time += 1_000
      finish('helper', 'secondary', 17, true)
      time += 2_000
      finish('beta', 'primary', 0)
      time += 4_000
      finish('gamma', 'secondary', 2)
      log.failure(session, 'HTTP_503', false, 'C:\\private\\prompt')
    } finally { await log.dispose() }
    const result = readFileSync(file)
    expect(result.subarray(0, prefix.length).equals(prefix)).toBe(true)
    expect(result.includes(0)).toBe(false)
    const tail = result.subarray(prefix.length).toString('utf8')
    expect(tail).not.toMatch(/private|prompt|Bearer|https:|session-123/)
    const rows = tail.trimEnd().split('\n').map(line => JSON.parse(line))
    expect(rows[0]).toMatchObject({ k: 'start', v: '0.6.0' })
    const req = rows.filter(r => r.k === 'req')
    expect(req).toHaveLength(4)
    expect(req[1]).not.toHaveProperty('prevEp')
    expect(req[2]).toMatchObject({
      s: sessionTag(session), ep: 'beta', prevEp: 'alpha', prevIn: 20, prevGapS: 3, sameRoute: 1, stripped: 0,
      m: '[redacted]', acct: '[redacted]',
    })
    expect(req[3]).toMatchObject({ prevEp: 'beta', prevIn: 20, prevGapS: 4, sameRoute: 0, stripped: 2 })
  })

  it('keeps an unterminated complete row and discards only the torn fragment after the NULs', async () => {
    writeFileSync(today(), '{"k":"prior"}' + '\0'.repeat(1_549) + '{"k":"to')
    const log = createRunLog({ dir, now: () => fixedTime })
    await log.dispose()
    const rows = readFileSync(today(), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    expect(rows.map(r => r.k)).toEqual(['prior', 'start', 'stop'])
  })

  it('retries a busy repair and will not prune or append when a historical size check is busy', async () => {
    const history = join(dir, 'run-2026-12-20.jsonl')
    const original = '{"k":"history"}\n'
    writeFileSync(history, original)
    const heal = vi.fn(async (_file: string) => {}).mockRejectedValueOnce(Object.assign(Error('busy'), { code: 'EBUSY' }))
    const unlink = vi.fn(async (_file: string) => {})
    let busy = true
    const fs: RunLogFs = {
      mkdir: path => mkdir(path, { recursive: true }), readdir: path => readdir(path), unlink, heal,
      size: async path => {
        if (path === history && busy) { busy = false; throw Object.assign(Error('busy'), { code: 'EBUSY' }) }
        return (await stat(path)).size
      },
      append: (path, data) => appendFile(path, data),
    }
    const log = createRunLog({ dir, now: () => fixedTime, fs })
    try {
      await log.flush()
      expect(busy).toBe(true)
      log.command('pick')
      await log.flush()
      expect(busy).toBe(false)
      expect(heal).toHaveBeenCalledTimes(2)
      expect(readdirSync(dir)).toEqual(['run-2026-12-20.jsonl'])
    } finally { await log.dispose() }
    expect(unlink).not.toHaveBeenCalled()
    expect(readFileSync(history, 'utf8')).toBe(original)
    expect(readFileSync(today(), 'utf8')).toContain('"k":"stop"')
  })
})
