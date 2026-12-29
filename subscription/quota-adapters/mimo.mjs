import { isCount, isRecord, normalizeWindow, parseUtc, readMeter, shapeOf } from './window.mjs'

// Advance one calendar month, clamping a month-end anchor to the last valid day.
function isMonthly(start, end) {
  const next = new Date(start)
  const day = next.getUTCDate()
  next.setUTCMonth(next.getUTCMonth() + 1, 1)
  const last = new Date(next)
  last.setUTCMonth(last.getUTCMonth() + 1, 0)
  next.setUTCDate(Math.min(day, last.getUTCDate()))
  return end === next.getTime()
}

function parse(data, observedAt, diff) {
  function invalid(path, expected, value) {
    diff?.(path, expected, shapeOf(value))
    return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE' })
  }
  if (data.object !== 'token_plan') return invalid('object', 'consistent', data.object)
  if (typeof data.plan_code !== 'string' || !data.plan_code.trim()) return invalid('plan_code', 'string', data.plan_code)
  for (const key of ['auto_renew', 'claw_enabled']) {
    if (typeof data[key] !== 'boolean') return invalid(key, 'boolean', data[key])
  }
  const { period, quota } = data
  if (!isRecord(period)) return invalid('period', 'object', period)
  const start = parseUtc(period.start_at)
  const end = parseUtc(period.end_at)
  if (start === undefined) return invalid('period.start_at', 'utc', period.start_at)
  if (end === undefined) return invalid('period.end_at', 'utc', period.end_at)
  if (end <= start) return invalid('period', 'consistent', period)
  if (!isRecord(quota)) return invalid('quota', 'object', quota)
  const { total_credits: limit, used_credits: used, remaining_credits: remaining } = quota
  if (!isCount(limit) || !limit) return invalid('quota.total_credits', 'positive-integer', limit)
  if (!isCount(used)) return invalid('quota.used_credits', 'integer', used)
  if (!isCount(remaining)) return invalid('quota.remaining_credits', 'integer', remaining)
  const window = normalizeWindow({
    key: isMonthly(start, end) ? 'monthly' : 'period',
    kind: 'anchored', unit: 'credits', scope: 'account', used, limit, remaining, resetMs: end,
  })
  if (!window) return invalid('quota.remaining_credits', 'consistent', remaining)
  const reading = { observedAt, windows: Object.freeze([window]) }
  if (observedAt < start || observedAt >= end)
    return Object.freeze({ ...reading, state: 'partial', reason: 'STALE_PERIOD', spendPolicy: 'unknown' })
  if (window.status === 'exhausted')
    return Object.freeze({ ...reading, state: 'exhausted', reason: 'QUOTA_EXHAUSTED', spendPolicy: 'balance-denied' })
  return Object.freeze({ ...reading, state: 'measured', spendPolicy: 'balance-denied' })
}

const MIMO_VARIANTS = new Set(['cn-personal', 'sgp-personal', 'ams-personal'])

/** @type {import('./types.mjs').QuotaAdapter<'mimo'>} */
export const mimoAdapter = Object.freeze({
  id: 'mimo',
  read: ctx => readMeter(ctx, MIMO_VARIANTS.has(ctx?.variant) ? ctx.variant : 'cn-personal', 'token-plan', parse),
})
export default mimoAdapter
