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
import { closeSync, constants, fdatasyncSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { withJournalLock, writeDurableFile } from './files.ts'
import { checkpointBusy, commitCheckpoint, inspectCheckpoint, matchesCheckpoint, readCheckpoint, type Checkpoint, type CheckpointAccess, type Marks, type PendingRead } from './paid-checkpoint.ts'
import { canonicalizePaidScope, ensurePrivateFile } from './posix-perms.mjs'

const MEMORY_MAX = 1_024
const COMPACT_EVERY = 4_096
const COMPACT_RETRY_MS = 30_000
let lastCompactStamp = 0
const SHARED = Symbol.for('smart-flash/paid-steps/1')
export const PAID_STEPS_FILE = 'paid-steps.jsonl'

export type PaidStepState = 'clear' | 'marked' | 'unknown'
export interface PaidSteps {
  /** True also blocks an unreadable journal. Use paidStepState to explain why. */
  has(sessionId: string, step: string): boolean
  add(sessionId: string, step: string, noWait?: boolean): void
  delete?(sessionId: string, step: string): void
}

// Keep the shared has/add/delete interface intact across adapter versions. This diagnostic lives
// only as long as its ledger. It exposes neither the journal path nor any other session's records.
type ReadMark = (session: string, step: string, access?: CheckpointAccess) => PaidStepState
const readers = new WeakMap<PaidSteps, ReadMark>()
// A second copy of this adapter can reuse a transactional writer. Older objects
// have the same public shape but may not lock or even refresh their in-memory set.
const TRANSACTIONAL = Symbol.for('smart-flash/paid-steps/transactional/1')
const registry = globalThis as { [TRANSACTIONAL]?: WeakMap<PaidSteps, ReadMark> }
const transactional = (registry[TRANSACTIONAL] ??= new WeakMap<PaidSteps, ReadMark>())
type Previous = { file: string; disk: PaidSteps; verified?: { stamp: string; check: Checkpoint } }
const inherited = new WeakMap<PaidSteps, Previous>()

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

function sameCheckpoint(a?: Checkpoint, b?: Checkpoint) {
  return a?.ops === b?.ops && a?.active === b?.active && a?.digest === b?.digest
}

/** Old writers may compact from startup memory. Never let an incomplete cache replace the file. */
function knowsPayments(ledger: PaidSteps, marks: Marks): boolean {
  for (const mark of marks.keys()) {
    const split = mark.indexOf('\0')
    if (!ledger.has(mark.slice(0, split), mark.slice(split + 1))) return false
  }
  return true
}

/** The inherited writer can take its own lock or simply append from memory.
 * Prove the final add is new relative to the entire journal before it. */
function reserveInherited(previous: Previous, ledger: PaidSteps, session: string, step: string, noWait: boolean): boolean {
  if (paidStepState(ledger, session, step) !== 'clear') return false
  const { file, verified } = previous
  const prior = prepareJournal(file, undefined, noWait)
  if (!prior?.state || marked(prior.state.marks, session, step)) return false
  const { marks, ops } = prior.state
  let proof = prior.check
  // Only the check of old in-memory entries can be reused. The requested step, current
  // file bytes and SQLite proof are checked on every claim, including after a hot reload.
  const known = verified && verified.stamp === stamp(file) && sameCheckpoint(verified.check, proof)
    && verified.check.ops === ops && verified.check.active === marks.size
  if (!known && !knowsPayments(ledger, marks)) return false
  if (!withJournalLock(file, db => {
    if (!sameCheckpoint(readCheckpoint(db), proof) || readJournal(file) !== prior.raw) return false
    // Keep any legacy charges witnessed before a cached writer can compact them.
    if (marks.size && (!proof || ops !== proof.ops || proof.active !== marks.size || !matchesCheckpoint(proof, marks)))
      proof = commitCheckpoint(db, ops, marks)
    return true
  }, noWait, noWait ? 'claim' : 'exclusive')) throw Error('Payment checkpoint busy')

  ledger.add(session, step)
  return withJournalLock(file, db => {
    const raw = readJournal(file), key = id(session, step)
    if (!raw.endsWith('\n')) return false
    const start = raw.lastIndexOf('\n', raw.length - 2) + 1
    const change = parseJournal(raw.slice(start))
    if (!change || change.dirty || change.ops !== 1 || !change.marks.has(key)) return false
    // A concurrent reservation can survive only in the checkpoint after compaction.
    // The prefix must independently cover that checkpoint and still permit this step.
    const state = parseJournal(raw.slice(0, start), readCheckpoint(db) ?? proof)
    if (!state || marked(state.marks, session, step)) return false
    state.marks.set(key, change.marks.get(key))
    const verifiedPrefix = prior.raw.length === start && raw.startsWith(prior.raw)
    const observed = stamp(file)
    const check = commitCheckpoint(db, state.ops + 1, state.marks)
    if (verifiedPrefix) previous.verified = { stamp: observed, check }
    else delete previous.verified
    return true
  }, noWait, 'exclusive')
}

export function reservePaidStep(ledger: PaidSteps, sessionId: string, step: string, noWait = false): boolean {
  const previous = inherited.get(ledger)
  if (previous) return reserveInherited(previous, ledger, sessionId, step, noWait)
  if (noWait && readers.has(ledger)) ledger.add(sessionId, step, true)
  else ledger.add(sessionId, step)
  return true
}

/** Commit the cancellation first. Some early adapters only read the file on startup.
 * Refresh their memory only if no peer has claimed the step in the meantime. */
export function cancelPaidStep(ledger: PaidSteps, sessionId: string, step: string): void {
  const previous = inherited.get(ledger)
  const writer = previous?.disk ?? ledger
  writer.delete?.(sessionId, step)
  if (!previous || !ledger.delete || paidStepState(writer, sessionId, step) !== 'clear' || !ledger.has(sessionId, step)) return
  withJournalLock(previous.file, db => {
    const check = readCheckpoint(db)
    if (!check) return false
    const state = parseJournal(readJournal(previous.file), check)
    if (!state || marked(state.marks, sessionId, step)) return false
    if (!knowsPayments(ledger, state.marks)) return false
    ledger.delete?.(sessionId, step)
    return true
  }, false, 'exclusive')
}

function appendDurable(file: string, line: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  ensurePrivateFile(file)
  const append = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW
  const fd = openSync(file, process.platform === 'win32' ? 'a' : append, 0o600)
  try {
    writeFileSync(fd, line, 'utf8')
    try { fdatasyncSync(fd) } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      // A real I/O failure is not evidence the bytes can still be flushed.
      if (code !== 'ENOSYS' && code !== 'ENOTSUP' && code !== 'EINVAL' && code !== 'EOPNOTSUPP') throw err
      fsyncSync(fd)
    }
  } finally {
    closeSync(fd)
  }
}

/** Whether the journal now is just these marks; if not, the old one stands as it was. */
function compactJournal(file: string, marks: ReadonlyMap<string, number | undefined>): 'done' | 'busy' | 'failed' {
  lastCompactStamp = Math.max(Date.now(), lastCompactStamp + 1)
  const tmp = `${file}.tmp.${process.pid}.${lastCompactStamp}`
  let created = false
  try {
    const lines: string[] = []
    for (const [mark, at] of marks) {
      const sep = mark.indexOf('\u0000')
      if (sep < 0) continue
      lines.push(JSON.stringify({ op: 'add', s: mark.slice(0, sep), k: mark.slice(sep + 1), at }))
    }
    writeDurableFile(tmp, lines.length ? `${lines.join('\n')}\n` : '')
    created = true
    // The append is already durable. Retry cleanup on a later write, never sleep on a locked journal.
    renameSync(tmp, file)
    return 'done'
  } catch (err) {
    if (created) try { unlinkSync(tmp) } catch { /* the synced append is still in the original journal */ }
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' ? 'busy' : 'failed'
  }
}

const id = (sessionId: string, step: string): string => `${sessionId}\u0000${step}`

type JournalState = { marks: Marks; ops: number; dirty: boolean }

function readJournal(file: string): string {
  try { return readFileSync(file, 'utf8').replace(/^\uFEFF/, '') } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return ''
    throw err
  }
}

function parseJournal(raw: string, check?: Checkpoint): JournalState | undefined {
  const state = { marks: new Map<string, number | undefined>(), ops: 0, dirty: false }
  state.dirty = raw.includes('\0') || (raw.length > 0 && !raw.endsWith('\n'))
  let witnessed = !check?.active
  function apply(parsed: unknown): boolean {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const rec = parsed as { op?: unknown; s?: unknown; k?: unknown; at?: unknown }
    if (typeof rec.s !== 'string' || typeof rec.k !== 'string' || rec.s.includes('\0') || rec.k.includes('\0')
      || (rec.at !== undefined && !Number.isSafeInteger(rec.at))
      || Object.keys(rec).some(key => !['op', 's', 'k', 'at'].includes(key))) return false
    if (rec.op === 'add') state.marks.set(id(rec.s, rec.k), rec.at as number | undefined)
    else if (rec.op === 'delete' || rec.op === 'del') state.marks.delete(id(rec.s, rec.k))
    else return false
    state.ops++
    // Older writers can append legitimate cancellations without updating our checkpoint.
    if (check && state.ops === check.ops && state.marks.size === check.active) {
      witnessed = matchesCheckpoint(check, state.marks)
    }
    return true
  }
  // Parse a whole line first. A valid future object (including one containing an add)
  // must never be mistaken for a torn legacy frame and compacted away.
  for (const line of raw.split(/[\n\0]+/)) {
    if (!line) continue
    try {
      if (!apply(JSON.parse(line))) return
    } catch {
      state.dirty = true
      // Older builds glued complete adds to torn rows. Never infer a cancellation.
      for (const part of line.split(/(?=\{"op":"add",)/)) {
        try { if (!apply(JSON.parse(part))) return } catch { /* incomplete fragment */ }
      }
    }
  }
  // A legacy compactor can also replace the whole log with the active adds in order.
  if (!witnessed && check && !matchesCheckpoint(check, state.marks)) return
  return state
}

function marked(marks: Marks, sessionId: string, step: string) {
  const key = id(sessionId, step)
  if (step !== '') return marks.has(key)
  for (const mark of marks.keys()) if (mark.startsWith(key)) return true
  return false
}

function stamp(file: string): string {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false })
  return stat ? [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/') : ''
}

const journalStamp = (file: string) => stamp(file) + ',' + stamp(file + '.lock')

/** Parse outside the exclusive transaction when possible. Only the bytes and checkpoint
 * re-read under the writer lock can authorize a change. */
function prepareJournal(file: string, fallback?: Checkpoint, noWait = false) {
  try {
    const check = inspectCheckpoint(file, noWait ? 'probe' : 'read') ?? fallback
    const raw = readJournal(file)
    return { raw, check, state: parseJournal(raw, check) }
  } catch { return undefined }
}

function fresh(journal?: string): PaidSteps {
  let marks: Marks = new Map(), seen: string | undefined, retryAt = 0
  let checkpoint: Checkpoint | undefined
  const pending: PendingRead = {}
  function record(op: 'add' | 'delete', s: string, k: string, noWait = false): boolean {
    const key = id(s, k), at = Date.now()
    if (!journal) {
      if (op === 'delete') marks.delete(key)
      else {
        marks.set(key, at)
        if (marks.size > MEMORY_MAX) marks.delete(marks.keys().next().value!)
      }
      return true
    }
    if (s.includes('\0') || k.includes('\0')) return false
    if (pending.lock && state(s, k) === 'unknown') return false
    // Get commit access before touching JSONL. A pending reader must not leave an unsent
    // step marked merely because SQLite could not upgrade a reserved lock at commit.
    const prior = prepareJournal(journal, checkpoint, noWait)
    let due = false
    const saved = withJournalLock(journal, db => {
      const raw = readJournal(journal), check = readCheckpoint(db) ?? checkpoint
      const unchanged = prior && prior.raw === raw && sameCheckpoint(prior.check, check)
      const state = unchanged ? prior.state : parseJournal(raw, check)
      if (!state) return false
      if (op === 'add' ? marked(state.marks, s, k) : !state.marks.has(key)) return false
      const row = JSON.stringify({ op, s, k, at })
      try { appendDurable(journal, (state.dirty ? '\n' : '') + row + '\n') } catch {
        // A rejected sync can still leave a complete delete visible to the next reader.
        // Restore the charge under the same lock. Never truncate a possibly shared journal.
        if (op === 'delete') {
          const keep = JSON.stringify({ op: 'add', s, k, at: state.marks.get(key) })
          appendDurable(journal, '\n' + keep + '\n')
        }
        return false
      }
      if (op === 'add') state.marks.set(key, at)
      else state.marks.delete(key)
      // Commit the cancellation before any compaction can remove its evidence.
      const ops = state.ops + 1
      due = (state.dirty || ops - state.marks.size >= COMPACT_EVERY) && at >= retryAt
      checkpoint = commitCheckpoint(db, ops, state.marks)
      marks = state.marks
      seen = undefined
      return true
    }, noWait, noWait ? 'claim' : 'exclusive')
    // Cleanup is optional. A crash after the rename still leaves the last committed set
    // of active marks, and a peer writing between these two locks is included too.
    if (saved && due) withJournalLock(journal, db => {
      const state = parseJournal(readJournal(journal), readCheckpoint(db) ?? checkpoint)
      if (!state) return false
      const result = compactJournal(journal, state.marks)
      if (result === 'busy') retryAt = at + COMPACT_RETRY_MS
      if (result !== 'done') return false
      checkpoint = commitCheckpoint(db, state.marks.size, state.marks)
      seen = undefined
      return true
    }, true, 'exclusive')
    return saved
  }
  function state(sessionId: string, step: string, access: CheckpointAccess = 'read'): PaidStepState {
    if (journal) {
      let current = journalStamp(journal)
      // Check that the two reads belong together before parsing. A competing append can
      // land during a read. Retry only a changing snapshot, never an approved request.
      for (let pass = 0; current !== seen || pass === 0 && (access !== 'read' || pending.lock); pass++) {
        if (pass === 3) return 'unknown'
        const proof = inspectCheckpoint(journal, access, pending) ?? checkpoint
        if (current === seen && sameCheckpoint(proof, checkpoint)) break
        const raw = readJournal(journal), after = journalStamp(journal)
        if (current !== after) { current = after; continue }
        const snapshot = parseJournal(raw, proof)
        if (!snapshot) return 'unknown'
        marks = snapshot.marks
        checkpoint = proof
        seen = current
      }
      delete pending.lock
    }
    return marked(marks, sessionId, step) ? 'marked' : 'clear'
  }
  const ledger: PaidSteps = {
    has(sessionId, step) { return paidStepState(ledger, sessionId, step) !== 'clear' },
    add(sessionId, step, noWait) {
      if (!record('add', sessionId, step, noWait)) throw new Error('Could not persist paid step')
    },
    delete(sessionId, step) { record('delete', sessionId, step) },
  }
  readers.set(ledger, state)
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
