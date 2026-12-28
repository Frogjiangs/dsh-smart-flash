import { readMeter } from './window.mjs'

export const DEEPSEEK_BALANCE_PATH = '/user/balance'

const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504])
const validNumber = x => Number.isFinite(x) && x >= 0

function parseBalanceNumber(raw) {
  if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) return undefined
  const n = Number(raw)
  return validNumber(n) ? n : undefined
}

function serviceStatus(error) {
  const match = error instanceof Error && /^SERVICE_HTTP_(\d{3})$/.exec(error.message)
  return match ? Number(match[1]) : undefined
}

/**
 * Pure 0.6.14-compatible parser for `GET https://api.deepseek.com/user/balance`.
 * Returns undefined when `is_available` is not a boolean (schema mismatch).
 */
export function parseDeepSeekBalance(json) {
  const infos = Array.isArray(json?.balance_infos) ? json.balance_infos : []
  let balanceCny
  let balanceUsd
  for (const item of infos) {
    if (!item || typeof item !== 'object') continue
    const currency = typeof item.currency === 'string' ? item.currency.trim().toUpperCase() : ''
    const raw = parseBalanceNumber(item.total_balance)
    if (raw === undefined) continue
    if (currency === 'CNY') balanceCny = raw
    else if (currency === 'USD') balanceUsd = raw
  }
  const eligible = json?.is_available
  if (typeof eligible !== 'boolean') return undefined
  return {
    eligible,
    ...(!eligible ? { reason: 'OFFICIAL_BALANCE_INSUFFICIENT' } : {}),
    ...(balanceCny !== undefined ? { balanceCny } : {}),
    ...(balanceUsd !== undefined ? { balanceUsd } : {}),
    ...(eligible && balanceCny === undefined && balanceUsd === undefined ? { quotaUnknown: true } : {}),
  }
}

/**
 * Pure 0.6.14-compatible error classifier (preserves F2 fix: network/DNS/redirect TypeError ->
 * `{ eligible: true, quotaUnknown: true, transientError: true, reason: 'QUOTA_UNAVAILABLE' }`,
 * 404/non-JSON 200 -> `{ eligible: true, quotaUnknown: true }`, 402 -> insufficient, 401/403/abort -> rethrow).
 */
export function classifyDeepSeekLegacyError(error, aborted = false) {
  if (aborted) throw error
  const status = serviceStatus(error)
  if (status === 401 || status === 403) throw error
  if (status === 402) return { eligible: false, reason: 'OFFICIAL_BALANCE_INSUFFICIENT' }
  if ((status !== undefined && TRANSIENT_HTTP_STATUSES.has(status)) || (status === undefined && !(error instanceof SyntaxError))) {
    return {
      eligible: true,
      quotaUnknown: true,
      transientError: true,
      reason: status === undefined ? 'QUOTA_UNAVAILABLE' : error.message,
    }
  }
  return { eligible: true, quotaUnknown: true }
}

function parseReading(data, observedAt, diff) {
  const parsed = parseDeepSeekBalance(data)
  if (!parsed) {
    diff?.('body', 'object', 'invalid')
    return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE' })
  }
  const base = {
    observedAt,
    spendPolicy: 'balance-allowed',
    ...(parsed.balanceCny !== undefined ? { balanceCny: parsed.balanceCny } : {}),
    ...(parsed.balanceUsd !== undefined ? { balanceUsd: parsed.balanceUsd } : {}),
  }
  if (!parsed.eligible) {
    return Object.freeze({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
  }
  if (parsed.quotaUnknown) {
    return Object.freeze({ ...base, state: 'partial' })
  }
  return Object.freeze({ ...base, state: 'measured' })
}

/** @type {import('./types.mjs').QuotaAdapter<'deepseek'>} */
export const deepseekAdapter = Object.freeze({
  id: 'deepseek',
  read: ctx => readMeter(ctx, 'default', 'balance', parseReading),
})

export default deepseekAdapter
