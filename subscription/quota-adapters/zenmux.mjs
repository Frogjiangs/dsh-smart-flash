// @ts-check
import { validateQuotaCredential } from '../quota-credential.ts'
import { isRecord, MeterFailure, parseIso, parseRetryAfter } from './window.mjs'
import { isWindowExpired } from './reset.mjs'

export const ZENMUX_TARGETS = Object.freeze({
  default: Object.freeze({
    variant: 'default',
    baseURL: 'https://zenmux.ai/api/v1',
    endpoint: 'https://zenmux.ai/api/v1/management/subscription/detail',
  }),
})

/**
 * Flow counts can be fractional. Early resets are attempts, never extra Flows.
 * @param {unknown} raw
 * @param {'rolling' | 'weekly'} key
 * @returns {import('./types.mjs').Window | undefined}
 */
function flowWindow(raw, key) {
  if (!isRecord(raw)) return
  const { usage_percentage: fraction, resets_at, remaining_flows: remaining, max_flows: limit, used_flows: used } = raw
  if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction >= 10
    || typeof remaining !== 'number' || !Number.isFinite(remaining)) return
  if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0)) return
  if (used !== undefined && (typeof used !== 'number' || !Number.isFinite(used) || used < 0)) return
  const reset = parseIso(resets_at)
  if (resets_at !== null && reset === undefined) return

  // Match the shared window tolerance, allowing fractional Flows and clamped overuse.
  const ratio = Math.max(0, Math.min(fraction, 1))
  if (limit !== undefined) {
    if (used !== undefined && Math.abs(Math.min(used / limit, 1) - ratio) > 1e-3) return
    if (Math.abs(Math.max(remaining, 0) / limit - (1 - ratio)) > 1e-3) return
  }
  const percent = Math.round(ratio * 1e6) / 1e4
  const full = percent >= 100 || remaining <= 0 || (limit !== undefined && (used ?? 0) >= limit)
  return Object.freeze({
    key, kind: 'rolling', unit: 'credits', scope: 'account',
    durationMs: (key === 'rolling' ? 5 : 7 * 24) * 3_600_000,
    percent,
    status: full ? 'exhausted' : 'ok',
    remaining: Math.max(remaining, 0),
    ...(limit === undefined ? {} : { limit }),
    ...(used === undefined ? {} : { used: Math.max(used, 0) }),
    ...(reset === undefined ? {} : { resetsAt: new Date(reset).toISOString() }),
  })
}

/**
 * This response never proves Extra Usage is off. Keep the separate per-account overage consent.
 * @param {unknown} payload
 * @param {number} [observedAt]
 * @param {import('./types.mjs').ReadContext['diff']} [diff]
 * @returns {import('./zenmux.mjs').ZenMuxReading}
 */
export function parseZenMuxDetail(payload, observedAt = Date.now(), diff) {
  const base = /** @type {const} */ ({ observedAt, spendPolicy: 'unknown' })
  const invalid = () => {
    diff?.('body', 'consistent', 'invalid')
    return Object.freeze({ ...base, state: 'schema', reason: 'INVALID_RESPONSE' })
  }
  if (!isRecord(payload) || payload.error != null || payload.success === false || payload.ok === false
    || !isRecord(payload.data)) return invalid()
  const { plan, account_status, quota_5_hour, quota_7_day } = payload.data
  if (typeof account_status !== 'string') return invalid()
  if (account_status !== 'healthy' && account_status !== 'monitored') {
    return Object.freeze({ ...base, state: 'forbidden', reason: 'FORBIDDEN' })
  }
  if (!isRecord(plan) || typeof plan.tier !== 'string') return invalid()
  if (plan.tier === 'free') return Object.freeze({ ...base, state: 'forbidden', reason: 'BILLING_DENIED' })
  if (!['starter', 'pro', 'max', 'ultra'].includes(plan.tier)) return invalid()
  const expiry = parseIso(plan.expires_at)
  if (expiry === undefined || !Number.isFinite(observedAt)) return invalid()
  if (expiry <= observedAt) return Object.freeze({ ...base, state: 'forbidden', reason: 'BILLING_DENIED' })

  const short = flowWindow(quota_5_hour, 'rolling'), week = flowWindow(quota_7_day, 'weekly')
  if (!short || !week) return invalid()
  const windows = Object.freeze([short, week])
  if (windows.some(w => w.status === 'exhausted')) {
    return Object.freeze({ ...base, windows, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
  }
  if (windows.some(w => isWindowExpired(w, observedAt))) {
    return Object.freeze({ ...base, windows, state: 'partial', reason: 'STALE_PERIOD' })
  }
  return Object.freeze({ ...base, windows, state: 'measured' })
}

/** @type {typeof import('./zenmux.mjs').zenmuxAdapter} */
export const zenmuxAdapter = Object.freeze({
  id: 'zenmux',
  async read(ctx) {
    const observedAt = ctx?.now ?? Date.now()
    const base = /** @type {const} */ ({ observedAt, spendPolicy: 'unknown' })
    const target = ZENMUX_TARGETS.default
    if (ctx?.variant !== target.variant || (ctx.baseURL !== undefined && ctx.baseURL !== target.baseURL)
      || (ctx.url !== undefined && ctx.url !== target.endpoint)) {
      return Object.freeze({ ...base, state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET' })
    }
    if (Object.hasOwn(ctx, 'token') && !validateQuotaCredential('bearer-sk-mg-v1', ctx.token)) {
      return Object.freeze({ ...base, state: 'auth', reason: 'INVALID_CREDENTIAL' })
    }
    let data
    try {
      ctx.signal?.throwIfAborted()
      data = await ctx.get('detail')
      ctx.signal?.throwIfAborted()
    } catch (error) {
      if (ctx.signal?.aborted) return Object.freeze({ ...base, state: 'transient', reason: 'CANCELLED' })
      if (error instanceof MeterFailure) {
        const failure = error.state === 'transient' && error.reason === 'QUOTA_UNAVAILABLE' && error.status === 422
          ? new MeterFailure('rate', 'RATE_LIMITED', error.retryAfterMs) : error
        return Object.freeze({ ...base, ...failure })
      }
      if (isRecord(error) && error.status === 422) {
        const retry = typeof error.retryAfterMs === 'number' ? error.retryAfterMs
          : isRecord(error.headers) ? parseRetryAfter(error.headers, observedAt) : undefined
        return Object.freeze({ ...base, ...new MeterFailure('rate', 'RATE_LIMITED', retry) })
      }
      return Object.freeze({ ...base, state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
    }
    return parseZenMuxDetail(data, observedAt, ctx.diff)
  },
})

export default zenmuxAdapter
