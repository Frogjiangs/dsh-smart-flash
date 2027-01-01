/** The steps the official (paid) line may have charged for: the one record behind 「同一步官方最多收一次钱」.
 *
 * A step is named by its session and stepKey() (request.ts): DSH's redo of a step has the same key, the next step does not.
 * A step without a name ('': a compaction swallowed its messages) counts as marked once any step of its session is.
 * send-gate.ts writes a mark at the moment a paid send passes its header gate (before anything goes out) and reads it at the
 * same gate (a paid send of a marked step is refused) and in the step loop, step.ts (a marked step asks for subscriptions only).
 * Only one thing removes a mark: that very send came back certainly not taken (send.ts notTaken), so it cost nothing.
 *
 * Disk contract: UTF-8 JSONL, one { op: 'add' | 'delete', s: string, k: string, at: milliseconds } per line.
 * Older rows may use 'del' or omit at. Unrecognized complete rows block paid sends and stay on disk.
 * A disk-backed add must finish syncing before send-gate can approve the request. A failed cancellation
 * leaves the mark in place. Only memory-only scopes evict old steps without a cancellation. */
import { statSync, type BigIntStats } from 'node:fs'
import { join } from 'node:path'
import { withJournalLock } from './files.ts'
import {
  buildMarkHasher, checkpointBusy, commitCheckpointDigest, feedMark, finishMarkHasher,
  inspectCheckpoint, readCheckpoint, sameCheckpoint,
  type Checkpoint, type CheckpointAccess, type Marks, type PendingRead,
} from './paid-checkpoint.ts'
import {
  appendDurable, buildCacheFromBuffer, cleanInheritedCancel, compactJournal, decSession, incSession,
  journalStamp, journalStampFromStat, loadFullCache, markedIn, prepareTailSync, readJournalBuffer,
  reserveInherited, sameFileIdentity, stepRecordId, toFileIdentity,
  type InheritedRecord, type LedgerCache, type UndoAddSnapshot,
} from './paid-journal-cache.ts'
import { canonicalizePaidScope } from './posix-perms.mjs'

const MEMORY_MAX = 1_024
const COMPACT_EVERY = 4_096
const COMPACT_RETRY_MS = 30_000
const SHARED = Symbol.for('smart-flash/paid-steps/1')
export const PAID_STEPS_FILE = 'paid-steps.jsonl'

export type PaidStepState = 'clear' | 'marked' | 'unknown'
export type CancelOutcome = 'done' | 'busy' | 'failed'
export interface CancelOptions {
  readonly expectedAt?: number
  readonly noWait?: boolean
}
export type ReserveOutcome = { readonly ok: true; readonly at?: number } | { readonly ok: false }

export interface PaidSteps {
  /** True also blocks an unreadable journal. Use paidStepState to explain why. */
  has(sessionId: string, step: string): boolean
  add(sessionId: string, step: string, noWait?: boolean): void
  delete?(sessionId: string, step: string): void
}

// Keep the shared has/add/delete interface intact across adapter versions. This diagnostic lives
// only as long as its ledger. It exposes neither the journal path nor any other session's records.
type ReadMark = (session: string, step: string, access?: CheckpointAccess) => PaidStepState
type LedgerControl = {
  clearLastAdded(): void
  takeLastAdded(session: string, step: string): number | undefined
  cancel(session: string, step: string, opts?: CancelOptions): CancelOutcome
}
const readers = new WeakMap<PaidSteps, ReadMark>()
// A second copy of this adapter can reuse a transactional writer. Older objects
// have the same public shape but may not lock or even refresh their in-memory set.
const TRANSACTIONAL = Symbol.for('smart-flash/paid-steps/transactional/1')
const CONTROL = Symbol.for('smart-flash/paid-steps/control/1')
const registry = globalThis as {
  [TRANSACTIONAL]?: WeakMap<PaidSteps, ReadMark>
  [CONTROL]?: WeakMap<PaidSteps, LedgerControl>
}
const transactional = (registry[TRANSACTIONAL] ??= new WeakMap<PaidSteps, ReadMark>())
const controls = (registry[CONTROL] ??= new WeakMap<PaidSteps, LedgerControl>())
const inherited = new WeakMap<PaidSteps, InheritedRecord<PaidSteps>>()

/** Unknown never grants permission to send. A failure to read is not proof of an earlier payment. */
export function paidStepState(ledger: PaidSteps, sessionId: string, step: string): PaidStepState {
  try {
    const read = readers.get(ledger)
    return read ? read(sessionId, step) : ledger.has(sessionId, step) ? 'marked' : 'clear'
  } catch { return 'unknown' }
}

/** A busy SQLite writer can release its lock without a user action. Never retry a
 * failed integrity check, an unreadable file, or a provider request. */
export function probePaidStep(ledger: PaidSteps, sessionId: string, step: string, access: 'probe' | 'reserve' = 'probe'): PaidStepState | 'busy' {
  const read = readers.get(ledger)
  if (!read) return paidStepState(ledger, sessionId, step)
  try { return read(sessionId, step, access) }
  catch (error) { return checkpointBusy(error) ? 'busy' : 'unknown' }
}

/** Reserve a paid step and return the exact monotonic timestamp token written (for conditional cancel). */
export function reservePaidStepWithToken(ledger: PaidSteps, sessionId: string, step: string, noWait = false): ReserveOutcome {
  const previous = inherited.get(ledger)
  if (previous) return reserveInherited(previous, ledger, paidStepState(ledger, sessionId, step) === 'clear', sessionId, step, noWait)
  const ctl = controls.get(ledger)
  ctl?.clearLastAdded()
  if (noWait && readers.has(ledger)) ledger.add(sessionId, step, true)
  else ledger.add(sessionId, step)
  return { ok: true, at: ctl?.takeLastAdded(sessionId, step) }
}

export function reservePaidStep(ledger: PaidSteps, sessionId: string, step: string, noWait = false): boolean {
  return reservePaidStepWithToken(ledger, sessionId, step, noWait).ok
}

/** Conditionally cancel a paid step and distinguish lock contention ('busy') from permanent errors ('failed'). */
export function tryCancelPaidStep(ledger: PaidSteps, sessionId: string, step: string, opts?: CancelOptions): CancelOutcome {
  const previous = inherited.get(ledger)
  const writer = previous?.disk ?? ledger
  const ctl = controls.get(writer)
  let outcome: CancelOutcome
  if (ctl) {
    outcome = ctl.cancel(sessionId, step, opts)
  } else {
    try { writer.delete?.(sessionId, step); outcome = 'done' } catch { outcome = 'failed' }
  }
  if (outcome !== 'done') return outcome
  if (!previous || !ledger.delete || paidStepState(writer, sessionId, step) !== 'clear' || !ledger.has(sessionId, step)) return 'done'
  cleanInheritedCancel(previous, ledger, sessionId, step)
  return 'done'
}

/** Commit the cancellation first. Some early adapters only read the file on startup.
 * Refresh their memory only if no peer has claimed the step in the meantime. */
export function cancelPaidStep(ledger: PaidSteps, sessionId: string, step: string): void {
  tryCancelPaidStep(ledger, sessionId, step)
}

function fresh(journal?: string): PaidSteps {
  const memMarks: Marks = new Map()
  const memSessions = new Map<string, number>()
  let cache: LedgerCache | undefined
  let lastCheckpoint: Checkpoint | undefined
  let lastMarkAt = 0
  let retryAt = 0
  let lastAdded: { key: string; at: number } | undefined
  const pending: PendingRead = {}

  function warmOutsideLock(noWait: boolean): void {
    if (!journal || cache !== undefined) return
    try {
      const current = journalStamp(journal)
      const check = inspectCheckpoint(journal, noWait ? 'probe' : 'read') ?? lastCheckpoint
      const fileStat = statSync(journal, { bigint: true, throwIfNoEntry: false })
      const loaded = loadFullCache(journal, fileStat, check, current)
      if (!loaded || journalStamp(journal) !== current) return
      cache = loaded
      if (check) lastCheckpoint = check
    } catch { /* Lock acquisition below authorizes the write. */ }
  }

  function syncLocked(fileStat: BigIntStats | undefined, check: Checkpoint | undefined): LedgerCache | undefined {
    if (!journal) return undefined
    const lockFile = journal + '.lock'
    if (cache && sameFileIdentity(fileStat, cache.fileId) && sameCheckpoint(check, cache.checkpoint)) return cache
    if (cache) {
      const plan = prepareTailSync(journal, cache, fileStat, check)
      if (plan) {
        plan.commit(journalStampFromStat(fileStat, lockFile))
        if (check) lastCheckpoint = check
        return cache
      }
    }
    const loaded = loadFullCache(journal, fileStat, check, journalStampFromStat(fileStat, lockFile))
    cache = loaded
    if (loaded && check) lastCheckpoint = check
    return loaded
  }

  function nextAddTimestamp(maxSeenAt: number): number {
    const safeMax = Number.isSafeInteger(maxSeenAt) && maxSeenAt < Number.MAX_SAFE_INTEGER ? maxSeenAt : 0
    return Math.max(Date.now(), lastMarkAt + 1, safeMax + 1)
  }

  function record(
    op: 'add' | 'delete',
    s: string,
    k: string,
    opts?: { noWait?: boolean; expectedAt?: number; claimBusy?: boolean },
  ): CancelOutcome {
    const key = stepRecordId(s, k)
    const noWait = opts?.noWait === true
    if (!journal) {
      if (op === 'delete') {
        if (opts?.expectedAt !== undefined && memMarks.get(key) !== opts.expectedAt) return 'done'
        if (memMarks.delete(key)) decSession(memSessions, s)
        return 'done'
      }
      const at = nextAddTimestamp(0)
      lastMarkAt = at
      if (!memMarks.has(key)) incSession(memSessions, s)
      memMarks.set(key, at)
      if (memMarks.size > MEMORY_MAX) {
        const oldest = memMarks.keys().next().value!
        memMarks.delete(oldest)
        decSession(memSessions, oldest.slice(0, oldest.indexOf('\0')))
      }
      lastAdded = { key, at }
      return 'done'
    }
    if (s.includes('\0') || k.includes('\0')) return 'failed'
    if (pending.lock && state(s, k) === 'unknown') return 'failed'

    // Cold pre-warm once outside the exclusive lock; warm steady-state skips disk reads entirely.
    if (cache === undefined) warmOutsideLock(noWait)

    let due = false
    let writtenAt = 0
    let noopDone = false
    const lockMode = op === 'add' ? (noWait ? 'claim' : 'exclusive') : (opts?.claimBusy ? 'claim' : 'exclusive')
    let saved: boolean
    try {
      saved = withJournalLock(journal, db => {
        const check = readCheckpoint(db) ?? lastCheckpoint
        const fileStat = statSync(journal, { bigint: true, throwIfNoEntry: false })
        const cur = syncLocked(fileStat, check)
        if (!cur) return false

        if (op === 'add') {
          if (markedIn(cur.marks, cur.sessionCounts, s, k)) return false
        } else if (!cur.marks.has(key) || (opts?.expectedAt !== undefined && cur.marks.get(key) !== opts.expectedAt)) {
          noopDone = true
          return true
        }

        const at = op === 'add' ? nextAddTimestamp(cur.maxAt) : Date.now()
        const nextOps = cur.ops + 1
        let nextHasher = cur.hasher
        let nextUndo: UndoAddSnapshot | undefined
        let nextActive = cur.marks.size
        if (op === 'add') {
          const prevHasher = cur.hasher.copy()
          nextHasher = cur.hasher.copy()
          feedMark(nextHasher, key)
          nextUndo = { key, prevHasher }
          nextActive = cur.marks.size + 1
        } else {
          nextHasher = cur.undoAdd?.key === key ? cur.undoAdd.prevHasher.copy() : buildMarkHasher(cur.marks, key)
          nextUndo = undefined
          nextActive = cur.marks.size - 1
        }
        const nextDigest = finishMarkHasher(nextHasher)
        const row = JSON.stringify({ op, s, k, at })
        const written = (cur.dirty ? '\n' : '') + row + '\n'

        try { appendDurable(journal, written) } catch {
          // A rejected sync can still leave a complete delete visible to the next reader.
          // Restore the charge under the same lock. Never truncate a possibly shared journal.
          if (op === 'delete') {
            const keep = JSON.stringify({ op: 'add', s, k, at: cur.marks.get(key) })
            try { appendDurable(journal, '\n' + keep + '\n') } catch {}
          }
          cache = undefined
          return false
        }

        // Commit the cancellation before any compaction can remove its evidence.
        let committed: Checkpoint
        try {
          committed = commitCheckpointDigest(db, nextOps, nextActive, nextDigest)
        } catch (err) {
          cache = undefined
          throw err
        }

        // Copy-on-Commit: only mutate in-memory cache after both JSONL sync and SQLite COMMIT succeed.
        if (op === 'add') {
          lastMarkAt = at
          cur.marks.set(key, at)
          incSession(cur.sessionCounts, s)
          lastAdded = { key, at }
        } else {
          cur.marks.delete(key)
          decSession(cur.sessionCounts, s)
        }
        cur.ops = nextOps
        if (at > cur.maxAt) cur.maxAt = at
        cur.hasher = nextHasher
        cur.undoAdd = nextUndo
        cur.checkpoint = committed
        lastCheckpoint = committed
        writtenAt = at
        due = (cur.dirty || nextOps - cur.marks.size >= COMPACT_EVERY) && at >= retryAt

        const expectedOffset = cur.offset + Buffer.byteLength(written, 'utf8')
        const afterStat = statSync(journal, { bigint: true, throwIfNoEntry: false })
        if (afterStat && Number(afterStat.size) === expectedOffset) {
          cur.offset = expectedOffset
          cur.fileId = toFileIdentity(afterStat)
          cur.seen = journalStampFromStat(afterStat, journal + '.lock')
        } else {
          cache = undefined
        }
        delete pending.lock
        return true
      }, noWait, lockMode)
    } catch (error) {
      if (op === 'delete' && opts?.claimBusy) return checkpointBusy(error) ? 'busy' : 'failed'
      throw error
    }

    // Cleanup is optional. A crash after the rename still leaves the last committed set
    // of active marks, and a peer writing between these two locks is included too.
    if (saved && !noopDone && due) withJournalLock(journal, db => {
      const check = readCheckpoint(db) ?? lastCheckpoint
      const fileStat = statSync(journal, { bigint: true, throwIfNoEntry: false })
      const cur = syncLocked(fileStat, check)
      if (!cur) return false
      const result = compactJournal(journal, cur.marks)
      if (result === 'busy') retryAt = writtenAt + COMPACT_RETRY_MS
      if (result !== 'done') return false
      const digest = finishMarkHasher(cur.hasher)
      let committed: Checkpoint
      try {
        committed = commitCheckpointDigest(db, cur.marks.size, cur.marks.size, digest)
      } catch (err) {
        cache = undefined
        throw err
      }
      cur.ops = cur.marks.size
      cur.dirty = false
      cur.bomBytes = 0
      cur.checkpoint = committed
      lastCheckpoint = committed
      const afterStat = statSync(journal, { bigint: true, throwIfNoEntry: false })
      if (afterStat) {
        cur.offset = Number(afterStat.size)
        cur.fileId = toFileIdentity(afterStat)
        cur.seen = journalStampFromStat(afterStat, journal + '.lock')
      } else {
        cache = undefined
      }
      return true
    }, true, 'exclusive')

    return saved ? 'done' : 'failed'
  }

  function state(sessionId: string, step: string, access: CheckpointAccess = 'read'): PaidStepState {
    if (journal) {
      let current = journalStamp(journal)
      // Check that the two reads belong together before parsing. A competing append can
      // land during a read. Retry only a changing snapshot, never an approved request.
      for (let pass = 0; !cache || current !== cache.seen || pass === 0 && (access !== 'read' || pending.lock); pass++) {
        if (pass === 3) return 'unknown'
        const proof = inspectCheckpoint(journal, access, pending) ?? lastCheckpoint
        const fileStat = statSync(journal, { bigint: true, throwIfNoEntry: false })
        if (cache && sameFileIdentity(fileStat, cache.fileId) && sameCheckpoint(proof, cache.checkpoint)) {
          cache.seen = current
          break
        }
        if (cache) {
          const plan = prepareTailSync(journal, cache, fileStat, proof)
          if (plan) {
            const after = journalStamp(journal)
            if (current !== after) { current = after; continue }
            plan.commit(current)
            if (proof) lastCheckpoint = proof
            break
          }
        }
        const { buf, exists } = readJournalBuffer(journal)
        const after = journalStamp(journal)
        if (current !== after) { current = after; continue }
        const snapshot = buildCacheFromBuffer(buf, exists ? fileStat : undefined, proof, current)
        if (!snapshot) {
          cache = undefined
          return 'unknown'
        }
        cache = snapshot
        if (proof) lastCheckpoint = proof
        break
      }
      delete pending.lock
      return cache && markedIn(cache.marks, cache.sessionCounts, sessionId, step) ? 'marked' : 'clear'
    }
    return markedIn(memMarks, memSessions, sessionId, step) ? 'marked' : 'clear'
  }

  const ledger: PaidSteps = {
    has(sessionId, step) { return paidStepState(ledger, sessionId, step) !== 'clear' },
    add(sessionId, step, noWait) {
      if (record('add', sessionId, step, { noWait }) !== 'done') throw new Error('Could not persist paid step')
    },
    delete(sessionId, step) { record('delete', sessionId, step) },
  }
  const control: LedgerControl = {
    clearLastAdded() { lastAdded = undefined },
    takeLastAdded(sessionId, step) {
      const hit = lastAdded && lastAdded.key === stepRecordId(sessionId, step) ? lastAdded.at : undefined
      lastAdded = undefined
      return hit
    },
    cancel(sessionId, step, opts) {
      return record('delete', sessionId, step, {
        noWait: opts?.noWait,
        expectedAt: opts?.expectedAt,
        claimBusy: true,
      })
    },
  }
  readers.set(ledger, state)
  controls.set(ledger, control)
  return ledger
}

/** Open a fresh disk-backed paid-steps journal directly in `dir` (bypasses the process-wide scope cache). */
export function openPaidStepsFile(dir: string): PaidSteps {
  return fresh(join(dir, PAID_STEPS_FILE))
}

/** The record for `scope`, shared by every adapter of this process with the same scope; a private one without. */
export function paidSteps(scope?: string): PaidSteps {
  if (scope === undefined) return fresh()
  const host = globalThis as { [SHARED]?: Map<string, PaidSteps> }
  const all = (host[SHARED] ??= new Map())
  const location = canonicalizePaidScope(scope)
  const dir = location.disk ? location.dir : undefined
  // Keep the cache key format shared with earlier versions during hot reload.
  const key = dir ?? scope
  let one = all.get(key)
  if (one === undefined) {
    const journal = dir === undefined ? undefined : join(dir, PAID_STEPS_FILE)
    all.set(key, (one = fresh(journal)))
    if (journal) transactional.set(one, readers.get(one)!)
  } else if (dir !== undefined && !readers.has(one)) {
    const read = transactional.get(one)
    if (read) {
      readers.set(one, read)
      return one
    }
    // Hot reload from an older adapter. Keep its identity and all its payment guards. A second
    // reader can explain a refusal but never override it when the two observations disagree.
    const old = one, disk = openPaidStepsFile(dir)
    inherited.set(old, { file: join(dir, PAID_STEPS_FILE), disk })
    const readDisk = readers.get(disk)!
    readers.set(old, (s, k, access) => {
      const state = readDisk(s, k, access)
      const observed = old.has(s, k) ? 'marked' : 'clear'
      return state === observed ? observed : 'unknown'
    })
  }
  return one
}
