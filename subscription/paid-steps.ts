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
import { closeSync, existsSync, fdatasyncSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { renameWithRetry, writeDurableFile } from './files.ts'

const MEMORY_MAX = 1_024
const COMPACT_EVERY = 4_096
const SHARED = Symbol.for('smart-flash/paid-steps/1')
const HAS_SEP = /[\\/]/
export const PAID_STEPS_FILE = 'paid-steps.jsonl'

export interface PaidSteps {
  has(sessionId: string, step: string): boolean
  add(sessionId: string, step: string): void
  delete?(sessionId: string, step: string): void
}

function isDiskScope(scope: string | undefined): scope is string {
  if (!scope || !HAS_SEP.test(scope)) return false
  if (isAbsolute(scope)) return true
  try { return existsSync(scope) } catch { return false }
}

function appendDurable(file: string, line: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const fd = openSync(file, 'a', 0o600)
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
function compactJournal(file: string, marks: ReadonlySet<string>): boolean {
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
  try {
    const now = Date.now()
    const lines: string[] = []
    for (const mark of marks) {
      const sep = mark.indexOf('\u0000')
      if (sep < 0) continue
      lines.push(JSON.stringify({ op: 'add', s: mark.slice(0, sep), k: mark.slice(sep + 1), at: now }))
    }
    writeDurableFile(tmp, lines.length ? `${lines.join('\n')}\n` : '')
    renameWithRetry(tmp, file)
    return true
  } catch {
    try { unlinkSync(tmp) } catch { /* the synced append is still in the original journal */ }
    return false
  }
}

const id = (sessionId: string, step: string): string => `${sessionId}\u0000${step}`
type JournalState = { ops: number; dirty: boolean }

function loadJournal(file: string, marks: Set<string>): JournalState | undefined {
  let raw: string
  try { raw = readFileSync(file, 'utf8') } catch (err) {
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
    const rec = parsed as { op?: unknown; s?: unknown; k?: unknown }
    if (typeof rec.s !== 'string' || typeof rec.k !== 'string') continue
    if (rec.op === 'add') marks.add(id(rec.s, rec.k))
    else if (rec.op === 'delete' || rec.op === 'del') marks.delete(id(rec.s, rec.k))
    else continue
    state.ops++
  }
  return state
}

function fresh(journal?: string): PaidSteps {
  const marks = new Set<string>()
  let state = journal === undefined ? undefined : loadJournal(journal, marks)
  // An unreadable journal cannot prove the step is new. Recheck when a temporary lock clears.
  const ready = (): boolean => journal === undefined || (state ??= loadJournal(journal, marks)) !== undefined
  function record(op: 'add' | 'delete', s: string, k: string): boolean {
    if (!ready()) return false
    if (journal && state) {
      // Keep the next mark readable even if we crash before the optional cleanup below.
      const row = JSON.stringify({ op, s, k, at: Date.now() })
      try { appendDurable(journal, `${state.dirty ? '\n' : ''}${row}\n`) } catch {
        state.dirty = true
        return false
      }
    }
    if (op === 'add') marks.add(id(s, k))
    else marks.delete(id(s, k))
    if (journal && state) {
      state.ops++
      if (state.dirty || state.ops - marks.size >= COMPACT_EVERY) {
        // Not compacted: a torn line is still in there, and the next row must still start on a line of its own.
        if (compactJournal(journal, marks)) state = { ops: marks.size, dirty: false }
      }
    } else if (marks.size > MEMORY_MAX) marks.delete(marks.values().next().value!)
    return true
  }
  return {
    has(sessionId, step) {
      if (!ready()) return true
      if (step !== '') return marks.has(id(sessionId, step))
      const own = id(sessionId, '')
      for (const mark of marks) if (mark.startsWith(own)) return true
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
  let one = all.get(scope)
  if (one === undefined) {
    const journal = isDiskScope(scope) ? join(scope, PAID_STEPS_FILE) : undefined
    all.set(scope, (one = fresh(journal)))
  }
  return one
}
