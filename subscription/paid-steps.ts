/** The steps the official (paid) line may have charged for: the one record behind 「同一步官方最多收一次钱」.
 *
 * A step is named by its session and stepKey() (request.ts): DSH's redo of a step has the same key, the next step does not.
 * A step without a name ('': a compaction swallowed its messages) counts as marked once any step of its session is.
 * send-gate.ts writes a mark at the moment a paid send passes its header gate (before anything goes out) and reads it at the
 * same gate (a paid send of a marked step is refused) and in the step loop, step.ts (a marked step asks for subscriptions only).
 * Only one thing removes a mark: that very send came back certainly not taken (send.ts notTaken), so it cost nothing.
 *
 * A disk-backed add must finish syncing before send-gate can approve the request. A failed cancellation
 * leaves the mark in place. Only memory-only scopes evict old steps without a cancellation. */
import { closeSync, constants, fdatasyncSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeDurableFile } from './files.ts'
import { canonicalizePaidScope, ensurePrivateFile } from './posix-perms.mjs'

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
type JournalState = { ops: number; dirty: boolean; retryAt?: number }

function loadJournal(file: string, marks: Map<string, number | undefined>): JournalState | undefined {
  let raw: string
  try { raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '') } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? { ops: 0, dirty: false } : undefined
  }
  const state = { ops: 0, dirty: raw.includes('\0') || raw.includes('}{"op":"add",') || (raw.length > 0 && !raw.endsWith('\n')) }
  // Older builds could append a complete add directly to a torn or unterminated row.
  // Only an add may start at this extra boundary. Never infer a cancellation.
  for (const line of raw.split(/[\n\0]+|(?=\{"op":"add",)/)) {
    if (!line) continue
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { state.dirty = true; continue }
    if (!parsed || typeof parsed !== 'object') continue
    const rec = parsed as { op?: unknown; s?: unknown; k?: unknown; at?: unknown }
    if (typeof rec.s !== 'string' || typeof rec.k !== 'string') continue
    if (rec.op === 'add') marks.set(id(rec.s, rec.k), typeof rec.at === 'number' ? rec.at : undefined)
    else if (rec.op === 'delete' || rec.op === 'del') marks.delete(id(rec.s, rec.k))
    else continue
    state.ops++
  }
  return state
}

function fresh(journal?: string): PaidSteps {
  const marks = new Map<string, number | undefined>()
  let state = journal === undefined ? undefined : loadJournal(journal, marks)
  // An unreadable journal cannot prove the step is new. Recheck when a temporary lock clears.
  const ready = (): boolean => journal === undefined || (state ??= loadJournal(journal, marks)) !== undefined
  function record(op: 'add' | 'delete', s: string, k: string): boolean {
    if (!ready()) return false
    const at = Date.now()
    if (journal && state) {
      // Keep the next mark readable even if we crash before the optional cleanup below.
      const row = JSON.stringify({ op, s, k, at })
      try { appendDurable(journal, `${state.dirty ? '\n' : ''}${row}\n`) } catch {
        state.dirty = true
        return false
      }
    }
    if (op === 'add') marks.set(id(s, k), at)
    else marks.delete(id(s, k))
    if (journal && state) {
      state.ops++
      if ((state.dirty || state.ops - marks.size >= COMPACT_EVERY) && at >= (state.retryAt ?? 0)) {
        // Not compacted: a torn line is still in there, and the next row must still start on a line of its own.
        const result = compactJournal(journal, marks)
        if (result === 'done') state = { ops: marks.size, dirty: false }
        else if (result === 'busy') state.retryAt = at + COMPACT_RETRY_MS
      }
    } else if (marks.size > MEMORY_MAX) marks.delete(marks.keys().next().value!)
    return true
  }
  return {
    has(sessionId, step) {
      if (!ready()) return true
      if (step !== '') return marks.has(id(sessionId, step))
      const own = id(sessionId, '')
      for (const mark of marks.keys()) if (mark.startsWith(own)) return true
      return false
    },
    add(sessionId, step) {
      if (!record('add', sessionId, step)) throw new Error('Could not persist paid step')
    },
    delete(sessionId, step) {
      if (ready() && marks.has(id(sessionId, step))) record('delete', sessionId, step)
    },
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
