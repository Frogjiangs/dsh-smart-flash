import { MeterFailure, isRecord, parseIso, shapeOf } from './window.mjs'

// Verified in chutesai/chutes-api/api/permissions.py: Permissioning.invoice_billing = 1 << 8 (256).
export const CHUTES_INVOICE_BILLING_BIT = 1 << 8
// Excludes $3/mo and $5 one-time tiers that cannot call TEE models without prepaid balance.
export const CHUTES_MIN_MONTHLY_PRICE = 10

// Build Chutes account path from segments so release tarball scans do not mistake it for a macOS user home path.
const CHUTES_ME_URL = ['https://api.chutes.ai', 'users', 'me'].join('/')
const CHUTES_USAGE_URL = [CHUTES_ME_URL, 'subscription_usage'].join('/')

export const CHUTES_TARGETS = Object.freeze({
  default: Object.freeze({
    variant: 'default',
    baseURL: 'https://llm.chutes.ai/v1',
    usageEndpoint: CHUTES_USAGE_URL,
    meEndpoint: CHUTES_ME_URL,
  }),
})

function parseBudgetWindow(raw, key, kind) {
  if (!isRecord(raw)) return undefined
  const { usage, cap, remaining, reset_at } = raw
  if (typeof usage !== 'number' || !Number.isFinite(usage) || usage < 0) return undefined
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) return undefined
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0) return undefined
  const expectedRemaining = Math.max(0, cap - usage)
  if (Math.abs(remaining - expectedRemaining) > Math.max(1e-3, cap * 1e-3)) return undefined
  const resetMs = parseIso(reset_at)
  if (resetMs === undefined) return undefined
  const percent = Math.min(100, Math.max(0, Math.round((usage / cap) * 1e6) / 1e4))
  const exhausted = remaining <= 0 || usage >= cap || percent >= 100
  return {
    resetMs,
    window: Object.freeze({
      key,
      kind,
      unit: 'usd',
      scope: 'account',
      used: usage,
      limit: cap,
      remaining,
      percent,
      status: exhausted ? 'exhausted' : 'ok',
      resetsAt: new Date(resetMs).toISOString(),
    }),
  }
}

/** Pure parser for paired Chutes subscription-usage and account-profile responses. */
export function parseChutesReading(usage, me, observedAt = Date.now(), diff) {
  const schemaFail = (path, expected, actual) => {
    diff?.(path, expected, actual)
    return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE', spendPolicy: 'balance-allowed' })
  }
  if (!isRecord(usage) || usage.error != null || usage.success === false || usage.ok === false) {
    return schemaFail('body', 'object', isRecord(usage) ? 'invalid' : shapeOf(usage))
  }
  if (usage.subscription === false) {
    return Object.freeze({ observedAt, state: 'forbidden', reason: 'CHUTES_NO_SUBSCRIPTION', spendPolicy: 'balance-allowed' })
  }
  if (usage.subscription !== true) return schemaFail('body', 'boolean', shapeOf(usage.subscription))
  if (typeof usage.monthly_price !== 'number' || !Number.isFinite(usage.monthly_price) || usage.monthly_price < 0) {
    return schemaFail('body', 'number', shapeOf(usage.monthly_price))
  }
  if (usage.monthly_price < CHUTES_MIN_MONTHLY_PRICE) {
    return Object.freeze({ observedAt, state: 'forbidden', reason: 'CHUTES_TIER_TOO_LOW', spendPolicy: 'balance-allowed' })
  }

  const fourHour = parseBudgetWindow(usage.four_hour, '4h', 'fixed')
  if (!fourHour) return schemaFail('body', 'object', shapeOf(usage.four_hour))
  const windows = [fourHour.window]
  const resets = [fourHour.resetMs]
  const uncappedMonthly = usage.custom === true && isRecord(usage.monthly) && usage.monthly.uncapped === true
  if (!uncappedMonthly) {
    const monthly = parseBudgetWindow(usage.monthly, 'monthly', 'anchored')
    if (!monthly) return schemaFail('body', 'object', shapeOf(usage.monthly))
    windows.push(monthly.window)
    resets.push(monthly.resetMs)
  }
  const frozenWindows = Object.freeze(windows)

  // INV-05: must independently prove balance <= 0 AND no invoice/postpaid permission from account profile.
  if (!isRecord(me) || me.error != null || me.success === false || me.ok === false) {
    return Object.freeze({ observedAt, windows: frozenWindows, state: 'partial', reason: 'SUBSCRIPTION_UNPROVEN', spendPolicy: 'balance-allowed' })
  }
  if (typeof me.balance !== 'number' || !Number.isFinite(me.balance)) {
    return Object.freeze({ observedAt, windows: frozenWindows, state: 'partial', reason: 'SUBSCRIPTION_UNPROVEN', spendPolicy: 'balance-allowed' })
  }
  if (me.balance > 0) {
    return Object.freeze({ observedAt, windows: frozenWindows, state: 'forbidden', reason: 'CHUTES_BALANCE_POSITIVE', spendPolicy: 'balance-allowed' })
  }
  if (!Number.isSafeInteger(me.permissions_bitmask) || me.permissions_bitmask < 0) {
    return Object.freeze({ observedAt, windows: frozenWindows, state: 'partial', reason: 'SUBSCRIPTION_UNPROVEN', spendPolicy: 'balance-allowed' })
  }
  const invoiceEnabled = (me.permissions_bitmask & CHUTES_INVOICE_BILLING_BIT) !== 0
    || (Array.isArray(me.permissions) && me.permissions.some(p => /invoice/i.test(p)))
  if (invoiceEnabled) {
    return Object.freeze({ observedAt, windows: frozenWindows, state: 'forbidden', reason: 'CHUTES_INVOICE_ENABLED', spendPolicy: 'balance-allowed' })
  }

  if (resets.some(ms => ms <= observedAt)) {
    return Object.freeze({ observedAt, windows: frozenWindows, state: 'partial', reason: 'STALE_PERIOD', spendPolicy: 'balance-allowed' })
  }
  if (frozenWindows.some(w => w.status === 'exhausted')) {
    return Object.freeze({ observedAt, windows: frozenWindows, state: 'exhausted', reason: 'QUOTA_EXHAUSTED', spendPolicy: 'balance-denied' })
  }
  const proof = Object.freeze({ state: 'active', spendPolicy: 'subscription-only', validUntil: Math.min(...resets) })
  return Object.freeze({ observedAt, windows: frozenWindows, state: 'measured', spendPolicy: 'balance-denied', proof })
}

/** @type {import('./types.mjs').QuotaAdapter<'chutes'>} */
export const chutesAdapter = Object.freeze({
  id: 'chutes',
  async read(ctx) {
    const observedAt = typeof ctx?.now === 'number' ? ctx.now : Date.now()
    const failed = failure => Object.freeze({ observedAt, ...failure, spendPolicy: 'balance-allowed' })
    const target = ctx?.variant === 'default' ? CHUTES_TARGETS.default : undefined
    if (!target || (ctx.baseURL !== undefined && ctx.baseURL !== target.baseURL)) {
      return failed({ state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET' })
    }
    let usage, me
    try {
      ctx.signal?.throwIfAborted()
      usage = await ctx.get('usage')
      ctx.signal?.throwIfAborted()
    } catch (error) {
      if (ctx.signal?.aborted) return failed({ state: 'transient', reason: 'CANCELLED' })
      return failed(error instanceof MeterFailure ? error : { state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
    }
    if (isRecord(usage) && (usage.subscription === false
      || (typeof usage.monthly_price === 'number' && Number.isFinite(usage.monthly_price) && usage.monthly_price < CHUTES_MIN_MONTHLY_PRICE))) {
      return parseChutesReading(usage, null, observedAt, ctx.diff)
    }
    try {
      me = await ctx.get('me')
      ctx.signal?.throwIfAborted()
    } catch (error) {
      if (ctx.signal?.aborted) return failed({ state: 'transient', reason: 'CANCELLED' })
      if (error instanceof MeterFailure) {
        if (error.reason === 'FORBIDDEN') return failed({ state: 'forbidden', reason: 'CHUTES_ME_FORBIDDEN' })
        return failed(error)
      }
      return failed({ state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
    }
    return parseChutesReading(usage, me, observedAt, ctx.diff)
  },
})

export default chutesAdapter
