import { MeterFailure, isRecord, parseUnixMs, shapeOf } from './window.mjs'

export const STEPFUN_USAGE_PATH = '/step_plan/v1/usage'

export const STEPFUN_TARGETS = Object.freeze({
  cn: Object.freeze({
    variant: 'cn',
    baseURL: 'https://api.stepfun.com/step_plan/v1',
    endpoint: 'https://api.stepfun.com' + STEPFUN_USAGE_PATH,
  }),
})

const INACTIVE_PLAN_STATES = new Set(['inactive', 'expired', 'canceled', 'cancelled', 'none', 'disabled', 'suspended'])

/** Only the exact CN Step Plan endpoint is approved. PAYG /v1 and Global (.ai) return undefined. */
export function resolveStepFunUsageEndpoint(binding) {
  if (!isRecord(binding)) return undefined
  const { variant, baseURL, url } = binding
  const target = variant === 'cn' ? STEPFUN_TARGETS.cn : undefined
  if (target && baseURL === target.baseURL && (url === undefined || url === target.endpoint)) return target.endpoint
}

function parseCreditCount(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return undefined
  const n = Number(raw)
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

/** Pure parser for StepFun Step Plan CN `GET /step_plan/v1/usage`. */
export function parseStepFunUsage(data, observedAt = Date.now(), diff) {
  const fail = (path, expected, actual, state = 'schema', reason = 'INVALID_RESPONSE') => {
    diff?.(path, expected, actual)
    return Object.freeze({ observedAt, state, reason, spendPolicy: 'balance-allowed' })
  }
  if (!isRecord(data) || data.error != null || data.success === false || data.ok === false) {
    return fail('body', 'object', isRecord(data) ? 'invalid' : shapeOf(data))
  }
  if (data.schema_version !== 1) return fail('body', 'object', 'invalid')
  if (!isRecord(data.plan)) return fail('body', 'object', shapeOf(data.plan))
  if (!isRecord(data.quota)) return fail('quota', 'object', shapeOf(data.quota))

  const planState = typeof data.plan.state === 'string' ? data.plan.state.trim().toLowerCase() : ''
  if (INACTIVE_PLAN_STATES.has(planState)) {
    return Object.freeze({ observedAt, state: 'forbidden', reason: 'BILLING_DENIED', spendPolicy: 'balance-allowed' })
  }
  if (planState !== 'known') {
    return Object.freeze({ observedAt, state: 'partial', reason: 'QUOTA_UNAVAILABLE', spendPolicy: 'balance-allowed' })
  }

  // An organisation's calls draw on its own funds, then on a credit line it is billed for later. Only a personal plan stops by itself.
  if (data.scope !== 'personal_account') {
    return Object.freeze({ observedAt, state: 'forbidden', reason: 'BILLING_DENIED', spendPolicy: 'balance-allowed' })
  }
  const subExpiresMs = isRecord(data.plan.subscription) ? parseUnixMs(data.plan.subscription.expires_at_ms) : undefined
  if (subExpiresMs === undefined) return fail('body', 'timestamp-ms', 'invalid')

  const quotaState = typeof data.quota.state === 'string' ? data.quota.state.trim().toLowerCase() : ''
  if (quotaState !== 'known') {
    return Object.freeze({ observedAt, state: 'partial', reason: 'QUOTA_UNAVAILABLE', spendPolicy: 'balance-allowed' })
  }
  if (typeof data.quota.allowed !== 'boolean') return fail('quota', 'boolean', shapeOf(data.quota.allowed))
  if (data.quota.allowed && data.quota.reason != null) return fail('quota', 'consistent', 'invalid')
  if (!Array.isArray(data.quota.credit_buckets) || !data.quota.credit_buckets.length) {
    return fail('quota', 'array', shapeOf(data.quota.credit_buckets))
  }

  // Booster packs were bought by hand on top of the plan. They are not its quota, so nothing here counts on them.
  let totalSum = 0, remainingSum = 0, resetMs = subExpiresMs
  for (const bucket of data.quota.credit_buckets) {
    if (!isRecord(bucket)) return fail('quota', 'object', shapeOf(bucket))
    if (bucket.type !== 'subscription') continue
    const total = parseCreditCount(bucket.total)
    const remaining = parseCreditCount(bucket.remaining)
    if (total === undefined || total === 0 || remaining === undefined || remaining > total) {
      return fail('quota', 'consistent', 'invalid')
    }
    if (bucket.used_percent != null) {
      if (typeof bucket.used_percent !== 'number' || !Number.isFinite(bucket.used_percent) || bucket.used_percent < 0) {
        return fail('quota', 'number', shapeOf(bucket.used_percent))
      }
      const expectedPct = ((total - remaining) / total) * 100
      if (remaining > 0 && Math.abs(bucket.used_percent - expectedPct) > 0.5) {
        return fail('quota', 'consistent', 'invalid')
      }
      if (remaining === 0 && bucket.used_percent < 99.5) {
        return fail('quota', 'consistent', 'invalid')
      }
    }
    const rawReset = bucket.resets_at_ms ?? bucket.expires_at_ms
    if (rawReset != null) {
      const at = parseUnixMs(rawReset)
      if (at === undefined) return fail('quota', 'timestamp-ms', shapeOf(rawReset))
      resetMs = Math.min(resetMs, at)
    }
    if (!Number.isSafeInteger(totalSum + total) || !Number.isSafeInteger(remainingSum + remaining)) {
      return fail('quota', 'integer', 'other')
    }
    totalSum += total
    remainingSum += remaining
  }

  if (!totalSum) return fail('quota', 'array', 'invalid')

  const usedSum = Math.max(0, totalSum - remainingSum)
  const percent = Math.min(100, Math.max(0, Math.round((usedSum / totalSum) * 1e6) / 1e4))
  const exhausted = data.quota.allowed === false || remainingSum === 0 || percent >= 100
  const window = Object.freeze({
    key: 'monthly',
    kind: 'anchored',
    unit: 'credits',
    scope: 'account',
    used: usedSum,
    limit: totalSum,
    remaining: remainingSum,
    percent,
    status: exhausted ? 'exhausted' : 'ok',
    resetsAt: new Date(resetMs).toISOString(),
  })
  const windows = Object.freeze([window])
  if (resetMs <= observedAt) return Object.freeze({ observedAt, windows, state: 'partial', reason: 'STALE_PERIOD', spendPolicy: 'balance-allowed' })
  // Official Step Plan docs confirm subscription credits are completely separate from account balance (hard-stop).
  if (exhausted) return Object.freeze({ observedAt, windows, state: 'exhausted', reason: 'QUOTA_EXHAUSTED', spendPolicy: 'balance-denied' })
  return Object.freeze({ observedAt, windows, state: 'measured', spendPolicy: 'balance-denied' })
}

/** @type {import('./types.mjs').QuotaAdapter<'stepfun'>} */
export const stepfunAdapter = Object.freeze({
  id: 'stepfun',
  async read(ctx) {
    const observedAt = typeof ctx?.now === 'number' ? ctx.now : Date.now()
    const failed = failure => Object.freeze({ observedAt, ...failure, spendPolicy: 'balance-allowed' })
    const target = ctx?.variant === 'cn' ? STEPFUN_TARGETS.cn : undefined
    if (!target || !resolveStepFunUsageEndpoint({ variant: ctx.variant, baseURL: ctx.baseURL ?? target.baseURL, url: ctx.url })) {
      return failed({ state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET' })
    }
    let data
    try {
      ctx.signal?.throwIfAborted()
      data = await ctx.get('usage')
      ctx.signal?.throwIfAborted()
    } catch (error) {
      if (ctx.signal?.aborted) return failed({ state: 'transient', reason: 'CANCELLED' })
      return failed(error instanceof MeterFailure ? error : { state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
    }
    return parseStepFunUsage(data, observedAt, ctx.diff)
  },
})

export default stepfunAdapter
