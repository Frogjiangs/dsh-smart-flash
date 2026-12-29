// @ts-check
import { isRecord, MeterFailure } from './window.mjs'

export const STEPFUN_ACCOUNT_TARGET = Object.freeze({
  variant: 'global',
  baseURL: 'https://api.stepfun.ai/step_plan/v1',
  endpoint: 'https://api.stepfun.ai/v1/accounts',
})

/**
 * Only identifies prepaid accounts. A Step Plan and any booster packs still need account consent.
 * @param {unknown} payload
 * @returns {import('./stepfun-account.mjs').StepFunAccount}
 */
export function parseStepFunAccount(payload) {
  if (!isRecord(payload) || payload.error != null || payload.success === false || payload.ok === false
    || !Object.hasOwn(payload, 'object') || payload.object !== 'account'
    || !Object.hasOwn(payload, 'type') || typeof payload.type !== 'string') {
    return Object.freeze({ ok: false, state: 'schema', reason: 'INVALID_RESPONSE' })
  }
  if (payload.type !== 'prepaid') return Object.freeze({ ok: false, state: 'forbidden', reason: 'BILLING_DENIED' })
  return Object.freeze({ ok: true, state: 'prepaid' })
}

/**
 * @param {import('./stepfun-account.mjs').StepFunAccountContext} ctx
 * @returns {Promise<import('./stepfun-account.mjs').StepFunCheck>}
 */
export async function checkStepFunPrepaid(ctx) {
  const target = STEPFUN_ACCOUNT_TARGET
  if (ctx?.variant !== target.variant || (ctx.baseURL !== undefined && ctx.baseURL !== target.baseURL)
    || (ctx.url !== undefined && ctx.url !== target.endpoint)) {
    return Object.freeze({ ok: false, state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET' })
  }

  try {
    ctx.signal?.throwIfAborted()
    const data = await ctx.get('accounts')
    ctx.signal?.throwIfAborted()
    return parseStepFunAccount(data)
  } catch (error) {
    if (ctx.signal?.aborted) return Object.freeze({ ok: false, state: 'transient', reason: 'CANCELLED' })
    if (error instanceof MeterFailure) return Object.freeze({ ok: false, ...error })
    return Object.freeze({ ok: false, state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
  }
}

/** @type {import('./types.mjs').QuotaAdapter<'stepfun-account'>} */
export const stepfunAccountAdapter = Object.freeze({
  id: 'stepfun-account',
  async read(ctx) {
    const base = /** @type {const} */ ({ observedAt: ctx.now, spendPolicy: 'unknown' })
    const check = await checkStepFunPrepaid(ctx)
    return check.ok ? { ...base, state: 'unmetered', prepaid: true }
      : { ...base, state: check.state, reason: check.reason }
  },
})
