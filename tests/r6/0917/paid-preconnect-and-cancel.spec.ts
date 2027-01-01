/** R6: Fail-closed paid billing boundary for all statusless transport failures (including
 * ECONNREFUSED/ENOTFOUND, preserving pay-free.spec.ts invariant) and bounded tokenized conditional
 * deferred cancellation when an outright HTTP refusal (e.g. 429) hits SQLite lock contention. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { LlmFailure, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PAID_STEPS_FILE,
  openPaidStepsFile,
  paidStepState,
  reservePaidStepWithToken,
  tryCancelPaidStep,
} from '../../../subscription/paid-steps.ts'
import {
  MAX_PENDING_CANCELS,
  PENDING_CANCEL_TTL_MS,
  flushPendingCancel,
  queuePendingCancel,
} from '../../../subscription/paid-cancel.ts'
import * as paidCancel from '../../../subscription/paid-cancel.ts'
import { DEFAULT_REGISTRY } from '../../../subscription/channels.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveLease, type LiveRouting } from '../../../subscription/contracts.ts'
import type { PendingCancel } from '../../../subscription/live-state.ts'
import { notTaken } from '../../../subscription/send.ts'
import { installLiveAdapter } from '../../../subscription/step.ts'
import { MIN, SEC, world, type World } from '../service/seat-decision-rig.ts'

const worlds: World[] = []
const dbs: DatabaseSync[] = []
const dirs: string[] = []
const origExec = DatabaseSync.prototype.exec

afterEach(async () => {
  DatabaseSync.prototype.exec = origExec
  vi.restoreAllMocks()
  for (const db of dbs.splice(0)) db.close()
  for (const w of worlds.splice(0)) await w.close()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 })
})

const journalDir = (w: World) => join(w.home, 'state', 'smart-flash-subscriptions')
const journalFile = (w: World) => join(journalDir(w), PAID_STEPS_FILE)

describe('R6-T1..T4: statusless transport failures (incl. ECONNREFUSED/ENOTFOUND) always fail closed', () => {
  it('notTaken only accepts outright HTTP refusals without billed usage, never statusless transport errors', () => {
    expect(notTaken({ code: 'TRANSPORT', message: 'connect ECONNREFUSED 127.0.0.1:7890' })).toBe(false)
    expect(notTaken({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:7890' })).toBe(false)
    expect(notTaken({ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND api.deepseek.com' })).toBe(false)
    expect(notTaken({ code: 'HTTP_ERROR', status: 500, message: 'dial tcp ... ECONNREFUSED' })).toBe(false)
    expect(notTaken({ code: 'HTTP_ERROR', status: 502, message: 'Bad Gateway: ECONNREFUSED' })).toBe(false)
    // Outright HTTP refusals (401/402/403/404/410/429/503/529) without usage are still notTaken.
    for (const status of [401, 402, 403, 404, 410, 429, 503, 529]) {
      expect(notTaken({ code: 'HTTP_ERROR', status, message: `HTTP ${status}` })).toBe(true)
    }
  })

  it.each([false, true])('thrown ECONNREFUSED error from stream iterator still keeps paid mark fail-closed (login=%s)', async login => {
    const w = await world({ lines: { pay: 1 }, login })
    worlds.push(w)
    await w.pick('chat', 'official')
    w.wire.serve = post => (async function* (): AsyncGenerator<StreamChunk> {
      post.open = false
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:7890'), { code: 'ECONNREFUSED' })
    })()

    const first = await w.say('chat', 'thrown-econnrefused')
    await w.pass(3 * MIN)
    await first.done
    expect(w.paid('chat')).toBe(1)
    expect(paidStepState(openPaidStepsFile(journalDir(w)), 'chat', 'thrown-econnrefused')).toBe('marked')

    // Redo must never auto-charge a second time.
    const redo = await w.redo('chat')
    await w.pass(5 * SEC)
    await redo.done
    expect(w.paid('chat')).toBe(1)
    expect(redo.end).toBe('error')
    expect(redo.code).toBe('STREAM_CLOSED')
    expect(redo.text ?? '').toMatch(/已经用过官方余额/)
    expect(await w.afterStop()).toEqual([])
  })

  const failClosedCases: ReadonlyArray<{
    readonly id: string
    readonly failure: LlmFailure
    readonly preChunks?: readonly StreamChunk[]
  }> = [
    { id: 'T1a: ECONNREFUSED (TRANSPORT)', failure: { code: 'TRANSPORT', message: 'connect ECONNREFUSED 127.0.0.1:7890' } },
    { id: 'T1b: ECONNREFUSED (direct code)', failure: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED ::1:443' } },
    { id: 'T2a: ENOTFOUND (TRANSPORT)', failure: { code: 'TRANSPORT', message: 'getaddrinfo ENOTFOUND api.deepseek.com' } },
    { id: 'T2b: ENOTFOUND (direct code)', failure: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND api.deepseek.com' } },
    { id: 'C-1a: ETIMEDOUT', failure: { code: 'TRANSPORT', message: 'connect ETIMEDOUT 1.2.3.4:443' } },
    { id: 'C-1b: UND_ERR_CONNECT_TIMEOUT', failure: { code: 'TRANSPORT', message: 'fetch failed: UND_ERR_CONNECT_TIMEOUT' } },
    { id: 'C-2a: UND_ERR_HEADERS_TIMEOUT', failure: { code: 'TIMEOUT', message: 'UND_ERR_HEADERS_TIMEOUT' } },
    { id: 'C-2b: UND_ERR_BODY_TIMEOUT', failure: { code: 'TRANSPORT', message: 'UND_ERR_BODY_TIMEOUT' } },
    { id: 'C-2c: TIMEOUT', failure: { code: 'TIMEOUT', message: 'request timed out ECONNREFUSED' } },
    { id: 'C-3a: ECONNRESET', failure: { code: 'TRANSPORT', message: 'read ECONNRESET' } },
    { id: 'C-3b: EPIPE', failure: { code: 'TRANSPORT', message: 'write EPIPE' } },
    { id: 'C-3c: UND_ERR_SOCKET / hang up', failure: { code: 'TRANSPORT', message: 'UND_ERR_SOCKET: socket hang up' } },
    { id: 'C-3d: STREAM_CLOSED', failure: { code: 'STREAM_CLOSED', message: 'STREAM_CLOSED ECONNREFUSED' } },
    { id: 'C-4a: EAI_AGAIN', failure: { code: 'TRANSPORT', message: 'getaddrinfo EAI_AGAIN api.deepseek.com' } },
    { id: 'C-4b: ENETUNREACH', failure: { code: 'TRANSPORT', message: 'connect ENETUNREACH 1.2.3.4:443' } },
    { id: 'C-4c: EHOSTUNREACH', failure: { code: 'TRANSPORT', message: 'connect EHOSTUNREACH 1.2.3.4:443' } },
    { id: 'C-5a: CERT_HAS_EXPIRED', failure: { code: 'TRANSPORT', message: 'CERT_HAS_EXPIRED (ECONNREFUSED)' } },
    { id: 'C-5b: ERR_TLS_CERT_ALTNAME_INVALID', failure: { code: 'TRANSPORT', message: 'ERR_TLS_CERT_ALTNAME_INVALID ECONNREFUSED' } },
    { id: 'C-5c: SELF_SIGNED_CERT_IN_CHAIN', failure: { code: 'TRANSPORT', message: 'SELF_SIGNED_CERT_IN_CHAIN ECONNREFUSED' } },
    { id: 'C-6a: HTTP 500 with ECONNREFUSED body', failure: { code: 'HTTP_ERROR', status: 500, message: 'dial tcp 10.0.0.1:443: connect: ECONNREFUSED' } },
    { id: 'C-6b: HTTP 502 with ECONNREFUSED body', failure: { code: 'HTTP_ERROR', status: 502, message: 'Bad Gateway: dial tcp 10.0.0.1:443: ECONNREFUSED' } },
    { id: 'C-6c: HTTP 504 with ECONNREFUSED body', failure: { code: 'HTTP_ERROR', status: 504, message: 'Gateway Timeout: ECONNREFUSED' } },
    { id: 'C-7: Proxy tunnel failed with ECONNREFUSED', failure: { code: 'TRANSPORT', message: 'Proxy tunnel failed: ECONNREFUSED 127.0.0.1:8080' } },
    { id: 'C-8a: Happy Eyeballs AggregateError ECONNREFUSED+ETIMEDOUT', failure: { code: 'TRANSPORT', message: 'AggregateError: connect ECONNREFUSED ::1:443; connect ETIMEDOUT 1.2.3.4:443' } },
    { id: 'C-8b: Happy Eyeballs AggregateError (ECONNREFUSED)', failure: { code: 'TRANSPORT', message: 'Connection error.: AggregateError (ECONNREFUSED)' } },
    {
      id: 'C-9a: zero-token usage received before ECONNREFUSED',
      preChunks: [{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } } as StreamChunk],
      failure: { code: 'TRANSPORT', message: 'connect ECONNREFUSED 127.0.0.1:7890' },
    },
    {
      id: 'C-9b: empty block-start shell received before ECONNREFUSED',
      preChunks: [{ type: 'block-start', index: 0, blockType: 'text' } as StreamChunk],
      failure: { code: 'TRANSPORT', message: 'connect ECONNREFUSED 127.0.0.1:7890' },
    },
    {
      id: 'C-9c: empty text-delta chunk received before ECONNREFUSED',
      preChunks: [{ type: 'text-delta', index: 0, text: '' } as StreamChunk],
      failure: { code: 'TRANSPORT', message: 'connect ECONNREFUSED 127.0.0.1:7890' },
    },
    {
      id: 'C-10: requestId present with missing status and ECONNREFUSED text',
      failure: { code: 'TRANSPORT', requestId: 'req_TEST_ONLY_001' as LlmFailure['requestId'], message: 'connect ECONNREFUSED 127.0.0.1:7890' },
    },
  ]

  it.each(failClosedCases)('keeps paid mark and refuses second charge for $id', async ({ failure, preChunks }) => {
    const w = await world({ lines: { pay: 1 } })
    worlds.push(w)
    await w.pick('chat', 'official')
    w.wire.serve = post => (async function* (): AsyncGenerator<StreamChunk> {
      for (const c of preChunks ?? []) yield c
      post.open = false
      yield { type: 'finish', reason: { kind: 'error', failure } }
    })()

    const first = await w.say('chat', 'guarded-step')
    await w.pass(3 * MIN)
    await first.done
    expect(w.paid('chat')).toBe(1)
    expect(paidStepState(openPaidStepsFile(journalDir(w)), 'chat', 'guarded-step')).toBe('marked')

    // Redo must NEVER auto-charge a second time.
    const redo = await w.redo('chat')
    await w.pass(5 * SEC)
    await redo.done
    expect(w.paid('chat')).toBe(1)
    expect(redo.end).toBe('error')
    expect(redo.code).toBe('STREAM_CLOSED')
    expect(redo.text ?? '').toMatch(/已经用过官方余额/)
    expect(await w.afterStop()).toEqual([])
  })
})

describe('R6-T5..T8: tokenized conditional deferred cancel under lock contention & failure boundaries', () => {
  it('R6-T5: 429 cancel encountering 400ms SQLite lock retries asynchronously, clears mark, and auto-retries pay', async () => {
    const w = await world({ lines: { pay: 1 } })
    worlds.push(w)
    await w.pick('a', 'official')
    const job = await w.say('a', 'step-429-short')
    expect(w.paid('a')).toBe(1)

    // Another window grabs EXCLUSIVE lock for 400ms right as 429 arrives.
    const peer = new DatabaseSync(journalFile(w) + '.lock')
    dbs.push(peer)
    peer.exec('BEGIN EXCLUSIVE')
    setTimeout(() => peer.exec('COMMIT'), 400)

    await w.last('a').refuse(429, { after: 2 })
    // During lock hold (<400ms), mark is still present on disk.
    await w.pass(200)
    expect(w.paid('a')).toBe(1)

    // Lock releases at 400ms -> async backoff finishes cancel -> 429 retries at ~2s.
    await w.pass(3 * SEC)
    expect(w.paid('a')).toBe(2)
    expect(w.log('a')).toEqual(['a→pay@0 付费', 'a→pay@2 付费'])
    await w.last('a').ok()
    await job.done
    expect(job.end).toBe('stop')
    expect(paidStepState(openPaidStepsFile(journalDir(w)), 'a', 'step-429-short')).toBe('marked')
    expect(await w.afterStop()).toEqual([])
  })

  it('R6-T6: 429 cancel exceeding 620ms lock window exits with PAYMENT_RECORD_BUSY, keeps disk mark, and flushes on redo', async () => {
    const w = await world({ lines: { pay: 1 } })
    worlds.push(w)
    await w.pick('chat', 'official')
    const first = await w.say('chat', 'step-429-long')
    expect(w.paid('chat')).toBe(1)

    const peer = new DatabaseSync(journalFile(w) + '.lock')
    dbs.push(peer)
    peer.exec('BEGIN EXCLUSIVE')
    setTimeout(() => peer.exec('COMMIT'), 2_000)

    await w.last('chat').refuse(429, { after: 2 })
    await w.pass(1_500)
    await first.done

    // Exited conservatively as busy (NOT STREAM_CLOSED / already-charged), zero extra sends.
    expect(first.end).toBe('error')
    expect(first.code).not.toBe('STREAM_CLOSED')
    expect(first.text ?? '').toMatch(/付款记录正忙/)
    expect(first.text ?? '').not.toMatch(/已经用过官方余额|可能再扣费/)
    expect(w.paid('chat')).toBe(1)

    // Wait past 2,000ms so peer releases lock. Mark is STILL on disk until redo flushes pendingCancels.
    await w.pass(1_000)
    expect(paidStepState(openPaidStepsFile(journalDir(w)), 'chat', 'step-429-long')).toBe('marked')
    expect(w.paid('chat')).toBe(1)

    // User clicks redo: pendingCancels flushes first, then official sends cleanly once and succeeds.
    const redo = await w.redo('chat')
    await w.pass(5 * SEC)
    expect(w.paid('chat')).toBe(2)
    await w.last('chat').ok()
    await redo.done
    expect(redo.end).toBe('stop')
    expect(paidStepState(openPaidStepsFile(journalDir(w)), 'chat', 'step-429-long')).toBe('marked')
    expect(await w.afterStop()).toEqual([])
  })

  it('R6-T7 (C-11): stale pendingCancel with expectedAt=t1 never deletes another window new mark at=t2', async () => {
    // 1. Direct unit check on tryCancelPaidStep token guard
    const d = mkdtempSync(join(tmpdir(), 'sf-r6-token-'))
    dirs.push(d)
    const ledger1 = openPaidStepsFile(d)
    const ledger2 = openPaidStepsFile(d)
    const r1 = reservePaidStepWithToken(ledger1, 'sess', 'step-c11')
    expect(r1.ok).toBe(true)
    if (!r1.ok) throw new Error('expected reserve ok')
    expect(typeof r1.at).toBe('number')

    // Clear t1 and let another window write t2 for the exact same step.
    expect(tryCancelPaidStep(ledger2, 'sess', 'step-c11', { expectedAt: r1.at })).toBe('done')
    const r2 = reservePaidStepWithToken(ledger2, 'sess', 'step-c11')
    expect(r2.ok).toBe(true)
    if (!r2.ok) throw new Error('expected reserve ok')
    expect(r2.at).not.toBe(r1.at)

    const beforeBytes = readFileSync(join(d, PAID_STEPS_FILE))
    // Stale cancel carrying expectedAt = r1.at must NOT touch r2!
    expect(tryCancelPaidStep(ledger1, 'sess', 'step-c11', { expectedAt: r1.at })).toBe('done')
    expect(readFileSync(join(d, PAID_STEPS_FILE))).toEqual(beforeBytes)
    expect(paidStepState(openPaidStepsFile(d), 'sess', 'step-c11')).toBe('marked')

    // 2. End-to-end world() test: 429 queues pendingCancel(t1), peer replaces with t2, redo must NOT double-pay!
    const w = await world({ lines: { pay: 1 } })
    worlds.push(w)
    await w.pick('chat', 'official')
    const first = await w.say('chat', 'step-c11-e2e')
    expect(w.paid('chat')).toBe(1)

    const peer = new DatabaseSync(journalFile(w) + '.lock')
    dbs.push(peer)
    peer.exec('BEGIN EXCLUSIVE')
    await w.last('chat').refuse(429, { after: 2 })
    await w.pass(1_000)
    await first.done
    expect(first.text ?? '').toMatch(/付款记录正忙/)

    // Release lock; another window clears old t1 and commits a fresh payment t2.
    peer.exec('COMMIT')
    const otherWindow = openPaidStepsFile(journalDir(w))
    expect(tryCancelPaidStep(otherWindow, 'chat', 'step-c11-e2e')).toBe('done')
    const peerPaid = reservePaidStepWithToken(otherWindow, 'chat', 'step-c11-e2e')
    expect(peerPaid.ok).toBe(true)
    const afterPeerBytes = readFileSync(journalFile(w))

    // User clicks redo: pendingCancel(t1) sees t2 !== t1, refuses to delete t2, and redo does NOT send again!
    const redo = await w.redo('chat')
    await w.pass(5 * SEC)
    await redo.done
    expect(w.paid('chat')).toBe(1)
    expect(readFileSync(journalFile(w))).toEqual(afterPeerBytes)
    expect(paidStepState(openPaidStepsFile(journalDir(w)), 'chat', 'step-c11-e2e')).toBe('marked')
    expect(redo.end).toBe('error')
    expect(redo.code).toBe('STREAM_CLOSED')
    expect(await w.afterStop()).toEqual([])
  })

  it('R6-T8 (C-12 + bounds + TTL + unload): non-busy cancel fails cleanly without queuing, queue is bounded & expires, unload clears it', async () => {
    // 1. C-12: corrupted / unknown journal returns 'failed' (never 'busy') and leaves bytes intact.
    const d = mkdtempSync(join(tmpdir(), 'sf-r6-c12-'))
    dirs.push(d)
    const ledger = openPaidStepsFile(d)
    const r = reservePaidStepWithToken(ledger, 's', 'k')
    expect(r.ok).toBe(true)
    if (!r.ok) throw new Error('expected reserve ok')
    const jFile = join(d, PAID_STEPS_FILE)
    writeFileSync(jFile, '{"op":"future_v9","s":"s","k":"k"}\n')
    const corruptBytes = readFileSync(jFile)
    expect(tryCancelPaidStep(ledger, 's', 'k', { expectedAt: r.at, noWait: true })).toBe('failed')
    expect(readFileSync(jFile)).toEqual(corruptBytes)

    // 2. C-12: non-busy SQLite error (errcode 13 = SQLITE_FULL) returns 'failed' (never 'busy').
    const d2 = mkdtempSync(join(tmpdir(), 'sf-r6-full-'))
    dirs.push(d2)
    const ledger2 = openPaidStepsFile(d2)
    const r2 = reservePaidStepWithToken(ledger2, 's', 'k')
    expect(r2.ok).toBe(true)
    if (!r2.ok) throw new Error('expected reserve ok')
    DatabaseSync.prototype.exec = function (sql: string) {
      if (sql.includes('BEGIN EXCLUSIVE')) throw Object.assign(new Error('disk full'), { errcode: 13 })
      return origExec.call(this, sql)
    }
    expect(tryCancelPaidStep(ledger2, 's', 'k', { expectedAt: r2.at, noWait: true })).toBe('failed')
    DatabaseSync.prototype.exec = origExec
    expect(paidStepState(openPaidStepsFile(d2), 's', 'k')).toBe('marked')

    // 3. PendingCancel map bound (MAX_PENDING_CANCELS = 64) and TTL (30_000 ms).
    expect(MAX_PENDING_CANCELS).toBe(64)
    expect(PENDING_CANCEL_TTL_MS).toBe(30_000)
    const pending = new Map<string, PendingCancel>()
    const t0 = 1_000_000
    for (let i = 0; i < 70; i++) queuePendingCancel(pending, 'sess', `step-${i}`, t0 + i, t0)
    expect(pending.size).toBe(64)
    expect(pending.has('sess\u0000step-0')).toBe(false)
    expect(pending.has('sess\u0000step-69')).toBe(true)

    // Expired entry is dropped without touching disk.
    const d3 = mkdtempSync(join(tmpdir(), 'sf-r6-ttl-'))
    dirs.push(d3)
    const ledger3 = openPaidStepsFile(d3)
    const r3 = reservePaidStepWithToken(ledger3, 'ttl-s', 'ttl-k')
    expect(r3.ok).toBe(true)
    if (!r3.ok) throw new Error('expected reserve ok')
    const ttlMap = new Map<string, PendingCancel>()
    queuePendingCancel(ttlMap, 'ttl-s', 'ttl-k', r3.at, Date.now() - PENDING_CANCEL_TTL_MS - 1)
    const res = await flushPendingCancel(ledger3, ttlMap, 'ttl-s', 'ttl-k', new AbortController().signal, 0)
    expect(res).toBe('failed')
    expect(ttlMap.size).toBe(0)
    expect(paidStepState(openPaidStepsFile(d3), 'ttl-s', 'ttl-k')).toBe('marked')

    // 4. Unload during busy cancel clears pendingCancels cleanly with zero leaked timers.
    const w = await world({ lines: { pay: 1 } })
    worlds.push(w)
    await w.pick('chat', 'official')
    const job = await w.say('chat', 'unload-step')
    const peer = new DatabaseSync(journalFile(w) + '.lock')
    dbs.push(peer)
    peer.exec('BEGIN EXCLUSIVE')
    await w.last('chat').refuse(429, { after: 2 })
    await w.pass(100)
    await w.unload()
    peer.exec('COMMIT')
    await job.done
    expect(w.paid('chat')).toBe(1)
    expect(paidStepState(openPaidStepsFile(journalDir(w)), 'chat', 'unload-step')).toBe('marked')
  })

  it('R6-T9: zero-contention serve() inserts no extra microtask yields before acquire or after synchronous 429 cancel, while busy still backs off', async () => {
    // 1. Direct installLiveAdapter microtask-order proof covering Sites 1, 2, and 3.
    const d = mkdtempSync(join(tmpdir(), 'sf-r6-mt-'))
    dirs.push(d)
    const ledger = openPaidStepsFile(d)
    const events: string[] = []
    let acquireCalls = 0
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const cleanups: Array<() => void> = []
    const waterfall = (name: string, args: unknown[], last: () => unknown): unknown => {
      const chain = listeners.get(name) ?? []
      const run = (i: number): unknown => i < chain.length ? chain[i]!(...args, () => run(i + 1)) : last()
      return run(0)
    }
    const ctx = {
      logger: { warn() {}, info() {}, error() {}, debug() {} },
      on(name: string, fn: (...args: unknown[]) => unknown, opts?: { prepend?: boolean }) {
        const list = listeners.get(name) ?? []
        listeners.set(name, opts?.prepend ? [fn, ...list] : [...list, fn])
        return () => {}
      },
      effect(fn: () => () => void) { cleanups.push(fn()) },
      get: () => undefined,
      llm: {
        registerAdapter() {},
        prepareCall: async (config: Record<string, unknown>) => ({
          config, adapterDefaults: {}, context: { contextWindow: 1_000_000 }, inputModalities: ['text'],
          stream: (req: { provider: string; model: string; sessionId: string }) => waterfall('llm/stream', [req], () => (async function* (): AsyncGenerator<StreamChunk> {
            waterfall('llm-pi-ai/request-headers', [{ provider: req.provider, model: req.model, baseURL: 'https://api.deepseek.com', sessionId: req.sessionId }, new Headers()], () => new Headers())
            if (acquireCalls === 1) {
              yield { type: 'finish', reason: { kind: 'error', failure: { code: 'HTTP_ERROR', status: 429, message: '429 rate limited' } } }
              return
            }
            yield { type: 'text-delta', index: 0, text: 'ok' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()),
        }),
      },
    }
    const router: LiveRouting = {
      acquire() {
        const n = ++acquireCalls
        events.push(`acquire#${n}`)
        const lease: LiveLease = {
          endpointId: 'deepseek-api-1', provider: 'deepseek', model: 'deepseek-flash',
          route: 'deepseek-api', baseURL: 'https://api.deepseek.com', billing: 'payg', paidApproved: true,
          admit: () => true, finish() {},
        }
        return Promise.resolve(lease)
      },
    }
    const origTryCancel = paidCancel.tryCancelNotTakenNow
    vi.spyOn(paidCancel, 'tryCancelNotTakenNow').mockImplementation((...args) => {
      events.push('sync-cancel')
      queueMicrotask(() => events.push('after-cancel-microtask'))
      return origTryCancel(...args)
    })
    const flushAsyncSpy = vi.spyOn(paidCancel, 'flushStepPendingCancel')
    const busySpy = vi.spyOn(paidCancel, 'finishBusyNotTakenCancel')

    installLiveAdapter(ctx as never, router, DEFAULT_REGISTRY, { paidSteps: ledger })
    try {
      const req = {
        provider: LIVE_PROVIDER, model: LIVE_MODEL, sessionId: 'mt-sess',
        messages: [{ role: 'user', id: 'mt-1', content: [{ type: 'text', text: 'hi' }] }],
      }
      const stream = waterfall('llm/stream', [req], () => { throw new Error('unhandled') }) as AsyncIterable<StreamChunk>
      const iter = stream[Symbol.asyncIterator]()
      // Sites 1 & 2: initial iter.next() must reach router.acquire synchronously before any microtask runs.
      queueMicrotask(() => events.push('after-start-microtask'))
      const firstPromise = iter.next()
      expect(events).toEqual(['acquire#1'])
      // Drain to completion (1st attempt gets 429 -> synchronous cancel -> 2nd acquire -> text-delta -> stop).
      const chunks: StreamChunk[] = []
      let cur = await firstPromise
      while (!cur.done) { chunks.push(cur.value); cur = await iter.next() }
      expect(chunks.some(c => c.type === 'finish' && c.reason.kind === 'stop')).toBe(true)
      // Sites 3 & 2: after synchronous 429 cancel, acquire#2 must fire BEFORE after-cancel-microtask!
      expect(events.indexOf('acquire#1')).toBeLessThan(events.indexOf('after-start-microtask'))
      expect(events.indexOf('sync-cancel')).toBeGreaterThan(-1)
      expect(events.indexOf('acquire#2')).toBeGreaterThan(events.indexOf('sync-cancel'))
      expect(events.indexOf('acquire#2')).toBeLessThan(events.indexOf('after-cancel-microtask'))
      expect(flushAsyncSpy).not.toHaveBeenCalled()
      expect(busySpy).not.toHaveBeenCalled()
    } finally {
      for (const stop of cleanups.splice(0)) stop()
    }

    // 2. End-to-end world(): zero-contention 429 stays synchronous, busy 429 takes async backoff and recovers.
    const w = await world({ lines: { pay: 1 } })
    worlds.push(w)
    await w.pick('mt', 'official')
    const job = await w.say('mt', 'zero-microtask-world')
    await w.last('mt').refuse(429, { after: 2 })
    expect(busySpy).not.toHaveBeenCalled()
    await w.pass(2 * SEC)
    const peer = new DatabaseSync(journalFile(w) + '.lock')
    dbs.push(peer)
    peer.exec('BEGIN EXCLUSIVE')
    setTimeout(() => peer.exec('COMMIT'), 300)
    await w.last('mt').refuse(429, { after: 2 })
    await w.pass(3 * SEC)
    expect(busySpy).toHaveBeenCalledOnce()
    expect(w.paid('mt')).toBe(3)
    await w.last('mt').ok()
    await job.done
    expect(job.end).toBe('stop')
    expect(await w.afterStop()).toEqual([])
  })
})
