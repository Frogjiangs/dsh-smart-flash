/** What goes to disk: one way to write, one way to retry. lines.json (what was learned), limit-modes.json, share-policy.json
 * picks.json and plan-consent.json (what the owner chose), endpoints.sqlite (the stored plan). Atomic fsync + .bak + 5× retry: files.ts. */
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { EndpointPlan } from '../src/endpoints.ts'
import { PACE_KEEP_MS } from './choose.ts'
import { asObject, readState, writeState, type FileRetryOptions } from './files.ts'
import { ensurePrivateDirectory, ensurePrivateFile } from './posix-perms.mjs'
import { WAIT, finite, officialOnIn, offIn, type Line, type LinesState, type SavedLines, type StateFile } from './lines-state.ts'
import { writeSetting } from './shared-settings.ts'

/** Only the live plugin owns this directory. Offline imports never change permissions. */
export function prepareStateDirectory(root: string): void {
  ensurePrivateDirectory(root)
  if (process.platform === 'win32') return
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'logs' && (entry.isDirectory() || entry.isSymbolicLink())) {
      const logs = join(root, entry.name)
      ensurePrivateDirectory(logs)
      for (const name of readdirSync(logs)) {
        if (/^run-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) ensurePrivateFile(join(logs, name))
      }
    }
    if (!entry.isFile() || !/(\.json(\.bak)?|^paid-steps\.jsonl)$/.test(entry.name)) continue
    ensurePrivateFile(join(root, entry.name))
  }
}

export const SPENT_HOLD_MS = 7 * 86_400_000, SPENT_BACK_MAX_MS = 35 * 86_400_000
/** Combined wall-clock retry budget across all state files during shutdown/dispose flushes (<= 350 ms). */
export const DISPOSE_FLUSH_MAX_WAIT_MS = 200
export type FlushOptions = {
  /** Bounded dispose/shutdown mode (defaults to `state.closed`). */
  disposeMode?: boolean
  /** Override combined wall-clock retry wait cap in milliseconds (`0` = single attempt per file, no sleep). */
  maxWaitMs?: number
}
export type { SavedLines }
const capAt = (v: unknown, now: number, max: number) => finite(v) && v > now ? Math.min(Math.round(v), now + max) : undefined

/** Unexpired spent record for disk (`{ back }` when reset time is known, `{ until }` for undated exhaustion) and its restore. */
export function savedSpentOf(l: Pick<Line, 'spent' | 'spentUntil'>, now = Date.now()): { back?: number; until?: number } | undefined {
  if (!l.spent || !finite(l.spentUntil) || l.spentUntil <= now) return undefined
  return l.spent.back !== undefined && l.spent.late === undefined
    ? { back: capAt(l.spentUntil, now, SPENT_BACK_MAX_MS)! } : { until: capAt(l.spentUntil, now, SPENT_HOLD_MS)! }
}
export function restoreSpent(raw: unknown, now = Date.now()): { spent: NonNullable<Line['spent']>; spentUntil: number } | undefined {
  const o = asObject(raw), back = capAt(o?.back, now, SPENT_BACK_MAX_MS), until = capAt(o?.until, now, SPENT_HOLD_MS)
  return back !== undefined ? { spent: { back: Math.min(back, now + SPENT_HOLD_MS), look: 0 }, spentUntil: back }
    : until !== undefined ? { spent: { look: 0 }, spentUntil: until } : undefined
}

export function fileOf(state: LinesState, what: StateFile): string | undefined {
  return what === 'lines' ? state.d.file : what === 'modes' ? state.d.modesFile : what === 'share' ? state.d.sharePolicyFile
    : state.d.file && join(dirname(state.d.file), what === 'picks' ? 'picks.json' : 'plan-consent.json')
}

/** Read a state file with automatic `.bak` recovery on primary corruption and `.v1.json` future-version preservation. */
export function read(state: LinesState, what: StateFile): { ours?: Record<string, unknown>; newer?: Record<string, unknown> } {
  return readState(fileOf(state, what))
}

/** All these files share the same commit result. A refused backup leaves the change pending in flush(). */
export function write(state: LinesState, what: StateFile, opts?: FileRetryOptions): boolean {
  const file = fileOf(state, what)
  if (file === undefined) return true
  if (what === 'consent') {
    const change = () => state.consent.write(opts)
    try {
      // Give a concurrent window a chance to finish its write, except during bounded shutdown.
      const noWait = opts?.maxWaitMs !== undefined
      const saved = state.d.store.withConsentLock?.(change, () => state.consent.withdrawn(), noWait) ?? change()
      if (saved) state.consent.committed()
      return saved
    } catch { return false }
  }
  if (what === 'modes' || what === 'share') {
    const change = () => writeSetting(state, what, file, opts)
    return state.d.store?.withSettingsLock?.(change, opts?.maxWaitMs !== undefined) ?? change()
  }
  return writeState(file, what === 'lines' ? linesBody(state) : { version: 1, picks: [...state.picks] }, undefined, opts)
}

/** An off may have reached the shared file before a busy SQLite database can accept it. */
export function pendingOff(state: LinesState) {
  if (!state.d.store.planStamp || !state.d.file) return false
  const { ours, newer } = readState(state.d.file, { maxWaitMs: 0 })
  const record = [ours, newer].find(row => row?.officialOff === true)
  return record ? record.offBy === 'user' ? 'user' : 'balance' : false
}

/** lines.json: what was learned per line, and the mark of an off (402 or the owner's) endpoints.sqlite has not taken. */
function linesBody(state: LinesState): object {
  const now = Date.now(), lines: Record<string, { limit?: number; score?: number; scoreAt?: number; spent?: { back?: number; until?: number }; rekeyed?: number; chatDenied?: true }> = {}
  for (const [id, l] of state.lines) {
    const spent = state.paid(l) ? undefined : savedSpentOf(l, now), rekeyed = state.replay.seen.get(id)?.rekeyed
    // 哪一刻量的一起存：文件的时间是新的，光存快慢，重启后会被当成刚测的。
    const speed = l.score !== undefined && l.speedAt > 0 && now - l.speedAt <= PACE_KEEP_MS ? { score: Math.round(l.score), scoreAt: l.speedAt } : {}
    lines[id] = { limit: state.limit(l), ...speed, ...l.chatDenied && { chatDenied: true }, ...spent ? { spent } : {}, ...rekeyed ? { rekeyed } : {} }
  }
  // 设置库启动时不可读：保留替身计划外原有账号的限流/快慢/额度记录，防止写入清空 lines.json 和 .bak。
  for (const [id, raw] of Object.entries(state.bootLines ?? {})) {
    if (lines[id]) continue
    const r = asObject(raw)
    if (!r) continue
    const limit = finite(r.limit) && r.limit >= 1 ? Math.round(r.limit) : undefined
    const score = finite(r.score) && (!finite(r.scoreAt) || (r.scoreAt > 0 && now - r.scoreAt <= PACE_KEEP_MS)) ? Math.round(r.score) : undefined
    const scoreAt = score !== undefined && finite(r.scoreAt) && r.scoreAt > 0 ? r.scoreAt : undefined
    const restored = restoreSpent(r.spent, now), spent = restored ? savedSpentOf(restored, now) : undefined
    const rekeyed = state.replay.seen.get(id)?.rekeyed ?? (finite(r.rekeyed) && r.rekeyed > 0 ? Math.round(r.rekeyed) : undefined)
    if (limit !== undefined || score !== undefined || spent || rekeyed || r.chatDenied === true) {
      lines[id] = { ...r.chatDenied === true && { chatDenied: true }, ...limit !== undefined ? { limit } : {}, ...score !== undefined ? { score } : {}, ...scoreAt !== undefined ? { scoreAt } : {}, ...spent ? { spent } : {}, ...rekeyed ? { rekeyed } : {} }
    }
  }
  // 删掉的账号也记着换密钥的时刻：加回来还是这个编号，重启后仍认得。
  for (const [id, { rekeyed }] of state.replay.seen) if (rekeyed && !lines[id]) lines[id] = { rekeyed }
  // A peer flushing usage or shutting down must not erase an off waiting for the database.
  const off = state.offPending || (state.d.store?.planStamp && officialOnIn(state.storedPlan) && officialOnIn(state.plan) && pendingOff(state))
  return { version: 1, lines, ...off ? { officialOff: true, ...off === 'user' ? { offBy: 'user' } : {} } : {} }
}

/** `what` changed: written now, or within `ms` (what changes often). A setting is in force whatever the disk says. */
export function save(state: LinesState, what: StateFile, ms = 0): void {
  if (state.closed || fileOf(state, what) === undefined) return
  state.unsaved.add(what)
  if (ms) later(state, ms)
  else flush(state)
}

/** Write what waits for the disk (`store`: a pending off into endpoints.sqlite too). Never throws: what the disk
 * refuses (busy, read-only, full, a file held open on Windows) is tried again later, and once more at the end.
 * During shutdown (`state.closed` or `opts.disposeMode`), enforces a shared wall-clock retry cap across all files. */
export function flush(state: LinesState, store = false, opts?: FlushOptions): void {
  const bounded = opts?.maxWaitMs !== undefined || opts?.disposeMode === true || (opts?.disposeMode !== false && state.closed)
  const budgetMs = bounded
    ? (opts?.maxWaitMs !== undefined && Number.isFinite(opts.maxWaitMs) ? Math.max(0, opts.maxWaitMs) : DISPOSE_FLUSH_MAX_WAIT_MS)
    : undefined
  const startNs = budgetMs !== undefined ? process.hrtime.bigint() : 0n
  if (store && state.offPending) writeOff(state, bounded)
  const pending = [...state.unsaved]
  for (let i = 0; i < pending.length; i++) {
    const what = pending[i]!
    let writeOpts: FileRetryOptions | undefined
    if (budgetMs !== undefined) {
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000
      const remainingMs = Math.max(0, budgetMs - elapsedMs)
      const leftFiles = pending.length - i
      const perFileMs = leftFiles <= 1 ? remainingMs : Math.floor(remainingMs / leftFiles)
      writeOpts = { maxWaitMs: perFileMs }
    }
    if (write(state, what, writeOpts)) state.unsaved.delete(what)
  }
  if (state.closed) {
    clearTimeout(state.retryTimer)
    state.retryTimer = undefined
    return
  }
  if (state.offPending || state.unsaved.size) {
    later(state)
    return
  }
  state.retries = 0
  clearTimeout(state.retryTimer)
  state.retryTimer = undefined
}

/** One timer for every write that waits: after `ms`, or after a failure 1 s, doubling, at most a minute. */
function later(state: LinesState, ms?: number): void {
  if (state.retryTimer || state.closed) return
  state.retryTimer = setTimeout(() => {
    state.retryTimer = undefined
    const off = state.offPending
    flush(state, true)
    // The off is on disk: the plan in force is the stored one again (its revision too, for the next save).
    if (off && !state.offPending && !state.closed) state.apply()
  }, ms ?? Math.min(60_000, WAIT.diskRetryMs * 2 ** Math.min(state.retries++, 10)))
  state.retryTimer.unref?.()
}

/** Every write of endpoints.sqlite (it throws when the store refuses). An off not there yet rides along unless the
 * owner turns that switch on (`keepOff` false); once a write is in, no off is left to retry. */
export function saveStore(state: LinesState, next: EndpointPlan, keepOff = true): void {
  state.storedPlan = state.normalized(state.d.store.save(state.offPending && keepOff ? offIn(next) : next, state.storedPlan))
  if (!state.offPending) return
  state.offPending = false
  save(state, 'lines')
}

/** Put a pending off into endpoints.sqlite. Read first: a read is how the store finds a lock gone, and a store that
 * could not read (it then serves every line off and says unreadable) is no proof the off is there. */
function writeOff(state: LinesState, bounded: boolean): void {
  const { store } = state.d
  const write = () => {
    const disk = store.read()
    if (store.unreadable === true) return
    const unseen = disk.revision !== state.storedPlan.revision
    state.storedPlan = state.normalized(officialOnIn(disk) ? store.save(offIn(disk)) : disk)
    if (unseen) state.receiptGaps++
    state.offPending = false
    state.unsaved.add('lines')
  }
  try {
    if (bounded && 'withoutWait' in store && typeof store.withoutWait === 'function') store.withoutWait(write)
    else write()
  } catch { /* Keep officialOff in lines.json until SQLite takes the change. */ }
}
