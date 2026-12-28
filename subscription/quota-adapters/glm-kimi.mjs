import { MeterFailure, isRecord, parseIso, shapeOf } from './window.mjs'

// Kimi Code only. GLM Coding Plan has no documented quota API, so its profiles use `quota: 'none'` and nothing here
// accepts a GLM address. See SURVEY-VERIFICATION.md.
export const KIMI_USAGES_PATH = '/coding/v1/usages'

export const KIMI_TARGETS = Object.freeze({
  cn: Object.freeze({ variant: 'cn', baseURL: 'https://api.kimi.com/coding/v1', endpoint: 'https://api.kimi.com' + KIMI_USAGES_PATH }),
  global: Object.freeze({ variant: 'global', baseURL: 'https://api.kimi.ai/coding/v1', endpoint: 'https://api.kimi.ai' + KIMI_USAGES_PATH }),
})

// `limit_month_code` is left out: it is the Kimi Code share of `limit_month_total`, not a limit of its own.
const WINDOW_SPECS = Object.freeze([
  Object.freeze({ field: 'limit_5h', key: 'rolling', kind: 'rolling', durationMs: 5 * 3_600_000 }),
  Object.freeze({ field: 'limit_7d', key: 'weekly', kind: 'fixed', durationMs: 7 * 86_400_000 }),
  Object.freeze({ field: 'limit_month_total', key: 'monthly', kind: 'fixed' }),
])

/** The exact usage URL of one region. Another region, Moonshot platform or GLM address returns undefined. */
export function resolveKimiUsagesEndpoint(binding) {
  if (!isRecord(binding)) return undefined
  const { variant, baseURL, url } = binding
  const target = typeof variant === 'string' && Object.hasOwn(KIMI_TARGETS, variant) ? KIMI_TARGETS[variant] : undefined
  if (target && baseURL === target.baseURL && (url === undefined || url === target.endpoint)) return target.endpoint
}

// Numbers and numeric strings, as in the official client. It also caps values above 1.
function parseRatio(raw) {
  const value = typeof raw === 'string' && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(raw) ? Number(raw) : raw
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(1, value) : undefined
}

function parseWindow(entry, { key, kind, durationMs }) {
  const ratio = parseRatio(entry.used_ratio)
  const hasReset = entry.reset_time != null && entry.reset_time !== ''
  const resetMs = hasReset ? parseIso(entry.reset_time) : undefined
  if (ratio === undefined || (hasReset && resetMs === undefined)) return undefined
  const percent = Math.round(ratio * 1e6) / 1e4
  return {
    resetMs,
    window: Object.freeze({
      key, kind, unit: 'percent', scope: 'account', ...(durationMs === undefined ? {} : { durationMs }),
      percent, status: percent >= 100 ? 'exhausted' : 'ok',
      ...(resetMs === undefined ? {} : { resetsAt: new Date(resetMs).toISOString() }),
    }),
  }
}

/** Pure parser for Kimi Code `GET /coding/v1/usages`. */
export function parseKimiUsages(data, observedAt = Date.now(), diff) {
  const fail = value => {
    diff?.('body', 'object', isRecord(value) ? 'invalid' : shapeOf(value))
    return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE', spendPolicy: 'unknown' })
  }
  if (!isRecord(data) || data.error != null || data.success === false || data.ok === false) return fail(data)
  if (!isRecord(data.usages)) return fail(data.usages)

  const windows = []
  let stale = false, incomplete = false
  for (const spec of WINDOW_SPECS) {
    const entry = data.usages[spec.field]
    if (entry == null) continue // Plans differ in which windows they have.
    if (!isRecord(entry)) return fail(entry)
    // Weekly limit was retired; an explicitly nulled-out limit_7d entry is absent, not malformed.
    if (spec.field === 'limit_7d' && entry.used_ratio === null && (entry.reset_time == null || entry.reset_time === '')) continue
    // A window without a ratio is unread, not 0% used.
    if (entry.used_ratio == null) { incomplete = true; continue }
    const parsed = parseWindow(entry, spec)
    if (!parsed) return fail(entry)
    if (parsed.resetMs <= observedAt) stale = true
    windows.push(parsed.window)
  }
  if (!windows.length) return fail(data.usages)

  // INV-05: Extra Usage bills the same key after the quota runs out. No field is documented to prove that it is off,
  // so a wallet in the reply, or none, changes nothing and `proof` is never set.
  const base = { observedAt, windows: Object.freeze(windows), spendPolicy: 'unknown' }
  if (windows.some(w => w.status === 'exhausted')) return Object.freeze({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
  if (incomplete) return Object.freeze({ ...base, state: 'partial', reason: 'INVALID_WINDOW' })
  if (stale) return Object.freeze({ ...base, state: 'partial', reason: 'STALE_PERIOD' })
  return Object.freeze({ ...base, state: 'measured' })
}

export const kimiAdapter = Object.freeze({
  id: 'kimi',
  async read(ctx) {
    const observedAt = typeof ctx?.now === 'number' ? ctx.now : Date.now()
    const failed = failure => Object.freeze({ observedAt, ...failure, spendPolicy: 'unknown' })
    const target = typeof ctx?.variant === 'string' && Object.hasOwn(KIMI_TARGETS, ctx.variant) ? KIMI_TARGETS[ctx.variant] : undefined
    if (!target || !resolveKimiUsagesEndpoint({ variant: ctx.variant, baseURL: ctx.baseURL ?? target.baseURL, url: ctx.url }))
      return failed({ state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET' })
    let data
    try {
      ctx.signal?.throwIfAborted()
      data = await ctx.get('usages')
      ctx.signal?.throwIfAborted()
    } catch (error) {
      if (ctx.signal?.aborted) return failed({ state: 'transient', reason: 'CANCELLED' })
      return failed(error instanceof MeterFailure ? error : { state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
    }
    return parseKimiUsages(data, observedAt, ctx.diff)
  },
})

export default kimiAdapter
