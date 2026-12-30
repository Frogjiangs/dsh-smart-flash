import { createReadStream } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as idle } from 'node:timers/promises'
import type { LiveSavings, SavingsRow } from './contracts.ts'
import { asObject, readState, writeState } from './files.ts'
import { savedTools } from './gateway-grants.ts'
import type { Result } from './lines-types.ts'
import { FLASH_PRICE, providerId, providerName } from './profiles/savings.ts'
import { LOG_DIR, LOG_KEEP_DAYS, LOG_MAX_LINE_BYTES, localDay, logFileOf } from './run-log.ts'
import { DSH, UNNAMED, accountTag, isTransientLedgerError, pastRequests, tag, usageByTool, type Account, type UsageBinding, type UsageRow } from './tool-usage.ts'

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

function restore(rows: unknown, day: number) {
  const totals: Totals = new Map(), unrecognized: { day: number }[] = []
  if (Array.isArray(rows)) for (const raw of rows) {
    const { day: d, provider, read, rescued, warmRead, warmMiss, warmOutput, miss, output, who, acct } = asObject(raw) ?? {}
    if (valid(d) && d <= day && d > day - KEEP && valid(provider) &&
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

export function createSavings(root: string, quota?: (route: string) => string | undefined,
  bindings: () => readonly Account[] = () => [], readLedger: typeof pastRequests = pastRequests) {
  const file = join(root, 'savings.v1.json'), started = Date.now()
  const { ours } = readState(file, { maxWaitMs: 0 })
  const { totals, unrecognized } = restore(ours?.rows, dayOf(started))
  // Persist the original cut-off even on a quick exit. Only merge a completed import.
  let before = valid(ours?.before) ? ours.before : started
  /** Rows without a tool end here. 0: they have been looked into. An older version leaves this out, and then it is done again. */
  let told = valid(ours?.told) ? ours.told : ours ? started : 0
  const firstFailure = new WeakMap<object, string>()
  let closed = false, dirty = false, timer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined, retryDelay = 5_000, retries = 0
  let cached: { day: number; tools: string; accounts: readonly Account[]; value: { savings?: LiveSavings } } | undefined
  const monthStart = (now: number) => dayOf(now) - new Date(now).getDate() + 1
  const bound = (id: string) => bindings().find(ep => ep.id === id)
  const attr = (ep: string | undefined, at: number) => {
    const account = ep ? bound(ep) : undefined
    return account && (!account.rekeyed || at >= account.rekeyed) ? accountTag(account) : tag('')
  }

  function flush() {
    timer = undefined
    if (!dirty) return
    const now = Date.now(), today = dayOf(now)
    for (const [key, row] of totals) if (row.day <= today - KEEP) totals.delete(key)
    fold(totals, monthStart(now))
    const rows = [...totals.values(), ...unrecognized.filter(r => r.day > today - KEEP)]
    if (writeState(file, { version: 1, before, told, rows }, undefined, { maxWaitMs: 0 })) dirty = false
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
      firstFailure.set(step, group)
    }
    if ((result.state !== 'ok' && !(warm && result.state !== 'unsent')) || !result.usage) return
    // DSH leaves a cache counter out when it is 0.
    const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0 } = result.usage
    if (!valid(inputTokens) || !valid(outputTokens) || !valid(cacheReadTokens) || !valid(cacheWriteTokens)) return
    const first = step && firstFailure.get(step)
    const account = sentWith ?? bindings().find(ep => ep.group === group)
    record(totals, Date.now(), route, warm, !warm && first !== undefined && first !== group,
      cacheReadTokens, inputTokens + cacheWriteTokens, outputTokens,
      result.client === undefined ? DSH : result.client ? tag(result.client) : UNNAMED,
      account ? accountTag(account) : tag(group))
    changed()
  }

  function scheduleRetry() {
    if (closed || retries >= 5 || retryTimer) return
    retries++
    retryTimer = setTimeout(() => { retryTimer = undefined; if (!closed) void backfill().catch(() => {}) }, retryDelay)
    retryDelay = Math.min(60_000, retryDelay * 2)
    retryTimer.unref?.()
  }

  async function backfill() {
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
        const a = bound(failed.ep)?.group, b = bound(ok.ep)?.group
        if (failed.ep !== ok.ep && (failed.route !== ok.route || (a && b && a !== b))) ok.answer.rescued++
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
    if (fresh) for (const row of imported.values()) add(totals, row)
    else {
      split(totals, imported, first)
      for (const row of cold.values()) add(totals, row)
    }
    before = told = 0
    if (files.length || imported.size || cold.size || ours) changed()
  }
  const ready = backfill().catch(() => {})
  if (ours && Array.isArray(ours.rows) && totals.size + unrecognized.length !== ours.rows.length) changed()
  return {
    settle, ready,
    /** `connected`: the tools that hold a token now. */
    view(connected: readonly string[] = []): { savings?: LiveSavings } {
      const now = Date.now(), day = dayOf(now), tools = connected.join(), accounts = bindings()
      if (cached?.day === day && cached.tools === tools && cached.accounts === accounts) return cached.value
      const first = monthStart(now), month = period(totals, first, day), week = period(totals, day - 6, day)
      const value = month.length || week.length
        ? { savings: { month, week, tools: usageByTool(totals.values(), first, day, connected, accounts) } } : {}
      cached = { day, tools, accounts, value }
      return value
    },
    dispose() {
      closed = true
      clearTimeout(timer)
      clearTimeout(retryTimer)
      flush()
    },
  }
}
