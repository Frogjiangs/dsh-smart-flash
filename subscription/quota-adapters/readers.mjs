/**
 * L4 厂商额度抓取与解析适配器（受 INV-12B `quota-adapters/` 豁免）。
 *
 * 显式白名单 `QUOTA_READERS` 严格限定已声明的 6 种 QuotaKind；任何未知 QuotaKind 均不会命中白名单，
 * 绝不回落到 `ollama.com` 或携带凭据发往任何外部主机（INV-06.1）。
 * 所有出站请求发包前均经 `isSafePublicHttpsUrl` 校验，拒绝明文 http:// 及环回/内网/元数据地址（INV-06.2）。
 */
import { setTimeout as delay } from 'node:timers/promises'
import { isSafePublicHttpsUrl } from '../channels.ts'
import { describeShape } from '../differences.ts'
import { GO_FLASH_MODEL, GO_ORIGIN, GO_SNAPSHOT } from '../profiles/builtin.ts'

const OLLAMA_BALANCE_URL = 'https://ollama.com/api/balance'
const EXTRA_GRACE_MS = 1_500
const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504])

const validNumber = x => Number.isFinite(x) && x >= 0
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v)

/** A window whose reset time has passed describes a period that is over: the reading is stale. */
export const isWindowExpired = w => Date.parse(w.resetsAt) <= Date.now()
const windowAvailable = w => w.status === 'ok' && w.percent < 100 && !isWindowExpired(w)

async function serviceJson(
  url,
  signal,
  authorization,
  line = 'unknown',
  onDiff,
  { userAgent = 'DSH-Smart-Flash/0.2', require200 = false } = {},
) {
  if (!isSafePublicHttpsUrl(url)) throw Error('UNAPPROVED_PROVIDER_TARGET')
  const headers = { accept: 'application/json', 'user-agent': userAgent }
  if (authorization) headers.authorization = authorization
  const res = await fetch(url, { headers, signal, redirect: 'error', cache: 'no-store' })
  if (!res.ok || (require200 && res.status !== 200)) {
    await res.body?.cancel()
    onDiff?.('unknown_error', line, 'HTTP 200', 'HTTP_' + res.status)
    throw Error('SERVICE_HTTP_' + res.status)
  }
  try {
    return await res.json()
  } catch (e) {
    onDiff?.('schema_changed', line, 'JSON body', 'non-JSON 200')
    throw e
  }
}

export async function confirmGoCatalog(signal, onDiff) {
  const catalog = await serviceJson(GO_ORIGIN + '/v1/models', signal, undefined, 'go', onDiff)
  const match = Array.isArray(catalog?.data) ? catalog.data.find(m => m?.id === GO_FLASH_MODEL) : undefined
  if (match?.canonical_id !== GO_SNAPSHOT) {
    onDiff?.('schema_changed', 'go', 'data[].{id,canonical_id}', describeShape(catalog))
    throw Error('FLASH_1214_NOT_CONFIRMED')
  }
}

export async function runSnapshotPreflight(snapshotCheck, signal, confirmCatalog, onDiff) {
  if (snapshotCheck === 'opencode-go') await confirmCatalog(signal, onDiff)
}

const num = v => (typeof v === 'string' && v.trim() ? Number(v) : v)
const amount = v => { const n = num(v); return validNumber(n) ? n : undefined }
const credit = v => { const n = num(v); return Number.isFinite(n) ? Math.max(0, n) : undefined }

function normalizeResetIso(v) {
  // Date.parse('0') is a date in 2000. A missing reset is not an expired window.
  const ms = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}(?:T|$)/i.test(v) ? Date.parse(v)
    : validNumber(v) ? (v < 1e12 ? v * 1000 : v) : NaN
  const date = new Date(ms)
  return date.getTime() > 0 ? date.toISOString() : ''
}

function usageWindow(key, used, cap, resetAt, exceeded) {
  used = amount(used)
  cap = amount(cap)
  if (used === undefined || !cap) return
  return {
    key,
    percent: Math.min(100, used / cap * 100),
    resetsAt: normalizeResetIso(resetAt),
    status: exceeded === true || used >= cap ? 'rate-limited' : 'ok',
  }
}

function periodEnd(data) {
  const rows = data?.subscriptions ?? data?.subscription ?? data
  const plans = (Array.isArray(rows) ? rows : [rows]).filter(p => normalizeResetIso(p?.currentPeriodEnd))
  const active = plans.filter(p => p.status === 'active' || p.status === 'trialing')
  const plan = active.find(p => p.planId) ?? active[0] ?? plans.find(p => !p.status)
  return plan?.currentPeriodEnd
}

function commandMeter({ credits, windowLimits }, subscriptions, summary) {
  if (!record(credits) && !record(windowLimits)) return
  const windows = []
  for (const [key, w] of [['rolling', windowLimits?.fiveHour], ['weekly', windowLimits?.weekly]]) {
    const window = usageWindow(key, w?.used, w?.cap, w?.resetAt, w?.exceeded)
    if (window) windows.push(window)
  }
  const monthly = credit(credits?.monthlyCredits)
  const free = credit(credits?.freeCredits)
  const purchased = credit(credits?.purchasedCredits)
  // Without a monthly plan, purchased top-up credits are pay-as-you-go and never count as subscription balance.
  const cashOnly = monthly === undefined && purchased !== undefined && !((free ?? 0) > 0)
  const includedUsd = cashOnly ? 0 : monthly === undefined ? free : amount(monthly + (free ?? 0))
  const cost = amount(summary?.totalCost)
  const inferred = monthly !== undefined && cost !== undefined ? monthly + cost : undefined
  const allowanceUsd = [
    credits?.monthlyAllowance, credits?.monthlyLimit, credits?.totalMonthlyCredits,
    summary?.totalMonthlyCredits, summary?.monthlyAllowance, inferred,
  ].map(amount).find(n => n > 0)
  const below = credits?.belowThreshold === true
  if (allowanceUsd && includedUsd !== undefined) {
    windows.push(usageWindow('monthly', Math.max(0, allowanceUsd - includedUsd), allowanceUsd, periodEnd(subscriptions), below))
  }
  // Exclude purchased credits so neither an exhausted plan nor a cash-only account can stay eligible.
  const balances = [monthly, free].filter(validNumber)
  const exceeded = windowLimits?.exceeded
  const exhausted = below || cashOnly || exceeded === true || (typeof exceeded === 'string' && exceeded.length > 0)
    || (balances.length > 0 && balances.every(n => n === 0))
  const eligible = !exhausted && windows.every(windowAvailable)
  return {
    eligible,
    ...(windows.length ? { windows } : {}),
    ...(includedUsd !== undefined ? { includedUsd } : {}),
    ...(allowanceUsd ? { allowanceUsd } : {}),
    ...(exhausted ? { reason: 'INSUFFICIENT_CREDITS' } : {}),
    ...(eligible && !windows.length && includedUsd === undefined && !allowanceUsd ? { quotaUnknown: true } : {}),
  }
}

/** A Synthetic weekly limit (`planWeeklyLimit`, or `weeklyTokenLimit` before it) as a window. It comes back a little
 * every 202 minutes (2 %), so `nextRegenAt` is no reset of the whole week. It is kept only once the limit is used up,
 * as the moment some comes back; while some is left, or when full with a `nextRegenAt` already past, the window has
 * no reset time, so it is never taken for expired. A negative share left counts as none. */
function syntheticWeek(w) {
  const left = record(w) ? credit(w.percentRemaining) : undefined
  if (left === undefined) return
  const percent = Math.min(100, Math.max(0, 100 - left))
  const out = percent >= 100
  return { key: 'weekly', percent, resetsAt: out ? normalizeResetIso(w.nextRegenAt) : '', status: out ? 'rate-limited' : 'ok' }
}

/** The 5-hour limit Synthetic reported next to `weeklyTokenLimit` (`rollingFiveHourLimit`, in requests). Overdrawn
 * (`remaining` at or below 0) is used up until `nextTickAt`. */
function syntheticHours(r) {
  if (!record(r)) return
  const left = credit(r.remaining)
  const max = amount(r.max)
  if (left === undefined || !(max > 0)) return
  const out = left <= 0
  return usageWindow('rolling', Math.max(0, max - left), max, out ? r.nextTickAt : '', out)
}

/** `GET /v2/quotas`, newest shape first, as Synthetic's own client reads it: the weekly plan limit alone (today's plans
 * have no 5-hour or monthly limit); else the 5-hour and weekly token limits; else the old 5-hour `subscription`. */
function syntheticMeter(data) {
  const plan = syntheticWeek(data?.planWeeklyLimit)
  if (plan) return { eligible: windowAvailable(plan), windows: [plan] }
  const windows = [syntheticHours(data?.rollingFiveHourLimit), syntheticWeek(data?.weeklyTokenLimit)].filter(Boolean)
  if (windows.length) return { eligible: windows.every(windowAvailable), windows }
  const s = data?.subscription
  const window = usageWindow('rolling', s?.requests, s?.limit, s?.renewsAt)
  if (window) return { eligible: window.status === 'ok' && !isWindowExpired(window), windows: [window] }
}

function serviceStatus(error) {
  const match = error instanceof Error && /^SERVICE_HTTP_(\d{3})$/.exec(error.message)
  return match ? Number(match[1]) : undefined
}

async function readCustomQuota({ binding, token, signal, onDiff }, isCommandCode) {
  const origin = new URL(binding.baseURL).origin
  const options = { require200: true, userAgent: isCommandCode ? 'cli' : undefined }
  const get = (path, s) => serviceJson(origin + path, s, 'Bearer ' + token, binding.route, undefined, options)
  const unknown = { eligible: true, quotaUnknown: true }
  // Query subscriptions & usage summary alongside credits; wait briefly so real-network latency does not drop monthly info.
  let subscriptions, summary, extras, waitForExtras
  if (isCommandCode) {
    extras = new AbortController()
    const s = AbortSignal.any([signal, extras.signal])
    const extraWork = Promise.allSettled([
      get('/alpha/billing/subscriptions', s).then(v => { subscriptions = v }),
      get('/alpha/usage/summary', s).then(v => { summary = v }),
    ])
    waitForExtras = () => Promise.race([
      extraWork,
      delay(EXTRA_GRACE_MS, undefined, { signal: s, ref: false }),
    ])
  }
  let data
  try {
    data = await get(isCommandCode ? '/alpha/billing/credits' : '/v2/quotas', signal)
    signal.throwIfAborted()
    if (waitForExtras) {
      await waitForExtras()
      signal.throwIfAborted()
    }
  } catch (error) {
    signal.throwIfAborted()
    const status = serviceStatus(error)
    if (status === 401) throw error
    if (status === 402) return { eligible: false, reason: 'INSUFFICIENT_CREDITS' }
    const reason = status === undefined ? 'QUOTA_UNAVAILABLE' : error.message
    if (error instanceof SyntaxError) onDiff?.('schema_changed', binding.route, 'JSON body', 'non-JSON 200')
    else onDiff?.('unknown_error', binding.route, 'HTTP 200', reason)
    if (TRANSIENT_HTTP_STATUSES.has(status) || (status === undefined && !(error instanceof SyntaxError))) {
      return { eligible: false, quotaUnknown: true, transientError: true, reason }
    }
    // HTTP 403/404/3xx or non-JSON 200 keep `{ eligible: true, quotaUnknown: true }` so restricted custom quota
    // endpoints remain usable on fresh lines while `line-health.ts` preserves any existing `line.spent` (INV-05.3).
    return unknown
  } finally {
    extras?.abort()
  }
  const meter = isCommandCode ? commandMeter(data ?? {}, subscriptions, summary) : syntheticMeter(data)
  if (meter) return meter
  // Even field names in an unrecognized reply can echo the credential. Record only the type.
  onDiff?.(
    'schema_changed',
    binding.route,
    isCommandCode ? 'billing.{credits,windowLimits}' : 'planWeeklyLimit|weeklyTokenLimit|rollingFiveHourLimit|subscription',
    describeShape(data, 2),
  )
  return unknown
}

async function readOpenCodeGo({ binding, token, signal, onDiff }) {
  const json = await serviceJson(GO_ORIGIN + '/v1/usage', signal, 'Bearer ' + token, binding.route, onDiff)
  const windows = ['rolling', 'weekly', 'monthly'].map(key => {
    const w = json?.usage?.[key]
    // Date.parse coerces, so 2027 or [iso] would pass; the window contract carries a string.
    if (!w || !validNumber(w.percent) || w.percent > 100 || !['ok', 'rate-limited'].includes(w.status) ||
        typeof w.resetsAt !== 'string' || !Number.isFinite(Date.parse(w.resetsAt))) {
      onDiff?.('schema_changed', binding.route, 'usage.{rolling,weekly,monthly}.{percent,status,resetsAt}', describeShape(json))
      throw Error('METER_UNAVAILABLE')
    }
    return { key, status: w.status, percent: w.percent, resetsAt: w.resetsAt }
  })
  return {
    eligible: windows.every(windowAvailable),
    snapshot: GO_SNAPSHOT,
    windows,
  }
}

async function readOllama({ binding, token, signal, onDiff }) {
  const json = await serviceJson(OLLAMA_BALANCE_URL, signal, 'Bearer ' + token, binding.route, onDiff)
  const bal = json?.included?.balance_usd
  if (!validNumber(bal)) {
    const legacy = [['rolling', json?.included?.session], ['weekly', json?.included?.weekly]]
      .flatMap(([key, w]) => {
        const rem = record(w) ? amount(w.remaining_percent) : undefined
        const resetsAt = typeof w?.resets_at === 'string' ? normalizeResetIso(w.resets_at) : ''
        if (rem === undefined || rem > 100 || !resetsAt) return []
        const percent = Math.min(100, Math.max(0, 100 - rem))
        return [{ key, percent, resetsAt, status: percent >= 100 ? 'rate-limited' : 'ok' }]
      })
    if (legacy.length) {
      return { eligible: legacy.every(windowAvailable), model: binding.model, windows: legacy }
    }
    onDiff?.('schema_changed', binding.route, 'included.balance_usd:number', describeShape(json))
    throw Error('INCLUDED_USAGE_UNKNOWN')
  }
  // `included.period.until` (UTC, exclusive) is when the plan's month ends and the balance starts again. Only a date
  // string counts (the docs give RFC 3339); a number, null or text is left out, as before this was read.
  const until = json.included.period?.until
  const resetsAt = typeof until === 'string' ? normalizeResetIso(until) : ''
  return {
    eligible: bal >= 1,
    hasIncludedCredit: bal >= 1,
    model: binding.model,
    includedUsd: bal,
    ...(validNumber(json.included.allowance_usd) ? { allowanceUsd: json.included.allowance_usd } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  }
}

async function readDeepSeek({ binding, token, signal, onDiff }) {
  const url = new URL(binding.baseURL).origin + '/user/balance'
  let json
  try {
    json = await serviceJson(url, signal, 'Bearer ' + token, binding.route, onDiff)
  } catch (error) {
    if (signal?.aborted) throw error
    const status = serviceStatus(error)
    if (status === 401 || status === 403) throw error
    if (status === 402) {
      return { eligible: false, reason: 'OFFICIAL_BALANCE_INSUFFICIENT' }
    }
    if (TRANSIENT_HTTP_STATUSES.has(status) || (status === undefined && !(error instanceof SyntaxError))) {
      return {
        eligible: true,
        quotaUnknown: true,
        transientError: true,
        reason: status === undefined ? 'QUOTA_UNAVAILABLE' : error.message,
      }
    }
    return { eligible: true, quotaUnknown: true }
  }
  const infos = Array.isArray(json?.balance_infos) ? json.balance_infos : []
  let balanceCny
  let balanceUsd
  for (const item of infos) {
    if (!item || typeof item !== 'object') continue
    const currency = typeof item.currency === 'string' ? item.currency.trim().toUpperCase() : ''
    const raw = Number(item.total_balance)
    if (!validNumber(raw)) continue
    if (currency === 'CNY') balanceCny = raw
    else if (currency === 'USD') balanceUsd = raw
  }
  const eligible = json?.is_available
  if (typeof eligible !== 'boolean') {
    onDiff?.('schema_changed', binding.route, '{is_available,balance_infos[]}', describeShape(json))
    return { eligible: true, quotaUnknown: true }
  }
  return {
    eligible,
    ...(!eligible ? { reason: 'OFFICIAL_BALANCE_INSUFFICIENT' } : {}),
    ...(balanceCny !== undefined ? { balanceCny } : {}),
    ...(balanceUsd !== undefined ? { balanceUsd } : {}),
    ...(eligible && balanceCny === undefined && balanceUsd === undefined ? { quotaUnknown: true } : {}),
  }
}

async function readNone() {
  return { eligible: true, quotaUnknown: true }
}

/** Strict whitelist of supported QuotaKind adapters; never falls back to any external vendor endpoint. */
export const QUOTA_READERS = Object.freeze(Object.assign(Object.create(null), {
  'opencode-go': readOpenCodeGo,
  'ollama': readOllama,
  'deepseek': readDeepSeek,
  'command-code': async ctx => readCustomQuota(ctx, true),
  'synthetic': async ctx => readCustomQuota(ctx, false),
  'none': readNone,
}))

export function getQuotaReader(quota) {
  return typeof quota === 'string' && Object.hasOwn(QUOTA_READERS, quota) ? QUOTA_READERS[quota] : undefined
}
