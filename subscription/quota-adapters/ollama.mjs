import { isRecord, readMeter } from './window.mjs'
import { isWindowExpired, normalizeResetIso } from './reset.mjs'

export const OLLAMA_BALANCE_URL = 'https://ollama.com/api/balance'

const validNumber = x => Number.isFinite(x) && x >= 0
const num = v => (typeof v === 'string' && v.trim() ? Number(v) : v)
const amount = v => { const n = num(v); return validNumber(n) ? n : undefined }

const windowAvailable = (w, now) => w.status === 'ok' && w.percent < 100 && !isWindowExpired(w, now)

/**
 * Pure 0.6.14-compatible parser for `GET https://ollama.com/api/balance`.
 * Preserves modern `included.balance_usd` AND legacy `included.{session,weekly}` including
 * exhausted session (`remaining_percent: 0`) without `resets_at` (0.6.14 fix).
 * Ignores `purchased` balance; returns undefined when neither included format is valid.
 */
export function parseOllamaBalance(json, { model = undefined, now = Date.now() } = {}) {
  const bal = json?.included?.balance_usd
  if (!validNumber(bal)) {
    const legacy = [['rolling', json?.included?.session], ['weekly', json?.included?.weekly]]
      .flatMap(([key, w]) => {
        const rem = isRecord(w) ? amount(w.remaining_percent) : undefined
        const resetsAt = typeof w?.resets_at === 'string' ? normalizeResetIso(w.resets_at) : undefined
        // A missing reset time cannot erase a reported zero when a sibling window still has credit.
        if (rem === undefined || rem > 100 || (!resetsAt && rem !== 0)) return []
        const percent = Math.min(100, Math.max(0, 100 - rem))
        return [{ key, percent, ...(resetsAt ? { resetsAt } : {}), status: percent >= 100 ? 'rate-limited' : 'ok' }]
      })
    if (legacy.length) {
      return {
        eligible: legacy.every(w => windowAvailable(w, now)),
        ...(model !== undefined ? { model } : {}),
        windows: legacy,
      }
    }
    return undefined
  }
  // `included.period.until` (UTC, exclusive): only a date string counts; number/null/text are ignored.
  const until = json.included.period?.until
  const resetsAt = typeof until === 'string' ? normalizeResetIso(until) : undefined
  return {
    eligible: bal >= 1,
    hasIncludedCredit: bal >= 1,
    ...(model !== undefined ? { model } : {}),
    includedUsd: bal,
    ...(validNumber(json.included.allowance_usd) ? { allowanceUsd: json.included.allowance_usd } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  }
}

function parseReading(data, observedAt, diff) {
  const parsed = parseOllamaBalance(data, { now: observedAt })
  if (!parsed) {
    diff?.('body', 'object', 'invalid')
    return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE' })
  }
  // Ollama pricing can spill over to `purchased.balance_usd`; /api/balance does not prove spill-off.
  if ('windows' in parsed) {
    const windows = Object.freeze(parsed.windows.map(w => Object.freeze({
      key: w.key,
      kind: w.key === 'rolling' ? 'rolling' : 'fixed',
      unit: 'percent',
      scope: 'account',
      percent: w.percent,
      status: w.status === 'rate-limited' || w.percent >= 100 ? 'exhausted' : 'ok',
      ...(w.resetsAt ? { resetsAt: w.resetsAt } : {}),
    })))
    const base = { observedAt, windows, spendPolicy: 'unknown' }
    if (windows.some(w => w.status === 'exhausted')) {
      return Object.freeze({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
    }
    if (parsed.windows.some(w => w.resetsAt && isWindowExpired(w, observedAt))) {
      return Object.freeze({ ...base, state: 'partial', reason: 'STALE_PERIOD' })
    }
    return Object.freeze({ ...base, state: 'measured' })
  }
  const base = {
    observedAt,
    includedUsd: parsed.includedUsd,
    ...(parsed.allowanceUsd !== undefined ? { allowanceUsd: parsed.allowanceUsd } : {}),
    ...(parsed.resetsAt ? { resetsAt: parsed.resetsAt } : {}),
    spendPolicy: 'unknown',
  }
  if (!parsed.eligible) {
    return Object.freeze({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
  }
  if (isWindowExpired(parsed, observedAt)) {
    return Object.freeze({ ...base, state: 'partial', reason: 'STALE_PERIOD' })
  }
  return Object.freeze({ ...base, state: 'measured' })
}

/** @type {import('./types.mjs').QuotaAdapter<'ollama'>} */
export const ollamaAdapter = Object.freeze({
  id: 'ollama',
  read: ctx => readMeter(ctx, 'default', 'balance', parseReading),
})

export default ollamaAdapter
