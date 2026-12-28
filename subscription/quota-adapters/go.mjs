import { isWindowExpired } from './reset.mjs'
export { isWindowExpired }
import { parseStrictIsoTimestamp, readMeter } from './window.mjs'

export const GO_FLASH_MODEL = 'deepseek-v4.1-flash'
export const GO_SNAPSHOT = 'deepseek/deepseek-v4.1-flash-1214'
export const GO_ORIGIN = 'https://opencode.ai/inference/go'

const GO_WINDOW_KEYS = /** @type {const} */ (['rolling', 'weekly', 'monthly'])
const validNumber = x => Number.isFinite(x) && x >= 0

const windowAvailable = (w, now) => w.status === 'ok' && w.percent < 100 && !isWindowExpired(w, now)

/** Verify OpenCode Go `/v1/models` catalog confirms `deepseek-v4.1-flash` maps to canonical Flash 1214. */
export function verifyGoCatalog(catalog) {
  const match = Array.isArray(catalog?.data) ? catalog.data.find(m => m?.id === GO_FLASH_MODEL) : undefined
  return match?.canonical_id === GO_SNAPSHOT
}

export async function runSnapshotPreflight(snapshotCheck, signal, confirmCatalog, onDiff) {
  if (snapshotCheck === 'opencode-go') await confirmCatalog(signal, onDiff)
}

/** Pure 0.6.14-compatible parser for `GET /inference/go/v1/usage`. Returns undefined on schema mismatch. */
export function parseGoUsage(json, now = Date.now()) {
  const windows = []
  for (const key of GO_WINDOW_KEYS) {
    const w = json?.usage?.[key]
    if (!w || !validNumber(w.percent) || w.percent > 100 || !['ok', 'rate-limited'].includes(w.status) ||
        parseStrictIsoTimestamp(w.resetsAt) === undefined) {
      return undefined
    }
    windows.push({ key, status: w.status, percent: w.percent, resetsAt: w.resetsAt })
  }
  return {
    eligible: windows.every(w => windowAvailable(w, now)),
    snapshot: GO_SNAPSHOT,
    windows,
  }
}

function parseReading(data, observedAt, diff) {
  const parsed = parseGoUsage(data, observedAt)
  if (!parsed) {
    diff?.('body', 'object', 'invalid')
    return Object.freeze({ observedAt, state: 'schema', reason: 'INVALID_RESPONSE' })
  }
  const windows = Object.freeze(parsed.windows.map(w => Object.freeze({
    key: w.key,
    kind: w.key === 'rolling' ? 'rolling' : 'fixed',
    unit: 'percent',
    scope: 'account',
    percent: w.percent,
    status: w.percent >= 100 ? 'exhausted' : w.status,
    resetsAt: w.resetsAt,
  })))
  // Usage API does not expose whether OpenCode "Use balance" overage is disabled.
  const base = { observedAt, windows, spendPolicy: 'unknown' }
  if (windows.some(w => w.status === 'exhausted')) {
    return Object.freeze({ ...base, state: 'exhausted', reason: 'QUOTA_EXHAUSTED' })
  }
  if (parsed.windows.some(w => isWindowExpired(w, observedAt))) {
    return Object.freeze({ ...base, state: 'partial', reason: 'STALE_PERIOD' })
  }
  if (windows.some(w => w.status === 'rate-limited')) {
    return Object.freeze({ ...base, state: 'rate', reason: 'RATE_LIMITED' })
  }
  return Object.freeze({ ...base, state: 'measured' })
}

/** @type {import('./types.mjs').QuotaAdapter<'go'>} */
export const goAdapter = Object.freeze({
  id: 'go',
  read: ctx => readMeter(ctx, 'default', 'usage', parseReading),
})

export default goAdapter
