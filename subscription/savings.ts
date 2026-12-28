import { createReadStream } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as idle } from 'node:timers/promises'
import type { LiveSavings, SavingsRow } from './contracts.ts'
import { asObject, readState, writeState } from './files.ts'
import type { Result } from './lines-types.ts'
import { FLASH_PRICE, providerId, providerName } from './profiles/savings.ts'
import { LOG_DIR, LOG_KEEP_DAYS, LOG_MAX_LINE_BYTES, localDay, logFileOf } from './run-log.ts'

const KEEP = 62
const valid = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0
// Local calendar days (not elapsed 24-hour intervals, which drift at DST boundaries).
function dayOf(at: number, offset = 0): number {
  const d = new Date(at)
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate() + offset) / 86_400_000
}

type Bucket = {
  day: number; provider: number; read: number; rescued: number
  warmRead: number; warmMiss: number; warmOutput: number
}
type Totals = Map<string, Bucket>
function add(totals: Totals, row: Bucket) {
  const key = row.day + '/' + row.provider, prior = totals.get(key)
  if (!prior) { totals.set(key, row); return row }
  prior.read += row.read
  prior.rescued += row.rescued
  prior.warmRead += row.warmRead
  prior.warmMiss += row.warmMiss
  prior.warmOutput += row.warmOutput
  return prior
}

function restore(rows: unknown, day: number): Totals {
  const totals: Totals = new Map()
  if (Array.isArray(rows)) for (const raw of rows) {
    const { day: d, provider, read, rescued, warmRead, warmMiss, warmOutput } = asObject(raw) ?? {}
    if (valid(d) && d <= day && d > day - KEEP && valid(provider) && providerName(provider) &&
      valid(read) && valid(rescued) && valid(warmRead) && valid(warmMiss) && valid(warmOutput)) {
      add(totals, { day: d, provider, read, rescued, warmRead, warmMiss, warmOutput })
    }
  }
  return totals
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

export function createSavings(root: string, quota?: (route: string) => string | undefined,
  account?: (ep: string) => string | undefined) {
  const file = join(root, 'savings.v1.json'), started = Date.now()
  const { ours } = readState(file, { maxWaitMs: 0 })
  const totals = restore(ours?.rows, dayOf(started))
  // Persist the original cut-off even on a quick exit. Only merge a completed import.
  let before = valid(ours?.before) ? ours.before : started
  const firstFailure = new WeakMap<object, string>()
  let closed = false, dirty = false, timer: ReturnType<typeof setTimeout> | undefined
  let cached: { day: number; value: { savings?: LiveSavings } } | undefined

  function flush() {
    timer = undefined
    if (!dirty) return
    const today = dayOf(Date.now())
    for (const [key, row] of totals) if (row.day <= today - KEEP) totals.delete(key)
    if (writeState(file, { version: 1, before, rows: [...totals.values()] }, undefined, { maxWaitMs: 0 })) dirty = false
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
    read: number, miss: number, output: number) {
    const provider = providerId(route) || providerId(route, quota?.(route))
    return add(into, {
      day: dayOf(at), provider, read: warm ? 0 : read, rescued: rescued ? 1 : 0,
      warmRead: warm ? read : 0, warmMiss: warm ? miss : 0, warmOutput: warm ? output : 0,
    })
  }
  function settle(route: string, group: string, result: Result, warm: boolean, step?: object) {
    if (closed) return
    if (step && !firstFailure.has(step) && (result.state === 'refused' || result.state === 'unknown')) {
      firstFailure.set(step, group)
    }
    if (result.state !== 'ok' || !result.usage) return
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens = 0 } = result.usage
    if (!valid(inputTokens) || !valid(outputTokens) || !valid(cacheReadTokens) || !valid(cacheWriteTokens)) return
    const first = step && firstFailure.get(step)
    record(totals, Date.now(), route, warm, !warm && first !== undefined && first !== group,
      cacheReadTokens, inputTokens + cacheWriteTokens, outputTokens)
    changed()
  }

  async function backfill() {
    if (!before) return
    await idle()
    if (closed) return
    const imported: Totals = new Map()
    const dir = join(root, LOG_DIR), day = new Date(started)
    const oldest = dayOf(started, 1 - LOG_KEEP_DAYS)
    day.setDate(day.getDate() + 1 - LOG_KEEP_DAYS)
    const first = logFileOf(localDay(day.getTime())), last = logFileOf(localDay(started))
    const files = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter(e => e.isFile() && /^run-\d{4}-\d{2}-\d{2}\.jsonl$/.test(e.name) && e.name >= first && e.name <= last)
      .map(e => e.name).sort().slice(-LOG_KEEP_DAYS)
    // The log holds failures for a minute. They can follow the answer on disk.
    type Attempt = { ep: string; route: string; at: number; answer?: Bucket }
    const pending = new Map<string, Attempt>()
    function pair(s: string, next: Attempt) {
      const other = pending.get(s)
      const [failed, ok] = next.answer ? [other, next] : [next, other]
      if (failed && !failed.answer && ok?.answer && failed.at <= ok.at) {
        pending.delete(s)
        const a = account?.(failed.ep), b = account?.(ok.ep)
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
      if (!Number.isFinite(at) || at >= before || dayOf(at) < oldest) return
      const { s, ep, route, res, cr, out, in: input } = row
      const answer = res === 'ok' && valid(cr) && valid(input) && valid(out) && cr <= input
        ? record(imported, at, route, row.purpose === 'cache-warm', false, cr, input - cr, out) : undefined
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
    if (closed) return
    for (const row of imported.values()) add(totals, row)
    before = 0
    if (files.length || ours) changed()
  }
  const ready = backfill().catch(() => {})
  if (ours && Array.isArray(ours.rows) && totals.size !== ours.rows.length) changed()
  return {
    settle, ready,
    view(): { savings?: LiveSavings } {
      const now = Date.now(), day = dayOf(now)
      if (cached?.day === day) return cached.value
      const month = period(totals, day - new Date(now).getDate() + 1, day)
      const week = period(totals, day - 6, day)
      const value = month.length || week.length ? { savings: { month, week } } : {}
      cached = { day, value }
      return value
    },
    dispose() {
      closed = true
      clearTimeout(timer)
      flush()
    },
  }
}
