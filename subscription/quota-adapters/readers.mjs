/**
 * L4 厂商额度抓取与解析适配器（受 INV-12B `quota-adapters/` 豁免）。
 *
 * 显式白名单 `QUOTA_READERS` 保留旧有 QuotaKind，并通过 registry 接入新计划；任何未知 QuotaKind 均不会命中白名单，
 * 绝不回落到 `ollama.com` 或携带凭据发往任何外部主机（INV-06.1）。
 * 所有出站请求发包前均经 `isSafePublicHttpsUrl` 校验，拒绝明文 http:// 及环回/内网/元数据地址（INV-06.2）。
 */
import { setTimeout as delay } from 'node:timers/promises'
import { isSafePublicHttpsUrl } from '../channels.ts'
import { describeShape } from '../differences.ts'
import { GO_ORIGIN, parseGoUsage, verifyGoCatalog, runSnapshotPreflight } from './go.mjs'
import { OLLAMA_BALANCE_URL, parseOllamaBalance } from './ollama.mjs'
import { parseDeepSeekBalance, classifyDeepSeekLegacyError } from './deepseek.mjs'
import { EXTRA_GRACE_MS, commandAllowance, commandUsageWindow, parseCommandPlan } from './command-code.mjs'
import { parseSyntheticQuotas } from './synthetic.mjs'
import { isWindowExpired as expired } from './reset.mjs'
import { createQuotaGet } from './http.mjs'
import { dispatchQuotaRead } from './registry.mjs'
export { runSnapshotPreflight }

const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504])

const validNumber = x => Number.isFinite(x) && x >= 0
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v)

/** A window whose reset time has passed describes a period that is over: the reading is stale. */
export const isWindowExpired = w => expired(w)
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
  if (!verifyGoCatalog(catalog)) {
    onDiff?.('schema_changed', 'go', 'data[].{id,canonical_id}', describeShape(catalog))
    throw Error('FLASH_1214_NOT_CONFIRMED')
  }
}

const num = v => (typeof v === 'string' && v.trim() ? Number(v) : v)
const amount = v => { const n = num(v); return validNumber(n) ? n : undefined }
const credit = v => { const n = num(v); return Number.isFinite(n) ? Math.max(0, n) : undefined }

// The old report counts included free credits. Keep this projection separate from
// the stricter registry reader, which never treats those credits as spend proof.
function commandMeter({ credits, windowLimits, payAsYouGoCredits }, subscriptions, summary) {
  const purchased = credit(credits?.purchasedCredits) ?? credit(credits?.payAsYouGoCredits) ?? credit(payAsYouGoCredits)
  if (!record(credits) && !record(windowLimits) && purchased === undefined) return
  const { inactive, start, end } = parseCommandPlan(subscriptions)
  const windows = []
  for (const [key, w] of [['rolling', windowLimits?.fiveHour], ['weekly', windowLimits?.weekly]]) {
    const window = commandUsageWindow(key, w?.used, w?.cap, w?.resetAt, w?.exceeded)
    if (window?.status === 'ok' && isWindowExpired(window)) delete window.resetsAt
    if (window) windows.push(window)
  }
  const monthly = credit(credits?.monthlyCredits)
  const free = credit(credits?.freeCredits)
  // A deactivated plan can still report leftover credits alongside a spendable top-up.
  const cashOnly = purchased !== undefined && (inactive || (monthly === undefined && !(free > 0)))
  const includedUsd = cashOnly ? 0 : monthly === undefined ? free : amount(monthly + (free ?? 0))
  const { direct, inferred } = commandAllowance(credits, summary, start)
  const allowanceUsd = direct ?? inferred
  const below = credits?.belowThreshold === true
  if (allowanceUsd && includedUsd !== undefined) {
    windows.push(commandUsageWindow('monthly', Math.max(0, allowanceUsd - includedUsd), allowanceUsd, end, below))
  }
  // Exclude purchased credits so neither an exhausted plan nor a cash-only account can stay eligible.
  const balances = [monthly, free].filter(validNumber)
  const exceeded = windowLimits?.exceeded
  const exhausted = below || inactive || cashOnly || exceeded === true || (typeof exceeded === 'string' && exceeded.length > 0)
    || (balances.length > 0 && balances.every(n => n === 0))
  const eligible = !exhausted && windows.every(windowAvailable)
  return {
    eligible,
    ...(windows.length ? { windows } : {}),
    ...(cashOnly ? { cashOnly: true } : {}),
    ...(end && !allowanceUsd && monthly !== undefined ? { resetsAt: end } : {}),
    ...(includedUsd !== undefined ? { includedUsd } : {}),
    ...(allowanceUsd ? { allowanceUsd } : {}),
    ...(exhausted ? { reason: 'INSUFFICIENT_CREDITS' } : {}),
    ...(eligible && !windows.length && includedUsd === undefined && !allowanceUsd ? { quotaUnknown: true } : {}),
  }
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
  const meter = isCommandCode ? commandMeter(data ?? {}, subscriptions, summary) : parseSyntheticQuotas(data)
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
  const meter = parseGoUsage(json)
  if (meter) return meter
  onDiff?.('schema_changed', binding.route, 'usage.{rolling,weekly,monthly}.{percent,status,resetsAt}', describeShape(json))
  throw Error('METER_UNAVAILABLE')
}

async function readOllama({ binding, token, signal, onDiff }) {
  const json = await serviceJson(OLLAMA_BALANCE_URL, signal, 'Bearer ' + token, binding.route, onDiff)
  const meter = parseOllamaBalance(json, { model: binding.model })
  if (meter) return meter
  onDiff?.('schema_changed', binding.route, 'included.balance_usd:number', describeShape(json))
  throw Error('INCLUDED_USAGE_UNKNOWN')
}

async function readDeepSeek({ binding, token, signal, onDiff }) {
  const url = new URL(binding.baseURL).origin + '/user/balance'
  let json
  try {
    json = await serviceJson(url, signal, 'Bearer ' + token, binding.route, onDiff)
  } catch (error) {
    return classifyDeepSeekLegacyError(error, signal?.aborted)
  }
  const meter = parseDeepSeekBalance(json)
  if (meter) return meter
  onDiff?.('schema_changed', binding.route, '{is_available,balance_infos[]}', describeShape(json))
  return { eligible: true, quotaUnknown: true }
}

async function readPlan({ binding, token, signal, catalog }) {
  if (!catalog || catalog.tier !== 'A' || catalog.id !== binding.route || !catalog.supportedModelIds.includes(binding.model))
    throw Error('UNAPPROVED_PROVIDER_TARGET')
  const { quota, variant } = catalog
  const get = createQuotaGet({ adapterId: quota, variant, baseURL: binding.baseURL, token, signal })
  const reading = await dispatchQuotaRead(quota, { variant, model: binding.model, now: Date.now(), get, signal })
  signal.throwIfAborted()
  const { state, reason, windows, proof } = reading
  if (state === 'auth') throw Error('INVALID_CREDENTIAL')
  if (state !== 'measured' && state !== 'exhausted') throw Error(reason ?? 'METER_UNAVAILABLE')
  const spendAllowed = reading.spendPolicy === 'balance-denied'
    || (catalog.billingBoundary === 'mixed' && Boolean(catalog.overageConsent) && reading.spendPolicy === 'unknown')
  const eligible = state === 'measured' && spendAllowed
    && (catalog.billingBoundary !== 'requires-proof' || (proof?.state === 'active' && proof.spendPolicy === 'subscription-only'))
  return { eligible, windows, ...(proof ? { proof } : {}), ...(reason ? { reason } : {}) }
}

async function readNone() {
  return { eligible: true, quotaUnknown: true, reason: 'UNSUPPORTED_QUOTA_KIND' }
}

/** Strict whitelist of supported QuotaKind adapters; never falls back to any external vendor endpoint. */
export const QUOTA_READERS = Object.freeze(Object.assign(Object.create(null), {
  'opencode-go': readOpenCodeGo,
  'ollama': readOllama,
  'deepseek': readDeepSeek,
  'command-code': async ctx => readCustomQuota(ctx, true),
  'synthetic': async ctx => readCustomQuota(ctx, false),
  nanogpt: readPlan,
  mimo: readPlan,
  stepfun: readPlan,
  chutes: readPlan,
  // Shows the windows. Kimi stays ineligible; MiniMax requires explicit user overageConsent in LinesState.
  kimi: readPlan,
  minimax: readPlan,
  'none': readNone,
}))

export function getQuotaReader(quota) {
  return typeof quota === 'string' && Object.hasOwn(QUOTA_READERS, quota) ? QUOTA_READERS[quota] : undefined
}
