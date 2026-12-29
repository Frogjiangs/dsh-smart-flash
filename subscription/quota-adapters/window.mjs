// All clocks are supplied by the caller. Validate the calendar before applying any offset.
function utcParts(text) {
  const iso = text.replace(' ', 'T') + '.000Z'
  const ms = Date.parse(iso)
  if (Number.isFinite(ms) && new Date(ms).toISOString() === iso) return ms
}

export function parseUtc(text) {
  if (typeof text === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(text)) return utcParts(text)
}

export function parseIso(text) {
  const match = typeof text === 'string' &&
    /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-](?:0\d|1[0-3]):[0-5]\d|[+-]14:00)$/.exec(text)
  if (!match || utcParts(match[1]) === undefined) return
  const ms = Date.parse(match[1] + '.' + (match[2] ?? '').padEnd(3, '0').slice(0, 3) + match[3])
  if (Number.isFinite(ms)) return ms
}

// Explicit Z or offset required. The result is always UTC epoch milliseconds.
export { parseIso as parseStrictIsoTimestamp }

export function parseUnixMs(value) {
  if (Number.isSafeInteger(value) && value >= 1e12 && value <= 253402300799999) return value
}

// Missing fields are undefined. Explicitly invalid fields must not look absent.
export function readHeader(headers, name) {
  if (typeof headers?.get === 'function') {
    const value = headers.get(name)
    if (value == null) return
    return typeof value === 'string' ? value : null
  }
  const lower = name.toLowerCase()
  const keys = Object.keys(headers ?? {}).filter(k => k.toLowerCase() === lower)
  if (!keys.length) return
  const value = headers[keys[0]]
  return keys.length === 1 && typeof value === 'string' ? value : null
}

const MAX_TIMER_MS = 2 ** 31 - 1
export function parseRetryAfter(headers, now, maxMs = MAX_TIMER_MS) {
  if (!Number.isSafeInteger(now) || Math.abs(now) > 8.64e15) return
  for (const name of ['retry-after-ms', 'retry-after']) {
    const value = readHeader(headers, name)
    if (typeof value !== 'string') continue
    let delay
    if (/^\d+$/.test(value)) {
      delay = Number(value) * (name === 'retry-after-ms' ? 1 : 1000)
    } else if (name === 'retry-after' && /^[A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT$/.test(value)) {
      const at = Date.parse(value)
      if (at > now && new Date(at).toUTCString() === value) delay = at - now
    }
    if (Number.isSafeInteger(delay) && delay <= maxMs && now + delay <= 8.64e15) return delay
  }
}

export { isValidCredentialForKind as validateCredentialPrefix } from '../profiles/catalog-0615.mjs'

export function readingToMeterReasonCode({ state, reason }) {
  if (state === 'auth' || reason === 'AUTH_INVALID' || reason === 'AUTH_REQUIRED' || reason === 'INVALID_CREDENTIAL')
    return 'AUTH_INVALID'
  if (state === 'exhausted' || reason === 'QUOTA_EXHAUSTED') return 'QUOTA_EXHAUSTED'
  if (reason === 'UNSUPPORTED_QUOTA_KIND' || reason === 'MODEL_NOT_FOUND') return reason
  if (state === 'transient' || state === 'schema' || reason === 'METER_UNAVAILABLE') return 'METER_UNAVAILABLE'
}

export const isCount = n => Number.isSafeInteger(n) && n >= 0
export const isRecord = x => x !== null && typeof x === 'object' && !Array.isArray(x)
export function shapeOf(value) {
  if (value === undefined) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return ['object', 'string', 'number', 'boolean'].includes(typeof value) ? typeof value : 'other'
}

/**
 * Normalize count-based windows. Ignore extra upstream fields, including provider labels.
 * @param {Pick<import('./types.mjs').Window, 'key'|'kind'|'unit'|'scope'> & {
 *   used: number, limit: number, remaining: number, percentUsed?: number, percent?: number, resetMs?: number, allowOverOne?: boolean
 * }} input
 */
export function normalizeWindow({ key, kind, unit, scope, used, limit, remaining, percentUsed, percent, resetMs, allowOverOne = false }) {
  if (!isCount(used) || !isCount(limit) || limit === 0 || !isCount(remaining)) return
  if (remaining !== Math.max(0, limit - used)) return
  const rawRatio = used / limit
  const ratio = Math.min(1, rawRatio)
  const matches = (v, scale) => {
    if (v === undefined) return true
    if (!Number.isFinite(v) || v < 0) return false
    if (remaining === 0) {
      return v >= scale && (
        Math.abs(v / scale - 1) <= 1e-3
        || (used > limit && Math.abs(v / scale - rawRatio) <= Math.max(1e-3, rawRatio * 1e-3))
        || (allowOverOne && v / scale > 1 && v / scale < 10)
      )
    }
    return v < scale && Math.abs(v / scale - rawRatio) <= 1e-3
  }
  if (!matches(percentUsed, 1) || !matches(percent, 100)) return
  if (resetMs !== undefined && (!Number.isSafeInteger(resetMs) || Math.abs(resetMs) > 8.64e15)) return
  return Object.freeze({
    key, kind, unit, scope, used, limit, remaining, percent: ratio * 100,
    status: remaining === 0 ? 'exhausted' : 'ok',
    ...(resetMs === undefined ? {} : { resetsAt: new Date(resetMs).toISOString() }),
  })
}

/** The latest known time to recheck all blocked windows, never a promise of availability. */
export function blockingExpiry(windows) {
  let latest
  for (const w of windows) {
    if (w.status === 'unknown') return
    if (w.status !== 'exhausted') continue
    const at = parseIso(w.kind === 'regenerating' ? w.nextRefillAt : w.resetsAt)
    if (at === undefined) return
    latest = Math.max(latest ?? at, at)
  }
  if (latest !== undefined) return new Date(latest).toISOString()
}

// A transport failure carries only public fields. Do not propagate Error objects or abort reasons.
export class MeterFailure {
  constructor(state, reason, retryAfterMs, status) {
    this.state = state
    this.reason = reason
    if (Number.isSafeInteger(retryAfterMs) && retryAfterMs >= 0 && retryAfterMs <= MAX_TIMER_MS) this.retryAfterMs = retryAfterMs
    // Adapters can refine generic HTTP failures. Spreading a failure into a reading must not publish the status.
    if (Number.isInteger(status) && status >= 100 && status <= 599) Object.defineProperty(this, 'status', { value: status })
    Object.freeze(this)
  }
}

export async function readMeter(ctx, variant, operation, parse) {
  const observedAt = ctx.now
  if (ctx.variant !== variant)
    return Object.freeze({ observedAt, state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET' })
  let data
  try {
    ctx.signal?.throwIfAborted()
    data = await ctx.get(operation)
    ctx.signal?.throwIfAborted()
  } catch (error) {
    if (ctx.signal?.aborted) return Object.freeze({ observedAt, state: 'transient', reason: 'CANCELLED' })
    if (error instanceof MeterFailure) return Object.freeze({ observedAt, ...error })
    return Object.freeze({ observedAt, state: 'transient', reason: 'QUOTA_UNAVAILABLE' })
  }
  if (!isRecord(data) || data.error != null || data.success === false || data.ok === false) {
    ctx.diff?.('body', 'object', isRecord(data) ? 'invalid' : shapeOf(data))
    return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE' })
  }
  return parse(data, observedAt, ctx.diff)
}
