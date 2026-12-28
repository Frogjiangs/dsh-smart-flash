import { MeterFailure } from './window.mjs'

export const MINIMAX_REMAINS_PATH = '/backend/account/token_plan/remains_percent'

export const MINIMAX_TARGETS = Object.freeze({
  cn: Object.freeze({ variant: 'cn', baseURL: 'https://api.minimax.cn/v1', endpoint: 'https://api.minimax.cn' + MINIMAX_REMAINS_PATH }),
  global: Object.freeze({ variant: 'global', baseURL: 'https://api.minimax.io/v1', endpoint: 'https://api.minimax.io' + MINIMAX_REMAINS_PATH }),
})

const WINDOW_SPECS = Object.freeze([
  Object.freeze({
    key: 'rolling', kind: 'rolling', durationMs: 5 * 3_600_000,
    statusKey: 'current_interval_status', percentKey: 'current_interval_used_percent', totalKey: 'current_interval_total_percent', endKey: 'end_time',
  }),
  Object.freeze({
    key: 'weekly', kind: 'fixed', durationMs: 7 * 86_400_000,
    statusKey: 'current_weekly_status', percentKey: 'current_weekly_used_percent', totalKey: 'current_weekly_total_percent', endKey: 'weekly_end_time',
  }),
])

const isRecord = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const shapeOf = v => v === undefined ? 'missing' : v === null ? 'null' : Array.isArray(v) ? 'array'
  : ['object', 'string', 'number', 'boolean'].includes(typeof v) ? typeof v : 'other'
const parseUnixMs = v => Number.isSafeInteger(v) && v >= 1e12 && v <= 253402300799999 ? v : undefined

function normalizeStrictBase(raw) {
  if (typeof raw !== 'string' || /[\x00-\x20\x7f\\%?#]|(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)) return undefined
  try {
    const url = new URL(raw)
    const base = url.origin + (url.pathname === '/' ? '' : url.pathname)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && raw === base) return base
  } catch {}
}

/** Resolve exact CN/Global `/remains_percent` URL. Rejects `api-us.minimax.io` and cross-region mismatches. */
export function resolveMiniMaxRemainsEndpoint(binding) {
  if (!isRecord(binding)) return undefined
  const { variant, baseURL, url } = binding
  if (typeof variant !== 'string' || !Object.hasOwn(MINIMAX_TARGETS, variant)) return undefined
  const target = MINIMAX_TARGETS[variant]
  if (normalizeStrictBase(baseURL) !== target.baseURL) return undefined
  if (url === undefined || url === target.endpoint) return target.endpoint
}

function parsePercent(raw) {
  if (typeof raw === 'string' && /^\d{1,6}(?:\.\d+)?%$/.test(raw)) return Number(raw.slice(0, -1))
}

/** The page names the plan's pool `general`, always. Any other pool says nothing about the plan. */
function selectRemainsEntry(remains) {
  const generals = Array.isArray(remains) ? remains.filter(item => isRecord(item) && item.model_name === 'general') : []
  if (generals.length === 1) return generals[0]
}

function parseWindow(entry, spec) {
  const status = entry[spec.statusKey]
  if (status === 3) return { omit: true }
  if (status !== 1 && status !== 2) return undefined
  const used = parsePercent(entry[spec.percentKey]), total = parsePercent(entry[spec.totalKey] ?? '100%')
  const resetMs = parseUnixMs(entry[spec.endKey])
  if (used === undefined || total === undefined || resetMs === undefined || used > Math.max(total, 100)) return undefined
  const percent = used >= total ? 100 : used / total * 100
  return {
    omit: false, resetMs,
    window: Object.freeze({
      key: spec.key, kind: spec.kind, unit: 'percent', scope: 'account', durationMs: spec.durationMs,
      percent, status: status === 2 || percent >= 100 ? 'exhausted' : 'ok', resetsAt: new Date(resetMs).toISOString(),
    }),
  }
}

/** Pure parser for MiniMax M Plan `GET /backend/account/token_plan/remains_percent`. */
export function parseMiniMaxRemains(data, observedAt = Date.now(), diff) {
  const fail = (state, reason, expected, actual) => {
    if (expected) diff?.('body', expected, actual)
    return Object.freeze({ observedAt, state, reason, spendPolicy: 'unknown' })
  }
  if (!isRecord(data) || data.error != null || data.success === false || data.ok === false) {
    return fail('schema', 'INVALID_RESPONSE', 'object', isRecord(data) ? 'invalid' : shapeOf(data))
  }
  const baseResp = data.base_resp
  if (!isRecord(baseResp) || !Number.isSafeInteger(baseResp.status_code)) {
    return fail('schema', 'INVALID_RESPONSE', 'object', isRecord(baseResp) ? 'invalid' : shapeOf(baseResp))
  }
  if (baseResp.status_code === 1016) return fail('auth', 'AUTH_INVALID')
  if (baseResp.status_code === 1003) return fail('auth', 'BILLING_DENIED')
  if (baseResp.status_code !== 0) return fail('schema', 'INVALID_RESPONSE', 'consistent', 'invalid')

  const entry = selectRemainsEntry(data.model_remains)
  if (!entry) return fail('schema', 'INVALID_RESPONSE', 'object', Array.isArray(data.model_remains) ? 'invalid' : shapeOf(data.model_remains))

  const windows = []
  let stale = false
  for (const spec of WINDOW_SPECS) {
    const parsed = parseWindow(entry, spec)
    if (!parsed) return fail('schema', 'INVALID_RESPONSE', 'object', 'invalid')
    if (parsed.omit) continue
    if (parsed.resetMs <= observedAt) stale = true
    windows.push(parsed.window)
  }
  if (!windows.length) return fail('schema', 'INVALID_RESPONSE', 'consistent', 'invalid')

  // INV-05: M Plan defaults to auto-deducting paid credit packs; endpoint has no opt-out proof.
  const base = { observedAt, windows: Object.freeze(windows), spendPolicy: 'unknown' }
  if (windows.some(w => w.status === 'exhausted')) return Object.freeze({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
  if (stale) return Object.freeze({ ...base, state: 'partial', reason: 'STALE_PERIOD' })
  return Object.freeze({ ...base, state: 'measured' })
}

function failureReading(observedAt, error) {
  if (error instanceof MeterFailure) return Object.freeze({ observedAt, ...error, spendPolicy: 'unknown' })
  return Object.freeze({ observedAt, state: 'transient', reason: 'QUOTA_UNAVAILABLE', spendPolicy: 'unknown' })
}

export const minimaxAdapter = Object.freeze({
  id: 'minimax',
  async read(ctx) {
    const observedAt = typeof ctx?.now === 'number' ? ctx.now : Date.now()
    const target = typeof ctx?.variant === 'string' && Object.hasOwn(MINIMAX_TARGETS, ctx.variant) ? MINIMAX_TARGETS[ctx.variant] : undefined
    if (!target || (ctx.baseURL !== undefined && !resolveMiniMaxRemainsEndpoint({ variant: ctx.variant, baseURL: ctx.baseURL, url: ctx.url }))
        || (ctx.url !== undefined && ctx.url !== target.endpoint)) {
      return Object.freeze({ observedAt, state: 'forbidden', reason: 'UNAPPROVED_PROVIDER_TARGET', spendPolicy: 'unknown' })
    }
    let data
    try {
      ctx.signal?.throwIfAborted()
      data = await ctx.get('remains')
      ctx.signal?.throwIfAborted()
    } catch (error) {
      if (ctx.signal?.aborted) return Object.freeze({ observedAt, state: 'transient', reason: 'CANCELLED', spendPolicy: 'unknown' })
      return failureReading(observedAt, error)
    }
    return parseMiniMaxRemains(data, observedAt, ctx.diff)
  },
})

export default minimaxAdapter
