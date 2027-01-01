/** The small JSON files in the state directory: every one is read and written here (0.4.24's names and bytes).
 * Writes go through a temp file + `fsyncSync` + atomic `.bak` backup of prior valid JSON + 5× Windows retry backoff
 * on `renameSync`, never truncating in place; reads automatically fall back to `${path}.bak` if the primary file is
 * missing or corrupt, except when reading bindings. Optional `maxWaitMs` bounds combined retry wait across nested operations (used during shutdown). */
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { dirname, join } from 'node:path'
import { ensurePrivateFile, ensurePrivateSqliteFile, POSIX_DIR_MODE, POSIX_FILE_MODE, shouldRetryFileError } from './posix-perms.mjs'

const BACKOFF_MS = [2, 5, 10, 20, 40] as const
const CLEANUP_BACKOFF_MS = [2, 5] as const
const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : undefined

export type FileRetryOptions = {
  /** Maximum combined retry wait in milliseconds (`0` = single attempt with no backoff sleep). */
  maxWaitMs?: number
}

type RetryBudget = { readonly deadlineNs: bigint; readonly maxWaitMs: number; sleptMs: number }

function startBudget(opts?: FileRetryOptions): RetryBudget | undefined {
  if (opts?.maxWaitMs === undefined) return undefined
  const maxWaitMs = Number.isFinite(opts.maxWaitMs) ? Math.max(0, opts.maxWaitMs) : 0
  return { deadlineNs: process.hrtime.bigint() + BigInt(Math.round(maxWaitMs * 1_000_000)), maxWaitMs, sleptMs: 0 }
}

function remainingBudgetMs(budget: RetryBudget): number {
  const wallLeft = Number(budget.deadlineNs - process.hrtime.bigint()) / 1_000_000
  const sleepLeft = budget.maxWaitMs - budget.sleptMs
  return Math.max(0, Math.min(wallLeft, sleepLeft))
}

function sleepSync(ms: number): void {
  if (ms <= 0 || SLEEP_BUF === undefined) return
  try { Atomics.wait(SLEEP_BUF, 0, 0, ms) } catch { /* ignore if wait unavailable */ }
}

/** Serialize writers even when the file is replaced or the account database is busy.
 * The OS drops the SQLite lock on exit. Never unlink the shared inode. */
export function withJournalLock(file: string, update: (db: import('node:sqlite').DatabaseSync) => boolean,
                                noWait = false, mode: 'immediate' | 'exclusive' | 'claim' = 'immediate'): boolean {
  const path = file + '.lock'
  let claiming = false
  try {
    const sqlite = process.getBuiltinModule('node:sqlite')
    if (!sqlite) return false
    ensurePrivateSqliteFile(path)
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1) return false
    const db = new sqlite.DatabaseSync(path)
    try {
      const begin = mode === 'immediate' ? 'BEGIN IMMEDIATE' : 'BEGIN EXCLUSIVE'
      claiming = mode === 'claim'
      db.exec((noWait ? 'PRAGMA busy_timeout=0; ' : 'PRAGMA busy_timeout=250; ') + begin)
      claiming = false
      return update(db)
    } finally { db.close() }
  } catch (error) {
    // Only failure to enter a claim proves the update never ran. Keep all later failures opaque.
    if (claiming) throw error
    return false
  }
}

/** Retry only operations safe to repeat (never an append). */
function withFileRetry<T>(run: () => T, budget?: RetryBudget, backoff: readonly number[] = BACKOFF_MS): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return run()
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      const baseDelay = backoff[attempt]
      if (baseDelay === undefined || !shouldRetryFileError(code)) throw err
      let delay = baseDelay
      if (budget !== undefined) {
        const left = remainingBudgetMs(budget)
        if (left < 1) throw err
        delay = Math.min(baseDelay, Math.floor(left))
      }
      sleepSync(delay)
      if (budget !== undefined) budget.sleptMs += delay
    }
  }
}

function discardTemp(target: string, budget?: RetryBudget): void {
  try { withFileRetry(() => unlinkSync(target), budget, CLEANUP_BACKOFF_MS) } catch { /* best effort */ }
}

function writeDurableFileInner(target: string, data: string, budget?: RetryBudget): void {
  withFileRetry(() => {
    // An exclusive open failure leaves a pre-existing entry entirely alone.
    const fd = openSync(target, 'wx', POSIX_FILE_MODE)
    try {
      try {
        writeFileSync(fd, data, 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    } catch (error) {
      discardTemp(target, budget)
      throw error
    }
  }, budget)
}

/** Only for disposable temp files. A failed flush must stop publication. */
export function writeDurableFile(target: string, data: string, opts?: FileRetryOptions): void {
  writeDurableFileInner(target, data, startBudget(opts))
}

function renameWithRetryInner(from: string, to: string, budget?: RetryBudget): void {
  withFileRetry(() => renameSync(from, to), budget)
}

export function renameWithRetry(from: string, to: string, opts?: FileRetryOptions): void {
  renameWithRetryInner(from, to, startBudget(opts))
}

export const asObject = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined

type ParseOutcome = { ok: true; raw: string; value: unknown } | { ok: false; kind: 'missing' | 'corrupt' }

/** Distinguish ENOENT from corrupt JSON so corrupt files can be surfaced and set aside before replacement. */
function inspectJsonFile(path: string, budget?: RetryBudget): ParseOutcome {
  try {
    const raw = withFileRetry(() => readFileSync(path, 'utf8'), budget)
    return { ok: true, raw, value: JSON.parse(raw) }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { ok: false, kind: 'missing' }
    if (err instanceof SyntaxError) return { ok: false, kind: 'corrupt' }
    throw err
  }
}

/** Only missing or invalid JSON can be replaced without taking a new backup. */
function parseJsonFile(path: string, budget?: RetryBudget): { raw: string; value: unknown } | undefined {
  const res = inspectJsonFile(path, budget)
  return res.ok ? { raw: res.raw, value: res.value } : undefined
}

/** Move an unreadable/corrupt regular file aside as `<file>.unreadable-<timestamp>` before writing a replacement. */
function setAsideCorrupt(file: string, budget?: RetryBudget): void {
  try {
    if (!lstatSync(file).isFile()) return
  } catch { return }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  let aside = `${file}.unreadable-${stamp}`
  for (let n = 2; existsSync(aside); n++) aside = `${file}.unreadable-${stamp}-${n}`
  renameWithRetryInner(file, aside, budget)
}

function readJsonWithStatus(path: string, budget?: RetryBudget, backup = true): { value: unknown; unreadable: boolean } {
  let primaryUnreadable = false
  try {
    const primary = inspectJsonFile(path, budget)
    if (primary.ok) return { value: primary.value, unreadable: false }
    primaryUnreadable = primary.kind === 'corrupt'
  } catch {
    primaryUnreadable = true
  }
  if (!backup) return { value: undefined, unreadable: primaryUnreadable }
  try {
    const bak = inspectJsonFile(`${path}.bak`, budget)
    if (bak.ok) return { value: bak.value, unreadable: false }
    return { value: undefined, unreadable: primaryUnreadable || bak.kind === 'corrupt' }
  } catch {
    return { value: undefined, unreadable: true }
  }
}

/** Read JSON from `path`; if missing or corrupt (e.g. truncated after power loss), automatically fall back to `${path}.bak`. */
export function readJsonFile(path: string, opts?: FileRetryOptions & { backup?: boolean }): unknown {
  return readJsonWithStatus(path, startBudget(opts), opts?.backup).value
}

const MAX_TEMP_EEXIST_RETRIES = 3
const STALE_TEMP_RE = /^.+\.tmp\.(\d{1,10})\.\d+(?:\.[0-9a-f]{12})?$/
const STALE_TEMP_DEAD_GRACE_MS = 5_000
const STALE_TEMP_BOOT_SKEW_MS = 60_000
const STALE_TEMP_MAX_AGE_MS = 24 * 3_600_000

function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== 'ESRCH'
  }
}

export type PruneStaleTempsOptions = {
  now?: number
  uptimeSec?: number
  pid?: number
  isAlive?: (pid: number) => boolean
  uid?: number
  platform?: NodeJS.Platform
}

/** Safely reclaim crashed atomic temp files in the top level of `dir` without touching live writers,
 * symlinks, hard links, subdirectories, future timestamps, or foreign-owned POSIX files. */
export function pruneStaleTemps(dir: string, opts?: PruneStaleTempsOptions): number {
  if (!dir) return 0
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  const now = opts?.now ?? Date.now()
  const uptimeMs = (opts?.uptimeSec ?? uptime()) * 1_000
  const selfPid = opts?.pid ?? process.pid
  const checkAlive = opts?.isAlive ?? isPidAlive
  const platform = opts?.platform ?? process.platform
  const uid = opts?.uid ?? process.geteuid?.()
  let removed = 0
  for (const entry of entries) {
    const match = STALE_TEMP_RE.exec(entry.name)
    if (!match) continue
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === selfPid) continue
    const full = join(dir, entry.name)
    let st
    try { st = lstatSync(full) } catch { continue }
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue
    if (platform !== 'win32' && (uid === undefined || st.uid !== uid)) continue
    const ageMs = now - st.mtimeMs
    if (!Number.isFinite(ageMs) || ageMs < 0) continue
    const alive = checkAlive(pid)
    const deadStale = !alive && ageMs >= STALE_TEMP_DEAD_GRACE_MS
    const bootStale = Number.isFinite(uptimeMs) && uptimeMs >= 0 && ageMs > uptimeMs + STALE_TEMP_BOOT_SKEW_MS
    const maxAgeStale = ageMs >= STALE_TEMP_MAX_AGE_MS
    if (!deadStale && !bootStale && !maxAgeStale) continue
    try {
      unlinkSync(full)
      removed++
    } catch { /* best effort; never block startup */ }
  }
  return removed
}

let seq = 0
function replaceFile(file: string, data: string, budget: RetryBudget | undefined, beforeRename?: () => void): void {
  let tmp!: string
  for (let attempt = 0; ; attempt++) {
    tmp = `${file}.tmp.${process.pid}.${++seq}.${randomBytes(6).toString('hex')}`
    try {
      writeDurableFileInner(tmp, data, budget)
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'EEXIST' && attempt < MAX_TEMP_EEXIST_RETRIES) continue
      throw err
    }
  }
  try {
    beforeRename?.()
    renameWithRetryInner(tmp, file, budget)
  } catch (err) {
    discardTemp(tmp, budget)
    throw err
  }
}

function preparePair(file: string, budget?: RetryBudget): void {
  if (process.platform === 'win32') return
  withFileRetry(() => {
    ensurePrivateFile(file)
    ensurePrivateFile(file + '.bak')
  }, budget)
}

/** Evidence of a previous binding, never a source of approval. Exclusive creation preserves any existing backup. */
export function ensureBindingMarker(file: string, budget?: RetryBudget): boolean {
  const marker = file + '.bak'
  if (existsSync(marker)) return true
  try {
    writeDurableFileInner(marker, '{}', budget)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EEXIST' && existsSync(marker)
  }
}

type StateUpdate = (now?: Record<string, unknown>) => unknown
function writeJsonFileInner(file: string, value: unknown, indent: number | undefined, budget?: RetryBudget, format?: 'v1' | 'plain' | 'binding', update?: StateUpdate): boolean {
  try {
    withFileRetry(() => mkdirSync(dirname(file), { recursive: true, mode: POSIX_DIR_MODE }), budget)
    preparePair(file, budget)
    if (format) {
      const previous = () => (parseJsonFile(file, budget) ?? parseJsonFile(file + '.bak', budget))?.value
      const prior = previous()
      if (format === 'plain' && hasVersion(prior)) return false
      if (format !== 'plain' && isNewer(prior)) {
        file = beside(file)
        preparePair(file, budget)
        if (isNewer(previous())) return false
      }
    }
    const next = update ? update(asObject(parseJsonFile(file, budget)?.value)) : value
    const payload = JSON.stringify(next, null, indent)
    if (payload === undefined) return false
    replaceFile(file, payload, budget, () => {
      const prev = inspectJsonFile(file, budget)
      if (prev.ok && format && (format === 'plain' ? hasVersion(prev.value) : isNewer(prev.value))) {
        throw Error('Unsupported state format')
      }
      if (prev.ok) replaceFile(`${file}.bak`, prev.raw, budget)
      else {
        if (format === 'binding' && !ensureBindingMarker(file, budget)) throw Error('Cannot protect binding state')
        if (prev.kind === 'corrupt') setAsideCorrupt(file, budget)
      }
    })
    return true
  } catch {
    return false
  }
}

/** Commit the previous valid bytes to .bak before publishing the new file. */
export function writeJsonFile(file: string, value: unknown, indent?: number, opts?: FileRetryOptions): boolean {
  return writeJsonFileInner(file, value, indent, startBudget(opts))
}

// Model IDs can themselves be called "version". Only numeric markers identify a different format.
function hasVersion(raw: unknown): boolean {
  const obj = asObject(raw)
  return typeof obj?.version === 'number' || typeof obj?.schemaVersion === 'number'
}
export function readUnversioned(file: string): Record<string, unknown> | undefined {
  const raw = readJsonFile(file)
  return hasVersion(raw) ? undefined : asObject(raw)
}
export function writeUnversioned(file: string, value: unknown): boolean {
  return writeJsonFileInner(file, value, undefined, undefined, 'plain')
}

/** Files with a `version`: one a newer version wrote (above 1) is read, never written over; ours goes beside it. */
const isNewer = (raw: unknown): boolean => {
  const v = asObject(raw)?.version
  return typeof v === 'number' && Number.isFinite(v) && v > 1
}
const beside = (file: string): string => file.replace(/\.json$/i, '') + '.v1.json'

/** `ours`: what this version left there, wherever it is; `newer`: the newer version's, if that is what the file holds;
 * `unreadable`: true when the file (or backup) existed on disk but could not be parsed and no valid `.bak` recovered it. */
export function readState(file: string | undefined, opts?: FileRetryOptions & { backup?: boolean }): {
  ours?: Record<string, unknown>; newer?: Record<string, unknown>; unreadable?: true
} {
  if (file === undefined) return {}
  const budget = startBudget(opts)
  const primary = readJsonWithStatus(file, budget, opts?.backup)
  // A newer backup selects the v1 side file just as it does for writeState. Its bindings never count.
  if (opts?.backup === false && primary.value === undefined) {
    const prior = readJsonWithStatus(file + '.bak', budget, false)
    if (isNewer(prior.value)) primary.value = { version: asObject(prior.value)!.version }
    else if (prior.value !== undefined || prior.unreadable) primary.unreadable = true
  }
  if (isNewer(primary.value)) {
    const v1 = readJsonWithStatus(beside(file), budget, opts?.backup)
    if (isNewer(v1.value)) return { newer: asObject(primary.value), unreadable: true }
    return {
      ours: asObject(v1.value),
      newer: asObject(primary.value),
      ...v1.unreadable ? { unreadable: true as const } : {},
    }
  }
  const ours = asObject(primary.value)
  return {
    ours,
    ...(primary.unreadable || (primary.value !== undefined && ours === undefined)) ? { unreadable: true as const } : {},
  }
}
export function writeBindingState(file: string, value: unknown): boolean {
  return writeJsonFileInner(file, value, undefined, undefined, 'binding')
}
export function writeState(file: string, value: unknown, indent?: number, opts?: FileRetryOptions): boolean {
  return writeJsonFileInner(file, value, indent, startBudget(opts), 'v1')
}
export function stampOf(path: string): string {
  try {
    const s = statSync(path, { bigint: true, throwIfNoEntry: false })
    return s ? `${s.ino}:${s.mtimeNs}:${s.size}` : ''
  } catch { return 'busy' }
}
/** For settings every DSH on this folder writes. Each call: what the file itself holds, if it was replaced since the last
 * one. Undefined when it was not, and when it is missing, damaged or busy; then the next call looks again. A backup is
 * older than what is in force, so it is not used. */
export function follower(file: string | undefined): () => Record<string, unknown> | undefined {
  let seen: string | undefined
  return () => {
    if (file === undefined) return undefined
    const stamp = stampOf(file) + ',' + stampOf(beside(file))
    if (stamp === seen) return undefined
    const { ours, unreadable } = readState(file, { backup: false, maxWaitMs: 0 })
    seen = unreadable ? undefined : stamp
    return ours
  }
}
/** The write that goes with it. `next` is given what the file itself holds now, never its backup:
 * undefined when that is missing or damaged. A file that cannot be read is not written, and the caller tries again. */
export function updateState(file: string, next: StateUpdate, indent?: number, opts?: FileRetryOptions): boolean {
  return writeJsonFileInner(file, undefined, indent, startBudget(opts), 'v1', next)
}
/** Two sides changed one table since `base`: `later` counts where it differs from `base`, `other` everywhere else. */
export function layOver<T>(base: ReadonlyMap<string, T>, later: ReadonlyMap<string, T>, other: ReadonlyMap<string, T>): Map<string, T> {
  const out = new Map(other)
  for (const id of new Set([...base.keys(), ...later.keys()])) {
    const value = later.get(id)
    if (value === base.get(id)) continue
    if (value === undefined) out.delete(id)
    else out.set(id, value)
  }
  return out
}
