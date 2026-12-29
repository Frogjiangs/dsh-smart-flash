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
import { writeDurableFile } from './files.ts'
import { canonicalizePaidScope, ensurePrivateFile, ensurePrivateSqliteFile } from './posix-perms.mjs'

const MEMORY_MAX = 1_024
const COMPACT_EVERY = 4_096
const COMPACT_RETRY_MS = 30_000
let lastCompactStamp = 0
const SHARED = Symbol.for('smart-flash/paid-steps/1')
export const PAID_STEPS_FILE = 'paid-steps.jsonl'

export interface PaidSteps {
  has(sessionId: string, step: string): boolean
  add(sessionId: string, step: string): void
  delete?(sessionId: string, step: string): void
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
type Marks = Map<string, number | undefined>
type JournalState = { marks: Marks; ops: number; dirty: boolean }

function loadJournal(file: string): JournalState | undefined {
  const state = { marks: new Map<string, number | undefined>(), ops: 0, dirty: false }
  let raw: string
  try { raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '') } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? state : undefined
  }
  state.dirty = raw.includes('\0') || (raw.length > 0 && !raw.endsWith('\n'))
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
  return state
}

function marked(marks: Marks, sessionId: string, step: string) {
  const key = id(sessionId, step)
  if (step !== '') return marks.has(key)
  for (const mark of marks.keys()) if (mark.startsWith(key)) return true
  return false
}

// BEGIN IMMEDIATE on a separate, empty file serializes writers even across replacement
// of the journal. The OS drops the lock on process exit. Never unlink the shared inode.
function withJournalLock(file: string, update: () => boolean): boolean {
  const path = file + '.lock'
  try {
    const sqlite = process.getBuiltinModule('node:sqlite')
    if (!sqlite) return false
    ensurePrivateSqliteFile(path)
    const db = new sqlite.DatabaseSync(path)
    try {
      db.exec('PRAGMA busy_timeout=250; BEGIN IMMEDIATE')
      return update()
    } finally { db.close() }
  } catch { return false }
}

function stamp(file: string): string {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false })
  return stat ? [stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/') : ''
}

function fresh(journal?: string): PaidSteps {
  let marks: Marks = new Map(), seen: string | undefined, retryAt = 0
  function record(op: 'add' | 'delete', s: string, k: string): boolean {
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
    return withJournalLock(journal, () => {
      // The earlier has() is advisory. Another DSH may have claimed this step since.
      const state = loadJournal(journal)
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
      // This snapshot includes every peer append before the lock and our own synced row.
      if ((state.dirty || state.ops + 1 - state.marks.size >= COMPACT_EVERY) && at >= retryAt) {
        if (compactJournal(journal, state.marks) === 'busy') retryAt = at + COMPACT_RETRY_MS
      }
      marks = state.marks
      seen = stamp(journal)
      return true
    })
  }
  return {
    has(sessionId, step) {
      if (journal) try {
        const current = stamp(journal)
        if (current !== seen) {
          const state = loadJournal(journal)
          if (!state || stamp(journal) !== current) return true
          marks = state.marks
          seen = current
        }
      } catch { return true }
      return marked(marks, sessionId, step)
    },
    add(sessionId, step) {
      if (!record('add', sessionId, step)) throw new Error('Could not persist paid step')
    },
    delete(sessionId, step) { record('delete', sessionId, step) },
  }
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
  }
  return one
}
