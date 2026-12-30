import { setTimeout as delay } from 'node:timers/promises'
import { MeterFailure, isRecord, shapeOf } from './window.mjs'
import { isWindowExpired, normalizeResetIso } from './reset.mjs'

export const EXTRA_GRACE_MS = 1_500

const validNumber = x => Number.isFinite(x) && x >= 0
const num = v => (typeof v === 'string' && v.trim() ? Number(v) : v)
const amount = v => { const n = num(v); return validNumber(n) ? n : undefined }
const credit = v => { const n = num(v); return Number.isFinite(n) ? Math.max(0, n) : undefined }
const windowAvailable = (w, now) => w.status === 'ok' && w.percent < 100 && !isWindowExpired(w, now)

export function commandUsageWindow(key, used, cap, resetAt, exceeded) {
  // The monthly flag is belowThreshold, which can be true with credits left.
  const full = key !== 'monthly' && exceeded === true
  used = amount(used); cap = amount(cap)
  if (!full && (used === undefined || !cap)) return
  const resetsAt = normalizeResetIso(resetAt)
  return { key, percent: full ? 100 : Math.min(100, used / cap * 100), ...(resetsAt ? { resetsAt } : {}),
    status: exceeded === true || used >= cap ? 'rate-limited' : 'ok' }
}

export function parseCommandPlan(data, now = Date.now()) {
  // The live reply wraps one plan: { success, data: { status, currentPeriodStart, currentPeriodEnd } }.
  const body = data?.success === false || data?.ok === false || data?.error != null ? undefined : data?.data ?? data
  const rows = body?.subscriptions ?? body?.subscription ?? body
  const plans = (Array.isArray(rows) ? rows : [rows]).filter(isRecord)
  const current = p => Date.parse(normalizeResetIso(p.currentPeriodEnd)) > now
  const activeStatus = p => p.status === 'active' || p.status === 'trialing'
  const active = plans.filter(p => activeStatus(p) && (p.currentPeriodEnd == null || current(p)))
  const plan = active.find(p => p.planId) ?? active[0] ?? plans.find(p => !p.status && current(p))
  // Expired active rows alone are inconclusive and cannot override an explicit cancellation.
  const inactive = !plan && plans.some(p => typeof p.status === 'string' && p.status && !activeStatus(p))
  return { inactive, active: active.length > 0,
    start: normalizeResetIso(plan?.currentPeriodStart), end: normalizeResetIso(plan?.currentPeriodEnd) }
}

/** `summary` reports money spent, never the allowance: its `totalMonthlyCredits` is the part paid from monthly credits. */
export function commandAllowance(credits, summary, start) {
  const monthly = credit(credits?.monthlyCredits)
  const direct = [credits?.monthlyAllowance, credits?.monthlyLimit].map(amount).find(n => n > 0 && !(n < monthly))
  const spent = amount(summary?.totalMonthlyCredits) ?? amount(summary?.totalCost)
  // Spending from another billing period cannot be added to this period's balance.
  const gap = Date.parse(normalizeResetIso(summary?.periodStart)) - Date.parse(start)
  const allowance = monthly === undefined || spent === undefined || Math.abs(gap) > 86_400_000 ? undefined : monthly + spent
  return { direct, inferred: Number.isFinite(allowance) ? allowance : undefined }
}

// Every supplied top-up field must independently say zero. Summary only estimates usage;
// subscriptions must positively identify an active plan even when credits reports money left.
export function parseCommandCode(data, subscriptions, summary, now = Date.now()) {
  const { credits, windowLimits } = isRecord(data) ? data : {}
  const balances = [credits, data].flatMap(row => isRecord(row)
    ? ['purchasedCredits', 'payAsYouGoCredits'].filter(k => Object.hasOwn(row, k)).map(k => row[k]) : [])
  const unsafe = balances.some(v => v !== 0 && !(typeof v === 'string' && /^0+(?:\.0+)?$/.test(v.trim())))
  const purchased = balances.map(credit).find(n => n > 0) ?? balances.map(credit).find(n => n === 0)
  const { inactive, active, start, end } = parseCommandPlan(subscriptions, now)
  const windows = []
  for (const [key, w] of [['rolling', windowLimits?.fiveHour], ['weekly', windowLimits?.weekly]]) {
    const window = commandUsageWindow(key, w?.used, w?.cap, w?.resetAt, w?.exceeded)
    if (window?.status === 'ok' && isWindowExpired(window, now)) delete window.resetsAt
    if (window) windows.push(window)
  }
  const fullWindow = windows.some(w => w.status !== 'ok')
  const monthly = credit(credits?.monthlyCredits)
  const free = credit(credits?.freeCredits)
  if (monthly === undefined && free === undefined && purchased === undefined && !windows.length) return
  // A cancelled or unconfirmed plan can report leftover monthly credit beside a spendable top-up.
  const cashOnly = purchased !== undefined && (inactive || (monthly === undefined && !free)
    || (purchased > 0 && monthly !== undefined && !active))
  const includedUsd = cashOnly ? 0 : monthly
  const { direct, inferred } = commandAllowance(credits, summary, start)
  const allowanceUsd = direct ?? inferred
  const unproven = unsafe || !active || (monthly === undefined && free !== undefined)
    || data?.error != null || data?.success === false || data?.ok === false
  const below = credits?.belowThreshold === true
  if (allowanceUsd && includedUsd !== undefined)
    windows.push(commandUsageWindow('monthly', Math.max(0, allowanceUsd - includedUsd), allowanceUsd, end, below))
  const exceeded = windowLimits?.exceeded
  const usedUp = below || monthly === 0 || exceeded === true || (typeof exceeded === 'string' && exceeded.length > 0)
  const exhausted = usedUp || inactive || cashOnly
  // Only for the words: a cancelled plan never refills; the others stop while quota is left.
  const billing = inactive || (!usedUp && !fullWindow && (cashOnly || unproven))
  const eligible = !unproven && !exhausted && windows.every(w => windowAvailable(w, now))
  return {
    eligible, ...(windows.length ? { windows } : {}), ...(cashOnly ? { cashOnly: true } : {}),
    ...(end && !allowanceUsd && monthly !== undefined ? { resetsAt: end } : {}),
    ...(includedUsd !== undefined ? { includedUsd } : {}), ...(allowanceUsd ? { allowanceUsd } : {}),
    ...(exhausted ? { reason: 'INSUFFICIENT_CREDITS' } : unproven ? { reason: 'SUBSCRIPTION_UNPROVEN' } : {}),
    ...(billing ? { billingUnverified: true } : {}),
  }
}

function projectReading(meter, observedAt) {
  const windows = meter.windows ? Object.freeze(meter.windows.map(w => Object.freeze({
    key: w.key,
    kind: w.key === 'rolling' ? 'rolling' : w.key === 'monthly' ? 'anchored' : 'fixed',
    unit: 'percent', scope: 'account', percent: w.percent,
    status: w.status === 'rate-limited' || w.percent >= 100 ? 'exhausted' : 'ok',
    ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
  }))) : undefined
  const base = {
    observedAt, ...(windows ? { windows } : {}),
    ...(meter.includedUsd !== undefined ? { includedUsd: meter.includedUsd } : {}),
    ...(meter.allowanceUsd !== undefined ? { allowanceUsd: meter.allowanceUsd } : {}),
    ...(meter.resetsAt ? { resetsAt: meter.resetsAt } : {}),
    spendPolicy: /** @type {'balance-allowed' | 'unknown'} */ (meter.cashOnly ? 'balance-allowed' : 'unknown'),
  }
  if (meter.cashOnly) return Object.freeze({ ...base, state: 'forbidden', reason: 'BILLING_DENIED' })
  if (meter.reason === 'SUBSCRIPTION_UNPROVEN') return Object.freeze({ ...base, state: 'partial', reason: meter.reason })
  if (!meter.eligible) {
    const out = meter.reason === 'INSUFFICIENT_CREDITS' || windows?.some(w => w.status === 'exhausted')
    return Object.freeze({ ...base, state: out ? 'exhausted' : 'partial', reason: out ? 'QUOTA_EXHAUSTED' : 'STALE_PERIOD' })
  }
  return Object.freeze({ ...base, state: 'measured' })
}

export function createCommandCodeAdapter(graceMs = EXTRA_GRACE_MS) {
  return Object.freeze({
    id: 'command-code',
    async read(ctx) {
      const observedAt = ctx.now
      if (ctx.variant !== 'default') return Object.freeze({ observedAt, state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET' })
      if (ctx.signal?.aborted) return Object.freeze({ observedAt, state: 'transient', reason: 'CANCELLED' })
      let subscriptions, summary, data
      const grace = new AbortController()
      const onAbort = () => grace.abort()
      ctx.signal?.addEventListener('abort', onAbort, { once: true })
      const extras = Promise.all([
        Promise.resolve().then(() => ctx.get('subscriptions', grace.signal)).then(v => { subscriptions = v }, () => {}),
        Promise.resolve().then(() => ctx.get('summary', grace.signal)).then(v => { summary = v }, () => {}),
      ])
      try {
        data = await ctx.get('credits')
        ctx.signal?.throwIfAborted()
        await Promise.race([extras, delay(graceMs, undefined, { signal: grace.signal, ref: false }).catch(() => {})])
        ctx.signal?.throwIfAborted()
      } catch (error) {
        if (ctx.signal?.aborted) return Object.freeze({ observedAt, state: 'transient', reason: 'CANCELLED' })
        if (error instanceof MeterFailure) return Object.freeze({ observedAt, ...error })
        return Object.freeze({ observedAt, state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
      } finally {
        grace.abort(); ctx.signal?.removeEventListener('abort', onAbort)
      }
      if (!isRecord(data) || data.error != null || data.success === false || data.ok === false) {
        ctx.diff?.('body', 'object', isRecord(data) ? 'invalid' : shapeOf(data))
        return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE' })
      }
      const meter = parseCommandCode(data, subscriptions, summary, observedAt)
      if (!meter) { ctx.diff?.('body', 'object', 'invalid'); return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE' }) }
      return projectReading(meter, observedAt)
    },
  })
}

/** @type {import('./types.mjs').QuotaAdapter<'command-code'>} */
export const commandCodeAdapter = createCommandCodeAdapter()
export default commandCodeAdapter
