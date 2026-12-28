import { isCount, isRecord, normalizeWindow, parseIso, parseUnixMs, readMeter, shapeOf } from './window.mjs'

const textWindows = /** @type {const} */ ([['dailyInputTokens', 'daily'], ['weeklyInputTokens', 'weekly']])

function parse(data, observedAt, diff) {
  const windows = []
  let malformed = false
  let stale = false, periodEnd
  let degraded = data.degraded === true
  function invalid(path, expected, value) {
    malformed = true
    diff?.(path, expected, shapeOf(value))
  }

  const { limits, period, routing } = data
  if (!isRecord(limits)) invalid('limits', 'object', limits)
  if (!isRecord(period)) invalid('period', 'object', period)
  else if (period.currentPeriodEnd !== null) {
    const end = parseIso(period.currentPeriodEnd)
    if (end === undefined) invalid('period.currentPeriodEnd', 'iso', period.currentPeriodEnd)
    else if (end <= observedAt) stale = true
    else periodEnd = end
  }
  if (data.degraded !== undefined && typeof data.degraded !== 'boolean')
    invalid('degraded', 'boolean', data.degraded)

  // The period end and the independent image bucket are not text limits.
  for (const [field, key] of textWindows) {
    const limit = limits?.[field]
    const w = data[field]
    if (limit === null && w === null) continue
    if (!isCount(limit) || limit === 0) invalid('limits.' + field, 'positive-integer', limit)
    if (!isRecord(w)) {
      invalid(field, 'object', w)
      continue
    }
    if (w.degraded === true) degraded = true
    else if (w.degraded !== undefined && w.degraded !== false) invalid(field + '.degraded', 'boolean', w.degraded)
    const { used, remaining, percentUsed } = w
    const resetMs = parseUnixMs(w.resetAt)
    if (!isCount(used)) invalid(field + '.used', 'integer', used)
    else if (!isCount(remaining)) invalid(field + '.remaining', 'integer', remaining)
    else if (!Number.isFinite(percentUsed) || percentUsed < 0)
      invalid(field + '.percentUsed', 'fraction', percentUsed)
    else if (resetMs === undefined) invalid(field + '.resetAt', 'timestamp-ms', w.resetAt)
    else {
      const window = normalizeWindow({ key, kind: 'fixed', unit: 'tokens', scope: 'account',
        used, limit, remaining, percentUsed, resetMs, allowOverOne: true })
      if (!window) invalid(field, 'consistent', w)
      else {
        if (resetMs <= observedAt) stale = true
        windows.push(window)
      }
    }
  }

  const isolated = data.active === true && data.state === 'active' && data.allowOverage === false &&
    (!Object.hasOwn(data, 'spendPolicy') || data.spendPolicy === 'subscription-only') &&
    isRecord(routing) && routing.paidSpendPolicyAllowsBalance === false
  const quotaReady = isolated && routing.recommendedMode === 'subscription' && routing.subscriptionQuotaAvailable === true
  if (!quotaReady) {
    for (const [path, expected, value] of [
      ['active', 'boolean', data.active], ['state', 'string', data.state], ['allowOverage', 'boolean', data.allowOverage],
      ['routing.recommendedMode', 'string', routing?.recommendedMode],
      ['routing.subscriptionQuotaAvailable', 'boolean', routing?.subscriptionQuotaAvailable],
      ['routing.paidSpendPolicyAllowsBalance', 'boolean', routing?.paidSpendPolicyAllowsBalance],
    ]) if (typeof value !== expected) diff?.(path, expected, shapeOf(value))
  }
  const reading = { observedAt, windows: Object.freeze(windows), spendPolicy: 'balance-allowed' }
  if (malformed || !windows.length)
    return Object.freeze({ ...reading, state: 'schema', reason: degraded ? 'DEGRADED' : 'INVALID_WINDOW' })
  if (stale) return Object.freeze({ ...reading, state: 'partial', reason: 'STALE_PERIOD' })
  if (!isolated || degraded)
    return Object.freeze({ ...reading, state: 'partial', reason: degraded ? 'DEGRADED' : 'SUBSCRIPTION_UNPROVEN' })
  if (windows.some(w => w.status === 'exhausted'))
    return Object.freeze({ ...reading, state: 'exhausted', reason: 'QUOTA_EXHAUSTED', spendPolicy: 'balance-denied' })
  if (!quotaReady)
    return Object.freeze({ ...reading, state: 'partial', reason: 'SUBSCRIPTION_UNPROVEN' })
  // Only a complete live response produces proof. A local preference cannot create it.
  const validUntil = Math.min(periodEnd ?? Infinity, ...windows.map(w => Date.parse(w.resetsAt)))
  const proof = Object.freeze({ state: data.state, spendPolicy: 'subscription-only', validUntil })
  return Object.freeze({ ...reading, state: 'measured', spendPolicy: 'balance-denied', proof })
}

/** @type {import('./types.mjs').QuotaAdapter<'nanogpt'>} */
export const nanoGPTAdapter = Object.freeze({
  id: 'nanogpt',
  read: ctx => readMeter(ctx, 'subscription-only', 'usage', parse),
})
export default nanoGPTAdapter
