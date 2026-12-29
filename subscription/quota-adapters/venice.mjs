import { MeterFailure, isRecord, parseIso, shapeOf } from './window.mjs'

export const VENICE_MIN_USD = 1
const VENICE_RATE_LIMITS_URL = 'https://api.venice.ai/api/v1/api_keys/rate_limits'

export const VENICE_TARGETS = Object.freeze({
  default: Object.freeze({
    variant: 'default',
    baseURL: 'https://api.venice.ai/api/v1',
    rateLimitsEndpoint: VENICE_RATE_LIMITS_URL,
  }),
})

const finiteNum = v => typeof v === 'number' && Number.isFinite(v)

/** Pure parser for Venice.ai `GET /api/v1/api_keys/rate_limits` responses.
 * INV-05: requires accessPermitted===true, unexpired key, balances.USD===0, and BUNDLED_CREDITS+DIEM>=1. */
export function parseVeniceRateLimits(raw, observedAt = Date.now(), diff) {
  const schemaFail = (path, expected, actual) => {
    diff?.(path, expected, actual)
    return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE', spendPolicy: 'balance-allowed' })
  }
  if (!isRecord(raw) || raw.error != null || raw.success === false || raw.ok === false || !isRecord(raw.data)) {
    return schemaFail('body', 'object', isRecord(raw) ? 'invalid' : shapeOf(raw))
  }
  const data = raw.data
  if (typeof data.accessPermitted !== 'boolean') {
    return schemaFail('body', 'boolean', shapeOf(data.accessPermitted))
  }
  if (data.accessPermitted !== true) {
    return Object.freeze({ observedAt, state: 'forbidden', reason: 'BILLING_DENIED', spendPolicy: 'balance-allowed' })
  }

  let expMs
  if (data.keyExpiration != null) {
    expMs = parseIso(data.keyExpiration)
    if (expMs === undefined) return schemaFail('body', 'iso', shapeOf(data.keyExpiration))
    if (expMs <= observedAt) {
      return Object.freeze({ observedAt, state: 'auth', reason: 'AUTH_INVALID', spendPolicy: 'balance-allowed' })
    }
  }

  const balances = data.balances
  if (!isRecord(balances) || !finiteNum(balances.USD)) {
    return Object.freeze({ observedAt, state: 'partial', reason: 'SUBSCRIPTION_UNPROVEN', spendPolicy: 'balance-allowed' })
  }
  // Never touch prepaid USD or accounts with negative unpaid debt.
  if (balances.USD > 0) {
    return Object.freeze({ observedAt, state: 'forbidden', reason: 'VENICE_USD_BALANCE_POSITIVE', spendPolicy: 'balance-allowed' })
  }
  if (balances.USD < 0) {
    return Object.freeze({ observedAt, state: 'forbidden', reason: 'BILLING_DENIED', spendPolicy: 'balance-allowed' })
  }

  const rawBundled = balances.BUNDLED_CREDITS
  const rawDiem = balances.DIEM
  const hasBundled = rawBundled != null
  const hasDiem = rawDiem != null
  if ((!hasBundled && !hasDiem) || (hasBundled && !finiteNum(rawBundled)) || (hasDiem && !finiteNum(rawDiem))) {
    return schemaFail('body', 'number', hasBundled && !finiteNum(rawBundled) ? shapeOf(rawBundled) : shapeOf(rawDiem))
  }
  if ((hasBundled && rawBundled < 0) || (hasDiem && rawDiem < 0)) {
    return Object.freeze({ observedAt, state: 'forbidden', reason: 'BILLING_DENIED', spendPolicy: 'balance-allowed' })
  }
  const includedUsd = (hasBundled ? rawBundled : 0) + (hasDiem ? rawDiem : 0)
  if (!Number.isFinite(includedUsd)) {
    return schemaFail('body', 'number', 'non-finite')
  }

  if (data.nextEpochBegins == null) {
    return Object.freeze({ observedAt, state: 'partial', reason: 'SUBSCRIPTION_UNPROVEN', spendPolicy: 'balance-allowed', includedUsd })
  }
  const nextEpochMs = parseIso(data.nextEpochBegins)
  if (nextEpochMs === undefined) return schemaFail('body', 'iso', shapeOf(data.nextEpochBegins))
  if (nextEpochMs <= observedAt) {
    return Object.freeze({ observedAt, state: 'partial', reason: 'SUBSCRIPTION_UNPROVEN', spendPolicy: 'balance-allowed', includedUsd })
  }
  const resetsAt = new Date(nextEpochMs).toISOString()

  if (includedUsd < VENICE_MIN_USD) {
    return Object.freeze({
      observedAt,
      state: 'exhausted',
      reason: 'QUOTA_EXHAUSTED',
      spendPolicy: 'balance-denied',
      includedUsd,
      resetsAt,
    })
  }

  const validUntil = expMs !== undefined ? Math.min(expMs, nextEpochMs) : nextEpochMs
  const proof = Object.freeze({ state: 'active', spendPolicy: 'subscription-only', validUntil })
  return Object.freeze({
    observedAt,
    state: 'measured',
    spendPolicy: 'balance-denied',
    includedUsd,
    resetsAt,
    proof,
  })
}

/** @type {import('./types.mjs').QuotaAdapter<'venice'>} */
export const veniceAdapter = Object.freeze({
  id: 'venice',
  async read(ctx) {
    const observedAt = typeof ctx?.now === 'number' ? ctx.now : Date.now()
    const failed = failure => Object.freeze({ observedAt, ...failure, spendPolicy: 'balance-allowed' })
    const target = ctx?.variant === 'default' ? VENICE_TARGETS.default : undefined
    if (!target || (ctx.baseURL !== undefined && ctx.baseURL !== target.baseURL)) {
      return failed({ state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET' })
    }
    let body
    try {
      ctx.signal?.throwIfAborted()
      body = await ctx.get('rate-limits')
      ctx.signal?.throwIfAborted()
    } catch (error) {
      if (ctx.signal?.aborted) return failed({ state: 'transient', reason: 'CANCELLED' })
      return failed(error instanceof MeterFailure ? error : { state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
    }
    return parseVeniceRateLimits(body, observedAt, ctx.diff)
  },
})

export default veniceAdapter
