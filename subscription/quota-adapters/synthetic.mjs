import { isRecord, readMeter } from './window.mjs'
import { isWindowExpired, normalizeResetIso } from './reset.mjs'

export const SYNTHETIC_QUOTAS_PATH = '/v2/quotas'

const validNumber = x => Number.isFinite(x) && x >= 0
const num = v => (typeof v === 'string' && v.trim() ? Number(v) : v)
const amount = v => { const n = num(v); return validNumber(n) ? n : undefined }
const credit = v => { const n = num(v); return Number.isFinite(n) ? Math.max(0, n) : undefined }
const windowAvailable = (w, now) => w.status === 'ok' && w.percent < 100 && !isWindowExpired(w, now)

function usageWindow(key, used, cap, resetAt, exceeded) {
  used = amount(used)
  cap = amount(cap)
  if (used === undefined || !cap) return
  const resetsAt = normalizeResetIso(resetAt)
  return {
    key,
    percent: Math.min(100, used / cap * 100),
    ...(resetsAt ? { resetsAt } : {}),
    status: exceeded === true || used >= cap ? 'rate-limited' : 'ok',
  }
}

/**
 * A Synthetic weekly limit (`planWeeklyLimit`, or `weeklyTokenLimit` before it).
 * Regenerates 2% every 202 minutes; `nextRegenAt` is kept only once exhausted so a
 * full or partial window with a past `nextRegenAt` is never mistaken for expired.
 */
function syntheticWeek(w) {
  const left = isRecord(w) ? credit(w.percentRemaining) : undefined
  if (left === undefined) return
  const percent = Math.min(100, Math.max(0, 100 - left))
  const out = percent >= 100
  const resetsAt = out ? normalizeResetIso(w.nextRegenAt) : undefined
  return {
    key: 'weekly',
    percent,
    ...(resetsAt ? { resetsAt } : {}),
    status: out ? 'rate-limited' : 'ok',
  }
}

/** The 5-hour limit next to `weeklyTokenLimit` (`rollingFiveHourLimit`, in requests). */
function syntheticHours(r) {
  if (!isRecord(r)) return
  const left = credit(r.remaining)
  const max = amount(r.max)
  if (left === undefined || !(max > 0)) return
  const out = left <= 0
  return usageWindow('rolling', Math.max(0, max - left), max, out ? r.nextTickAt : undefined, out)
}

/**
 * Pure 0.6.14-compatible 3-generation parser for `GET /v2/quotas`:
 * 1) `planWeeklyLimit` (newest),
 * 2) `rollingFiveHourLimit` + `weeklyTokenLimit` (intermediate),
 * 3) `subscription` (legacy 5-hour requests).
 */
export function parseSyntheticQuotas(data, now = Date.now()) {
  const plan = syntheticWeek(data?.planWeeklyLimit)
  if (plan) return { eligible: windowAvailable(plan, now), windows: [plan] }
  const windows = [syntheticHours(data?.rollingFiveHourLimit), syntheticWeek(data?.weeklyTokenLimit)].filter(Boolean)
  if (windows.length) return { eligible: windows.every(w => windowAvailable(w, now)), windows }
  const s = data?.subscription
  const window = usageWindow('rolling', s?.requests, s?.limit, s?.renewsAt)
  if (window) return { eligible: window.status === 'ok' && !isWindowExpired(window, now), windows: [window] }
  return undefined
}

function toReadingWindow(w) {
  const status = w.status === 'rate-limited' || w.percent >= 100 ? 'exhausted' : 'ok'
  if (w.key === 'weekly') {
    return Object.freeze({
      key: 'weekly',
      kind: 'regenerating',
      unit: 'percent',
      scope: 'account',
      percent: w.percent,
      status,
      ...(w.resetsAt ? { nextRefillAt: w.resetsAt } : {}),
    })
  }
  return Object.freeze({
    key: 'rolling',
    kind: 'rolling',
    unit: 'requests',
    scope: 'account',
    percent: w.percent,
    status,
    ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
  })
}

function parseReading(data, observedAt, diff) {
  const parsed = parseSyntheticQuotas(data, observedAt)
  if (!parsed) {
    diff?.('body', 'object', 'invalid')
    return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE' })
  }
  const windows = Object.freeze(parsed.windows.map(toReadingWindow))
  // `/v2/quotas` does not prove isolation from Synthetic's separate PAYG offering.
  const base = { observedAt, windows, spendPolicy: 'unknown' }
  if (windows.some(w => w.status === 'exhausted')) {
    return Object.freeze({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
  }
  if (!parsed.eligible) {
    return Object.freeze({ ...base, state: 'partial', reason: 'STALE_PERIOD' })
  }
  return Object.freeze({ ...base, state: 'measured' })
}

/** @type {import('./types.mjs').QuotaAdapter<'synthetic'>} */
export const syntheticAdapter = Object.freeze({
  id: 'synthetic',
  read: ctx => readMeter(ctx, 'default', 'quotas', parseReading),
})

export default syntheticAdapter
