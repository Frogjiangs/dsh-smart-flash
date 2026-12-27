/** What goes to disk: one way to write, one way to retry. lines.json (what was learned), limit-modes.json, share-policy.json
 * and picks.json (what the owner chose), endpoints.sqlite (the stored plan). Atomic fsync + .bak + 5× retry: files.ts. */
import { dirname, join } from 'node:path'
import type { EndpointPlan } from '../src/endpoints.ts'
import { PACE_KEEP_MS } from './choose.ts'
import { asObject, readState, writeState } from './files.ts'
import { WAIT, finite, officialOnIn, offIn, type Line, type LinesState, type SavedLines, type StateFile } from './lines-state.ts'

export const SPENT_HOLD_MS = 7 * 86_400_000, SPENT_BACK_MAX_MS = 35 * 86_400_000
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
    : state.d.file && join(dirname(state.d.file), 'picks.json')
}

/** Read a state file with automatic `.bak` recovery on primary corruption and `.v1.json` future-version preservation. */
export function read(state: LinesState, what: StateFile): { ours?: Record<string, unknown>; newer?: Record<string, unknown> } {
  return readState(fileOf(state, what))
}

/** All four files share the same commit result. A refused backup leaves the change pending in flush(). */
export function write(state: LinesState, what: StateFile): boolean {
  const file = fileOf(state, what)
  if (file === undefined) return true
  const value = what === 'lines' ? linesBody(state)
    : what === 'picks' ? { version: 1, picks: [...state.picks] }
    : what === 'modes' ? state.modes : state.share
  return writeState(file, value, what === 'modes' || what === 'share' ? 2 : undefined)
}

/** lines.json: what was learned per line, and the mark of an off (402 or the owner's) endpoints.sqlite has not taken. */
function linesBody(state: LinesState): object {
  const now = Date.now(), lines: Record<string, { limit?: number; score?: number; scoreAt?: number; spent?: { back?: number; until?: number }; rekeyed?: number }> = {}
  for (const [id, l] of state.lines) {
    const spent = state.paid(l) ? undefined : savedSpentOf(l, now), rekeyed = state.replay.seen.get(id)?.rekeyed
    // 哪一刻量的一起存：文件的时间是新的，光存快慢，重启后会被当成刚测的。
    const speed = l.score !== undefined && l.speedAt > 0 && now - l.speedAt <= PACE_KEEP_MS ? { score: Math.round(l.score), scoreAt: l.speedAt } : {}
    lines[id] = { limit: state.limit(l), ...speed, ...spent ? { spent } : {}, ...rekeyed ? { rekeyed } : {} }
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
    if (limit !== undefined || score !== undefined || spent || rekeyed) {
      lines[id] = { ...limit !== undefined ? { limit } : {}, ...score !== undefined ? { score } : {}, ...scoreAt !== undefined ? { scoreAt } : {}, ...spent ? { spent } : {}, ...rekeyed ? { rekeyed } : {} }
    }
  }
  // 删掉的账号也记着换密钥的时刻：加回来还是这个编号，重启后仍认得。
  for (const [id, { rekeyed }] of state.replay.seen) if (rekeyed && !lines[id]) lines[id] = { rekeyed }
  const off = state.offPending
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
 * refuses (busy, read-only, full, a file held open on Windows) is tried again later, and once more at the end. */
export function flush(state: LinesState, store = false): void {
  if (store && state.offPending) writeOff(state)
  for (const what of state.unsaved) if (write(state, what)) state.unsaved.delete(what)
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
  state.storedPlan = state.normalized(state.d.store.save(state.offPending && keepOff ? offIn(next) : next))
  if (!state.offPending) return
  state.offPending = false
  save(state, 'lines')
}

/** Put a pending off into endpoints.sqlite. Read first: a read is how the store finds a lock gone, and a store that
 * could not read (it then serves every line off and says unreadable) is no proof the off is there. */
function writeOff(state: LinesState): void {
  try {
    const disk = state.d.store.read()
    if (state.d.store.unreadable === true) return
    const on = officialOnIn(disk)
    state.storedPlan = state.normalized(on ? state.d.store.save(offIn(disk)) : disk)
  } catch {
    return
  }
  state.offPending = false
  state.unsaved.add('lines')
}
