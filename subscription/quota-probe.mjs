import { validateQuotaCredential } from './quota-adapters/credential-kind.mjs'
import { QUOTA_TARGETS, approvedTarget, createDiffCollector, createQuotaGet, readQuotaResponse, targetScope } from './quota-adapters/http.mjs'
import { MeterFailure, parseIso, readingToMeterReasonCode, validateCredentialPrefix } from './quota-adapters/window.mjs'
import { CATALOG_PROFILES_0615, getCatalogProfile, normalizeExactBase } from './profiles/catalog-0615.mjs'
import { QUOTA_ADAPTERS, normalizeLegacyQuotaKind } from './quota-adapters/registry.mjs'

export const DEFAULT_PROBE_TIMEOUT_MS = 8_000
export const MAX_PROBE_TIMEOUT_MS = 10_000
export const PROBE_REASON_CODES = Object.freeze([
  'METER_UNAVAILABLE', 'AUTH_INVALID', 'QUOTA_EXHAUSTED', 'MODEL_NOT_FOUND', 'UNSUPPORTED_QUOTA_KIND',
])

const UNSEEN = /[\0-\x08\v\f\x0e-\x1f\x7f-\x9f\u200b\ufeff]/g
const SECRET_RES = [
  /\bauthorization\s*(?:[:=]\s*|\s+)(?:(?:bearer|token|basic|apikey|api[-_]?key)\s+)?[^\s,;'"}\]]+/gi,
  /\b(?:set-)?cookie\s*(?:[:=]\s*|\s+)[^\r\n;,'"}]+/gi,
  /\b(?:x-api-key|api[-_]?key|x-auth-token|x-goog-api-key|anthropic-api-key)\s*(?:[:=]\s*|\s+)[^\s,;'"}\]]+/gi,
  /\bbearer\s+\S+/gi,
  /(?:(?<![A-Za-z0-9])|(?<=%[0-9A-Fa-f]{2}))(?:sk|pk|rk|ak|tp|oc_sk|syn|cmd|gh[pousr]|github_pat|glpat|xox[abprs]|gsk|hf|xai|whsec|npm)[-_][A-Za-z0-9._-]{4,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g,
  /(?<![A-Za-z0-9])[0-9a-f]{32}\.[A-Za-z0-9_-]{6,}/gi,
  /(?<=:\/\/)[^\s/@]+@/g,
  /([?&][^=&#\s]*(?:key|token|secret|auth|sig|pass|cred)[^=&#\s]*)=[^&#\s"'<>\\]*/gi,
]

export function scrubSecrets(text, secrets = []) {
  if (typeof text !== 'string' || !text) return ''
  let out = text.slice(0, 2000).replace(UNSEEN, '')
  const list = (Array.isArray(secrets) ? secrets : [secrets]).filter(s => typeof s === 'string').map(s => s.trim()).filter(s => s.length >= 4)
  for (const key of list) {
    const buf = Buffer.from(key, 'utf8')
    const vars = [key, encodeURIComponent(key), buf.toString('base64'), buf.toString('base64url'), ...(key.length >= 10 ? [key.slice(0, 10), key.slice(-10)] : [])]
    for (const v of vars) if (v) out = out.replace(new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '[REDACTED]')
  }
  for (const re of SECRET_RES) out = out.replace(re, (...m) => (m[1] ? `${m[1]}=[REDACTED]` : '[REDACTED]'))
  return out.replace(/(?:\[REDACTED\]\s*){2,}/g, '[REDACTED] ').trim().slice(0, 240)
}

export function redactEndpoint(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return undefined
  try { const u = new URL(rawUrl); return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin + u.pathname : undefined }
  catch { return undefined }
}

function validIso(value) {
  const ms = parseIso(value)
  if (ms !== undefined) return new Date(ms).toISOString()
}

function sanitizeWindow(w) {
  if (!w || !['rolling', '4h', 'daily', 'weekly', 'monthly', 'period'].includes(w.key)
    || !['rolling', 'fixed', 'anchored', 'regenerating'].includes(w.kind)
    || !['tokens', 'credits', 'requests', 'percent', 'usd'].includes(w.unit)
    || !['account', 'key', 'seat', 'workspace', 'model'].includes(w.scope)
    || !['ok', 'rate-limited', 'exhausted', 'unknown', 'uncapped'].includes(w.status)) return
  const out = { key: w.key, kind: w.kind, unit: w.unit, scope: w.scope, status: w.status }
  for (const f of ['durationMs', 'used', 'limit', 'remaining', 'percent'])
    if (Number.isFinite(w[f]) && w[f] >= 0) out[f] = w[f]
  for (const f of ['resetsAt', 'nextRefillAt']) {
    const at = validIso(w[f])
    if (at) out[f] = at
  }
  return Object.freeze(out)
}

// The overseas MiMo meter reports credits, with no indication of the overage policy in those regions.
const resolveBillingGuard = (r, p) => (p?.quota === 'mimo' && p.variant !== 'cn-personal') || r?.spendPolicy === 'balance-allowed' ? 'warn-hybrid'
  : (r?.spendPolicy === 'balance-denied' || (p?.tier === 'B' && p.billingBoundary === 'hard-stop')) ? 'subscription-only' : 'warn-hybrid'

function mapReasonCode(r, status) {
  if (r.state === 'measured') return undefined
  if (r.state === 'unmetered') return 'UNSUPPORTED_QUOTA_KIND'
  if (r.reason === 'CHUTES_ME_FORBIDDEN') return 'AUTH_INVALID'
  if (r.reason === 'CHUTES_NO_SUBSCRIPTION' || r.reason === 'CHUTES_TIER_TOO_LOW'
    || r.reason === 'CHUTES_BALANCE_POSITIVE' || r.reason === 'CHUTES_INVOICE_ENABLED'
    || r.reason === 'VENICE_USD_BALANCE_POSITIVE') return 'METER_UNAVAILABLE'
  if (r.reason === 'FORBIDDEN' || status === 401 || status === 403) return 'AUTH_INVALID'
  if (r.reason === 'BILLING_DENIED' || status === 402) return 'QUOTA_EXHAUSTED'
  return readingToMeterReasonCode(r) ?? 'METER_UNAVAILABLE'
}

// Explicitly injected transports (fixtures, CLI) share the same operation, status and body guards.
async function fetchQuota(fetchImpl, binding, op, signal, now) {
  const url = approvedTarget(binding, op)
  if (!url) throw new MeterFailure('forbidden', 'UNAPPROVED_PROVIDER_TARGET')
  const headers = { accept: 'application/json', 'accept-encoding': 'identity', 'cache-control': 'no-store',
    authorization: 'Bearer ' + binding.token, 'user-agent': 'DSH-Smart-Flash' }
  const res = await fetchImpl(url, { method: 'GET', headers, signal, redirect: 'error', cache: 'no-store', credentials: 'omit' })
  binding.onStatus(op, res.status)
  let body = res.body
  if (res.status === 200 && !res.redirected && !body?.getReader && !body?.[Symbol.asyncIterator]) {
    signal.throwIfAborted()
    const text = res.text ? await res.text() : JSON.stringify(await res.json())
    body = [Buffer.from(text)]
  }
  return readQuotaResponse({ status: res.status, redirected: res.redirected, headers: res.headers, body },
    signal, now, binding.diff)
}

function buildResult(f) {
  const windows = Object.freeze((f.windows ?? []).map(sanitizeWindow).filter(Boolean))
  const resetsAt = validIso(f.resetsAt)
  const rawSummary = [
    f.httpStatus !== undefined ? `HTTP ${f.httpStatus}` : (f.timedOut ? 'timeout' : f.state),
    `${f.latencyMs}ms`, f.state, f.reasonCode ?? `${windows.length}w`, ...(f.error ? [f.error] : []),
  ].join(' · ')
  const opt = Object.fromEntries(
    ['reasonCode', 'detailReason', 'model', 'choices', 'overageWarning', 'httpStatus', 'redactedEndpoint', 'includedUsd', 'allowanceUsd',
      'balanceCny', 'balanceUsd', 'retryAfterMs', 'error'].filter(k => f[k] !== undefined).map(k => [k, f[k]]),
  )
  return Object.freeze({
    ok: f.ok, adapterId: f.adapterId, quotaKind: f.quotaKind, state: f.state, ...opt,
    ...(f.state === 'unmetered' || f.state === 'unsupported' ? { quotaUnknown: true } : {}),
    latencyMs: f.latencyMs, windows, billingGuard: f.billingGuard,
    ...(resetsAt !== undefined ? { resetsAt } : {}), ...(f.timedOut ? { timedOut: true } : {}),
    diffs: f.diffs ?? Object.freeze([]), rawSummary, observedAt: f.observedAt,
  })
}

export async function runQuotaReadProbe(options = {}) {
  const { adapterId, config = {}, apiKey, fetchImpl, timeoutMs, now, registry, signal: extSignal } = options
  const observedAt = typeof now === 'function' ? now() : (typeof now === 'number' ? now : Date.now())
  const t0 = typeof now === 'function' ? observedAt : performance.now()
  const elapsed = () => Math.max(0, Math.round((typeof now === 'function' ? now() : performance.now()) - t0))
  const profile = getCatalogProfile(adapterId)
  const kind = profile?.quota ?? normalizeLegacyQuotaKind(adapterId) ?? (adapterId === 'none' ? 'none' : undefined)
  const spec = kind && QUOTA_TARGETS[kind]
  const primaryOp = spec && Object.keys(spec.endpoints)[0]
  // Only local literals are ever reflected. Discard upstream URL, body, labels and error text.
  // A plan sold in several regions is read only in the region of its profile.
  const region = spec?.variants ? profile?.variant : spec?.variant
  const redactedEndpoint = targetScope(spec, region)?.endpoints[primaryOp] ?? profile?.exactBases[0]
  const identity = { adapterId: profile ? adapterId : 'none', quotaKind: kind ?? 'none', redactedEndpoint, observedAt, overageWarning: profile?.overageWarning }
  const fail = (state, reasonCode, detailReason, choices) => buildResult({
    ...identity, ok: false, choices, state, reasonCode, detailReason, latencyMs: elapsed(), timedOut: detailReason === 'TIMEOUT',
    billingGuard: resolveBillingGuard(undefined, profile),
  })
  if (extSignal?.aborted)
    return fail('transient', 'METER_UNAVAILABLE', extSignal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'CANCELLED')
  if (kind === 'none' && profile && apiKey !== undefined && !validateCredentialPrefix(profile.credentialKind, apiKey))
    return fail('auth', 'AUTH_INVALID', 'AUTH_INVALID')
  const reg = registry ?? QUOTA_ADAPTERS
  const adapter = typeof adapterId === 'string' && Object.hasOwn(reg, kind ?? adapterId) ? reg[kind ?? adapterId] : undefined
  if (!adapter || typeof adapter.read !== 'function' || config.tier === 'C' || profile?.tier === 'C')
    return fail(kind === 'none' ? 'unmetered' : 'unsupported', 'UNSUPPORTED_QUOTA_KIND', 'UNSUPPORTED_QUOTA_KIND')
  // The product name alone does not say which region the key belongs to. Never guess one.
  if (spec?.variants && !profile) return fail('unsupported', 'METER_UNAVAILABLE', 'PLAN_REGION_REQUIRED',
    CATALOG_PROFILES_0615.filter(p => p.quota === kind).map(p => p.id))
  const variant = config.variant ?? region
  const baseURL = config.baseURL === undefined ? targetScope(spec, variant)?.bases[0] : normalizeExactBase(config.baseURL)
  if (!spec || (spec.variants && variant !== region) || (config.profileId !== undefined && getCatalogProfile(config.profileId) !== profile)
    || !approvedTarget({ adapterId: kind, variant, baseURL, url: config.endpoint }, primaryOp))
    return fail('forbidden', 'METER_UNAVAILABLE', 'UNAPPROVED_PROVIDER_TARGET')
  const model = config.model ?? profile?.supportedModelIds[0]
  if (!profile?.supportedModelIds.includes(model) || (config.requireFlash1214 && !profile.flash1214Ids.includes(model)))
    return fail('unsupported', 'MODEL_NOT_FOUND', 'MODEL_NOT_ALLOWED', profile?.supportedModelIds)
  if (profile.quotaCredential?.optional && apiKey === undefined)
    return fail('unmetered', 'UNSUPPORTED_QUOTA_KIND', 'QUOTA_KEY_NOT_CONFIGURED')
  if (profile.quotaCredential ? !validateQuotaCredential(profile.quotaCredential.kind, apiKey) : !validateCredentialPrefix(profile.credentialKind, apiKey))
    return fail('auth', 'AUTH_INVALID', 'INVALID_CREDENTIAL')
  const limitMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs))) : DEFAULT_PROBE_TIMEOUT_MS
  const tc = new AbortController(), timer = setTimeout(() => tc.abort(), limitMs)
  const signal = extSignal ? AbortSignal.any([extSignal, tc.signal]) : tc.signal
  const { diff, snapshot } = createDiffCollector()
  let httpStatus, error
  const binding = { adapterId: kind, variant, baseURL, token: apiKey, signal, diff,
    onStatus(op, status) {
      if (op === primaryOp && Number.isInteger(status) && status >= 100 && status <= 599) httpStatus = status
    },
  }
  const get = !fetchImpl ? createQuotaGet(binding) : async (op, opSignal) => {
    const active = opSignal ? AbortSignal.any([signal, opSignal]) : signal
    active.throwIfAborted()
    try { return await fetchQuota(fetchImpl, binding, op, active, observedAt) }
    catch (err) {
      if (err instanceof MeterFailure) throw err
      if (err instanceof Error && /^ECONNRESET\b/.test(err.message)) error = 'ECONNRESET'
      throw new MeterFailure('transient', 'QUOTA_UNAVAILABLE')
    }
  }
  const cancelled = Promise.withResolvers()
  const stop = () => cancelled.resolve({ state: 'transient', reason: tc.signal.aborted || signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'CANCELLED' })
  signal.addEventListener('abort', stop, { once: true })
  try {
    const r = await Promise.race([cancelled.promise, adapter.read({ model, variant, signal, now: observedAt, get, diff })])
    const prepaid = profile.requirePrepaid && r.state === 'unmetered' && r.prepaid === true
    return buildResult({
      ...identity, model, ok: profile.requirePrepaid ? prepaid : r.state === 'measured', state: r.state,
      reasonCode: prepaid ? undefined : profile.requirePrepaid && r.reason === 'BILLING_DENIED' ? 'METER_UNAVAILABLE' : mapReasonCode(r, httpStatus),
      detailReason: r.reason,
      httpStatus, latencyMs: elapsed(), windows: r.windows, billingGuard: resolveBillingGuard(r, profile),
      includedUsd: r.includedUsd, allowanceUsd: r.allowanceUsd, balanceCny: r.balanceCny,
      balanceUsd: r.balanceUsd, resetsAt: r.resetsAt, retryAfterMs: r.retryAfterMs,
      timedOut: r.reason === 'TIMEOUT', error, diffs: snapshot(),
    })
  } catch {
    return fail('transient', 'METER_UNAVAILABLE', 'QUOTA_UNAVAILABLE')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
  }
}
