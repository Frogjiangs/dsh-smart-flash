import { createReadStream, lstatSync, mkdtempSync, readdirSync, rmdirSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as idle } from 'node:timers/promises'
import type { LiveSavings, SavingsRow } from './contracts.ts'
import { asObject, follower, readState, withJournalLock, writeState } from './files.ts'
import { isPidAlive } from './harness/pool-lock.mjs'
import { savedTools } from './gateway-grants.ts'
import type { Result } from './lines-types.ts'
import { FLASH_PRICE, providerId, providerName } from './profiles/savings.ts'
import { LOG_DIR, LOG_KEEP_DAYS, LOG_MAX_LINE_BYTES, localDay, logFileOf } from './run-log.ts'
import { DSH, UNNAMED, accountTag, isTransientLedgerError, pastRequests, sameAccount, tag, usageByTool, type Account, type UsageBinding, type UsageRow } from './tool-usage.ts'

const KEEP = 62
const valid = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0
// Local calendar days (not elapsed 24-hour intervals, which drift at DST boundaries).
function dayOf(at: number, offset = 0): number {
  const d = new Date(at)
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() + offset) / 86_400_000
}

// savings.v1.json rows contain only nonnegative safe integers, including counters for unknown providers.
// Text, fractional or nested fields require a separate versioned file. Never write account names here.
// Versions before 0.9.2 read these rows too. They skip what they do not know and add up the rows of a day and a provider.
type Bucket = UsageRow & { rescued: number; warmRead: number; warmMiss: number; warmOutput: number }
type Totals = Map<string, Bucket>
const parts = ['read', 'warmRead', 'warmMiss', 'warmOutput'] as const
function add(totals: Totals, row: Bucket) {
  const key = [row.day, row.provider, row.who, row.acct].join('/'), prior = totals.get(key)
  if (!prior) { totals.set(key, row); return row }
  if (row.who !== undefined) {
    prior.miss = (prior.miss ?? 0) + (row.miss ?? 0)
    prior.output = (prior.output ?? 0) + (row.output ?? 0)
  }
  prior.read += row.read
  prior.rescued += row.rescued
  prior.warmRead += row.warmRead
  prior.warmMiss += row.warmMiss
  prior.warmOutput += row.warmOutput
  return prior
}

const copy = (totals: Totals): Totals => new Map([...totals].map(([key, row]) => [key, { ...row }]))
const counts = ['read', 'rescued', 'warmRead', 'warmMiss', 'warmOutput', 'miss', 'output'] as const
/** Puts what changed in `totals` since `base` on top of `onto`. */
function carry(totals: Totals, base: Totals, onto: Totals) {
  for (const [key, row] of new Map([...base, ...totals])) {
    const now = totals.get(key), was = base.get(key), more = { ...row }
    for (const part of counts) if (row[part] !== undefined) more[part] = (now?.[part] ?? 0) - (was?.[part] ?? 0)
    if (counts.every(part => !more[part])) continue
    const sum = add(onto, more)
    if (counts.every(part => !sum[part])) onto.delete(key)
  }
}

/** `ahead`: days after `day` to keep, which a clock set back or a flight west leaves behind. */
function restore(rows: unknown, day: number, ahead = 0) {
  const totals: Totals = new Map(), unrecognized: { day: number }[] = []
  if (Array.isArray(rows)) for (const raw of rows) {
    const { day: d, provider, read, rescued, warmRead, warmMiss, warmOutput, miss, output, who, acct } = asObject(raw) ?? {}
    if (valid(d) && d <= day + ahead && d > day - KEEP && valid(provider) &&
      valid(read) && valid(rescued) && valid(warmRead) && valid(warmMiss) && valid(warmOutput)) {
      // A newer catalog may own this row. Keep its numeric counters out of v1 totals and tool folding.
      if (!providerName(provider)) {
        unrecognized.push({ ...Object.fromEntries(Object.entries(raw).filter(([, n]) => valid(n))), day: d })
        continue
      }
      const split = valid(who) && valid(acct) && valid(miss) && valid(output)
      add(totals, { day: d, provider, read, rescued, warmRead, warmMiss, warmOutput, ...split && { miss, output, who, acct } })
    }
  }
  return { totals, unrecognized }
}

function period(totals: Totals, from: number, today: number): SavingsRow[] {
  const byProvider = new Map<number, SavingsRow>()
  const { miss, hit, output } = FLASH_PRICE
  for (const row of totals.values()) {
    if (row.day < from || row.day > today) continue
    const { provider, read, rescued, warmRead, warmMiss, warmOutput } = row
    const sum = byProvider.get(provider) ?? { provider: providerName(provider), read: 0, saved: 0, warm: 0, rescued: 0 }
    const cost = (warmRead * hit + warmMiss * miss + warmOutput * output) / 1e6
    sum.read += read
    sum.rescued += rescued
    sum.warm += cost
    sum.saved += read * (miss - hit) / 1e6 - cost
    byProvider.set(provider, sum)
  }
  return [...byProvider.values()].sort((a, b) => b.read - a.read)
}

/** Months that are over are never shown by tool, so their rows become one per day and provider again. */
function fold(totals: Totals, first: number) {
  for (const [key, row] of totals) if (row.day < first && row.who !== undefined) {
    const { miss, output, who, acct, ...rest } = row
    totals.delete(key)
    add(totals, rest)
  }
}

/** Gives days counted before 0.9.2 to the tools their requests came from. What no request explains stays as it is, so the
 * total never changes. A day for which more is found than was counted is left alone. */
function split(totals: Totals, found: Totals, first: number) {
  for (const [key, old] of totals) {
    if (old.who !== undefined || old.day < first) continue
    const rows = [...found.values()].filter(r => r.day === old.day && r.provider === old.provider)
    const sum = (part: typeof parts[number]) => rows.reduce((n, r) => n + r[part], 0)
    if (!rows.length || parts.some(part => sum(part) > old[part])) continue
    for (const part of parts) old[part] -= sum(part)
    // Only DSH's own steps change accounts. How many did was counted when it happened, not guessed from the log.
    for (const row of rows) row.rescued = 0
    const own = rows.find(r => r.who === DSH)
    if (own) { own.rescued = old.rescued; old.rescued = 0 }
    if (!old.rescued && parts.every(part => !old[part])) totals.delete(key)
    for (const row of rows) add(totals, row)
  }
}

/** If the first answer cannot be saved, its log may reach another window first.
 * An empty temporary directory advertises the live writer's cut-off even when
 * the state or lock path is occupied. No request IDs or usage go into the name. */
function pendingStart(root: string, until: number): number {
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const match = /^savings-pending-(\d{1,15})-(\d{1,10})-[\da-zA-Z]{6}$/.exec(entry.name)
      if (!match || !entry.isDirectory()) continue
      const at = Number(match[1]), pid = Number(match[2])
      if (at > 0 && at < until && pid <= 0x7fffffff && isPidAlive(pid)) until = at
    }
  } catch { /* The state folder itself may be unavailable. */ }
  return until
}

export function createSavings(root: string, quota?: (route: string) => string | undefined,
  bindings: () => readonly Account[] = () => [], readLedger: typeof pastRequests = pastRequests) {
  const file = join(root, 'savings.v1.json'), started = Date.now()
  const { ours } = readState(file, { maxWaitMs: 0 })
  let { totals, unrecognized } = restore(ours?.rows, dayOf(started))
  /** What of `totals` the file holds. Another DSH on this folder writes it too, so only the rest is ours to add. */
  let base = copy(totals)
  const replaced = follower(file)
  // Persist the original cut-off even on a quick exit. Only merge a completed import.
  let before = valid(ours?.before) ? ours.before : started
  /** Rows without a tool end here. 0: they have been looked into. An older version leaves this out, and then it is done again. */
  let told = valid(ours?.told) ? ours.told : ours ? started : 0
  let checkpointed = !!ours && valid(ours.before) && valid(ours.told)
  let pendingDir: string | undefined
  let unsaved: LiveSavings['unsaved']
  const firstFailure = new WeakMap<object, UsageBinding>()
  let closed = false, dirty = false, timer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined, retryDelay = 5_000, retries = 0
  let cached: { day: number; tools: string; accounts: readonly Account[]; value: { savings?: LiveSavings } } | undefined
  const monthStart = (now: number) => dayOf(now) - new Date(now).getDate() + 1
  const bound = (id: string) => bindings().find(ep => ep.id === id)
  const attr = (ep: string | undefined, at: number) => {
    const account = ep ? bound(ep) : undefined
    return account && (!account.rekeyed || at >= account.rekeyed) ? accountTag(account) : tag('')
  }

  /** Takes over what the file holds now and keeps what this DSH has counted since. */
  function adopt(saved: Record<string, unknown>) {
    const next = restore(saved.rows, dayOf(Date.now()), 1), kept = copy(next.totals)
    carry(totals, base, kept)
    base = next.totals
    totals = kept
    unrecognized = next.unrecognized
    // Share the first durable cut-off, including while a peer is still scanning.
    if (valid(saved.before) && valid(saved.told)) {
      before = saved.before
      told = saved.told
      checkpointed = true
      if (!dirty && !before && !told) unsaved = undefined
    }
    cached = undefined
  }

  function refreshLocked() {
    const saved = readState(file, { backup: false, maxWaitMs: 0 }).ours
    if (saved) adopt(saved)
    else if (before && !checkpointed) before = pendingStart(root, before)
  }

  function releasePending() {
    if (!pendingDir) return
    try { rmdirSync(pendingDir) } catch { /* Only our empty marker can be removed. */ }
    pendingDir = undefined
  }

  function persist(update: () => boolean, noWait = false) {
    // The lock is a zero-byte SQLite file. Never claim or chmod another file in its place.
    let reason: LiveSavings['unsaved'] = 'write'
    try {
      const lock = lstatSync(file + '.lock', { throwIfNoEntry: false })
      if (lock && (!lock.isFile() || lock.nlink !== 1 || lock.size !== 0)) reason = 'lock'
      else if (withJournalLock(file, update, noWait)) return true
    } catch { /* Usage must never break or retry a chat. */ }
    if (!checkpointed && dirty && !pendingDir && !closed) {
      try { pendingDir = mkdtempSync(join(root, `savings-pending-${started}-${process.pid}-`)) } catch { /* Warn below. */ }
    }
    unsaved = reason
    cached = undefined
    return false
  }

  function saveLocked(next = copy(totals), imported = false): boolean {
    const now = Date.now(), today = dayOf(now)
    for (const [key, row] of next) if (row.day <= today - KEEP) next.delete(key)
    fold(next, monthStart(now))
    const rows = [...next.values(), ...unrecognized.filter(r => r.day > today - KEEP)]
    const checkpoint = { version: 1, before: imported ? 0 : before, told: imported ? 0 : told, rows }
    if (!writeState(file, checkpoint, undefined, { maxWaitMs: 0 })) return false
    before = checkpoint.before
    told = checkpoint.told
    totals = next
    base = copy(next)
    checkpointed = true
    dirty = false
    releasePending()
    unsaved = undefined
    cached = undefined
    clearTimeout(timer)
    timer = undefined
    return true
  }
  function flush(noWait = false) {
    clearTimeout(timer)
    timer = undefined
    if (!dirty) return
    const wrote = persist(() => {
      refreshLocked()
      return saveLocked()
    }, noWait)
    if (!wrote && !closed && dirty) { timer = setTimeout(flush, 60_000); timer.unref?.() }
  }
  function changed() {
    dirty = true
    cached = undefined
    if (!timer) {
      timer = setTimeout(flush, 60_000)
      timer.unref?.()
    }
  }

  function record(into: Totals, at: number, route: string, warm: boolean, rescued: boolean,
    read: number, miss: number, output: number, who: number, acct = tag(''), providerOverride?: number) {
    const provider = providerOverride ?? (providerId(route) || providerId(route, quota?.(route)))
    return add(into, {
      day: dayOf(at), provider, read: warm ? 0 : read, rescued: rescued ? 1 : 0,
      warmRead: warm ? read : 0, warmMiss: warm ? miss : 0, warmOutput: warm ? output : 0,
      miss: warm ? 0 : miss, output: warm ? 0 : output, who, acct,
    })
  }
  function settle(route: string, group: string, result: Result, warm: boolean, step?: object, sentWith?: UsageBinding) {
    if (closed) return
    if (step && !firstFailure.has(step) && (result.state === 'refused' || result.state === 'unknown')) {
      firstFailure.set(step, sentWith ?? { route, group })
    }
    if ((result.state !== 'ok' && !(warm && result.state !== 'unsent')) || !result.usage) return
    // DSH leaves a cache counter out when it is 0.
    const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = result.usage
    if (!valid(inputTokens) || !valid(outputTokens) || !valid(cacheReadTokens) || !valid(cacheWriteTokens)) return
    const first = step && firstFailure.get(step)
    const account = sentWith ?? bindings().find(ep => ep.group === group)
    record(totals, Date.now(), route, warm, !warm && first !== undefined && !sameAccount(first, sentWith ?? { route, group }),
      cacheReadTokens, inputTokens + cacheWriteTokens, outputTokens,
      result.client === undefined ? DSH : result.client ? tag(result.client) : UNNAMED,
      account ? accountTag(account) : tag(group))
    // Settlement precedes the log entry. Publish the first answer and cut-off together
    // so a later DSH cannot see the answer as both history and an unflushed increment.
    const firstWrite = !checkpointed && !dirty
    changed()
    if (firstWrite) flush(true)
  }

  function scheduleRetry() {
    if (closed || retries >= 5 || retryTimer) return
    retries++
    retryTimer = setTimeout(() => { retryTimer = undefined; if (!closed) void backfill().catch(() => {}) }, retryDelay)
    retryDelay = Math.min(60_000, retryDelay * 2)
    retryTimer.unref?.()
  }

  async function backfill(refreshed = false): Promise<void> {
    const first = monthStart(started), fresh = before > 0, until = before || told
    if (!before && !told) return
    await idle()
    if (closed) return
    const imported: Totals = new Map(), cold: Totals = new Map()
    const dir = join(root, LOG_DIR), day = new Date(started)
    const oldest = dayOf(started, 1 - LOG_KEEP_DAYS)
    day.setDate(day.getDate() + 1 - LOG_KEEP_DAYS)
    const oldestLog = logFileOf(localDay(day.getTime())), last = logFileOf(localDay(started))
    const files = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter(e => e.isFile() && /^run-\d{4}-\d{2}-\d{2}\.jsonl$/.test(e.name) && e.name >= oldestLog && e.name <= last)
      .map(e => e.name).sort().slice(-LOG_KEEP_DAYS)
    // The log holds failures for a minute. They can follow the answer on disk.
    type Attempt = { ep: string; route: string; at: number; answer?: Bucket }
    const pending = new Map<string, Attempt>()
    function pair(s: string, next: Attempt) {
      const other = pending.get(s)
      const [failed, ok] = next.answer ? [other, next] : [next, other]
      if (failed && !failed.answer && ok?.answer && failed.at <= ok.at) {
        pending.delete(s)
        const a = bound(failed.ep), b = bound(ok.ep)
        // A current binding cannot prove a past switch across an intervening account change, nor before DSH has told us
        // which key each row uses: two rows may share one.
        const known = a && b && a.route === failed.route && b.route === ok.route && a.key !== undefined && b.key !== undefined
          && failed.at >= (a.rekeyed ?? 0) && ok.at >= (b.rekeyed ?? 0)
        if (failed.ep !== ok.ep && (failed.route !== ok.route || (known && !sameAccount(a, b)))) ok.answer.rescued++
      } else {
        pending.set(s, next)
        if (pending.size > 512) pending.delete(pending.keys().next().value!)
      }
    }
    function consume(line: string) {
      if (!line || line.length > LOG_MAX_LINE_BYTES) return
      const row = asObject(JSON.parse(line))
      if (!row || row.k !== 'req' || typeof row.t !== 'string' || typeof row.route !== 'string' || !row.route) return
      const at = Date.parse(row.t)
      if (!Number.isFinite(at) || at >= until || dayOf(at) < oldest) return
      const { s, ep, route, res, cr = 0, out, in: input } = row, warm = row.purpose === 'cache-warm'
      // Older versions left out zero-cache turns and zero-hit warming. Recover this month's zero-hit chats apart from split.
      const metered = res === 'ok' || (warm && (res === 'unknown' || res === 'cancel' || res === 'fail') && !row.n)
      const ok = metered && (fresh || !warm || row.cr !== undefined) && valid(cr) && valid(input) && valid(out) && cr <= input
      const into = fresh ? imported : !warm && cr === 0 ? (dayOf(at) >= first ? cold : undefined) : imported
      const answer = ok && into
        ? record(into, at, route, warm, false, cr, input - cr, out, DSH, attr(typeof ep === 'string' ? ep : undefined, at))
        : undefined
      if (row.aux || typeof s !== 'string' || typeof ep !== 'string') return
      if (answer && valid(row.hop) && row.hop > 0) pair(s, { ep, route, at, answer })
      else if ((res === 'fail' || res === 'unknown') && !row.hop && !row.n) pair(s, { ep, route, at })
      else if (res === 'ok') pending.delete(s)
    }
    for (const name of files) {
      if (closed) return
      try {
        const stream = createReadStream(join(dir, name), { encoding: 'utf8', highWaterMark: 32 * 1024 })
        let tail = ''
        for await (const chunk of stream) {
          if (closed) return
          const lines = (tail + chunk).split('\n')
          tail = lines.pop()!.slice(0, LOG_MAX_LINE_BYTES + 1)
          for (const line of lines) try { consume(line) } catch { /* skip a torn or invalid row */ }
          await idle()
        }
        if (tail) consume(tail)
      } catch { /* A missing or unreadable log does not invalidate other days. */ }
    }
    try {
      const dir = join(root, 'gateway'), tools = savedTools(dir)
      for await (const { at, client, ep, read, miss, output, provider, acct } of readLedger(join(dir, 'pool.sqlite'), day.setHours(0, 0, 0, 0), until)) {
        if (closed) return
        const account = bound(ep), tool = tools.get(client), route = account?.route ?? ep.replace(/-\d+$/, '')
        const into = fresh ? imported : read === 0 ? (dayOf(at) >= first ? cold : undefined) : imported
        if (into) record(into, at, route, false, false, read, miss, output, tool ? tag(tool) : UNNAMED, acct ?? attr(ep, at), provider)
      }
    } catch (error) {
      // A locked ledger may clear in a moment; keep the original cut-off and do not partially commit page 1.
      if (isTransientLedgerError(error)) { scheduleRetry(); return }
    }
    if (closed) return
    const latest = replaced()
    if (latest) adopt(latest)
    if (!before && !told) return
    if (!files.length && !imported.size && !cold.size && !ours && !checkpointed) { before = told = 0; return }
    // A peer may publish an earlier cut-off while we read. Discard that scan, never the live delta.
    let rescan = false
    const merged = persist(() => {
      refreshLocked()
      if (!before && !told) return true
      if (fresh !== (before > 0) || until !== (before || told)) { rescan = true; return true }
      const next = copy(totals)
      if (fresh) for (const row of imported.values()) add(next, row)
      else {
        split(next, imported, first)
        for (const row of cold.values()) add(next, row)
      }
      // Commit the imported rows and the completed marker together, or keep both pending.
      return saveLocked(next, true)
    })
    if (rescan && !refreshed && !closed) return backfill(true)
    if ((!merged || rescan) && !closed) scheduleRetry()
  }
  const ready = backfill().catch(() => {})
  if (ours && Array.isArray(ours.rows) && totals.size + unrecognized.length !== ours.rows.length) changed()
  return {
    settle, ready,
    /** `connected`: the tools that hold a token now. */
    view(connected: readonly string[] = []): { savings?: LiveSavings } {
      const saved = replaced()
      if (saved) adopt(saved)
      const now = Date.now(), day = dayOf(now), tools = connected.join(), accounts = bindings()
      if (cached?.day === day && cached.tools === tools && cached.accounts === accounts) return cached.value
      const first = monthStart(now), month = period(totals, first, day), week = period(totals, day - 6, day)
      const value = month.length || week.length || unsaved
        ? { savings: { month, week, tools: usageByTool(totals.values(), first, day, connected, accounts), ...unsaved && { unsaved } } } : {}
      cached = { day, tools, accounts, value }
      return value
    },
    dispose() {
      closed = true
      clearTimeout(timer)
      clearTimeout(retryTimer)
      flush()
      releasePending()
    },
  }
}
