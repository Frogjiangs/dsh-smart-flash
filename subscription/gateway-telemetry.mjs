/** Bounded, browser-safe telemetry. Store only sanitized IDs, known codes and counts. */
export const TELEMETRY_WIRES = Object.freeze(['openai-chat', 'openai-responses', 'anthropic-messages', 'gemini-generate'])
export const TELEMETRY_ERROR_CODES = Object.freeze(['INVALID_MAX_TOKENS', 'INVALID_THINKING_BUDGET', 'UNSUPPORTED_BETA', 'UNAUTHORIZED', 'INVALID_HOST',
  'MODEL_NOT_ALLOWED', 'NO_SUBSCRIPTION_ROUTE', 'UPSTREAM_UNAVAILABLE', 'OWNER_LOCKED', 'RATE_LIMITED', 'REQUEST_TOO_LARGE'])
const WIRE_ALIASES = Object.freeze({ chat: 'openai-chat', responses: 'openai-responses', messages: 'anthropic-messages', gemini: 'gemini-generate',
  'openai-chat': 'openai-chat', 'openai-responses': 'openai-responses', 'anthropic-messages': 'anthropic-messages', 'gemini-generate': 'gemini-generate' })
const WIRE_SET = new Set([...TELEMETRY_WIRES, 'unknown']), ERROR_SET = new Set(TELEMETRY_ERROR_CODES)
const ERROR_ALIASES = Object.freeze({ model_denied: 'MODEL_NOT_ALLOWED', model_unavailable: 'NO_SUBSCRIPTION_ROUTE', NO_ELIGIBLE_MODEL: 'NO_SUBSCRIPTION_ROUTE',
  upstream_error: 'UPSTREAM_UNAVAILABLE', request_too_large: 'REQUEST_TOO_LARGE', CONTEXT_TOO_LONG: 'REQUEST_TOO_LARGE', rate_limited: 'RATE_LIMITED' })
const STATUS_ERRORS = Object.freeze({ 401: 'UNAUTHORIZED', 413: 'REQUEST_TOO_LARGE', 429: 'RATE_LIMITED', 502: 'UPSTREAM_UNAVAILABLE', 503: 'UPSTREAM_UNAVAILABLE', 504: 'UPSTREAM_UNAVAILABLE' })
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const UNSAFE_ID = /[\s/\\@<>"'`|;$(){}[\]=?&]/
const SECRET_CI = /(?:^|[^a-z0-9])(?:sk|tp|pk|rk|ak|gh[pousr]|github_pat|glpat|xox[abprs]|gsk|hf|xai|whsec|npm)[-_]|bearer|authorization|cookie|eyj[\w-]{8}|akia[0-9a-z]{12}|aiza[\w-]{16}/i
const HEX_SECRET = /(?=[0-9a-fA-F]*[0-9])(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{32,}/
const TOKEN_SECRET = /(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{32,}|^[A-Z0-9_-]{43}$/
const MAX_REMOVED = 256, ignore = () => false
/** Why the gateway turned a request away: one of its own reasons and a time, never a text. */
const cleanRefusal = v => (isRec(v) && typeof v.reason === 'string' && /^[a-z]{2,16}$/.test(v.reason)
  ? Object.freeze({ reason: v.reason, ...(isNat(v.at) ? { at: v.at } : {}), ...(v.guess === true ? { guess: true } : {}) }) : null)
const isRec = v => v !== null && typeof v === 'object' && !Array.isArray(v), isNat = v => Number.isSafeInteger(v) && v >= 0
const isSecret = s => SECRET_CI.test(s) || HEX_SECRET.test(s) || TOKEN_SECRET.test(s)
const cleanWire = v => (typeof v === 'string' && Object.hasOwn(WIRE_ALIASES, v) ? WIRE_ALIASES[v] : 'unknown')
const cleanStatus = v => (Number.isSafeInteger(v) && v >= 100 && v <= 599 ? v : null)
const cleanCap = v => (Number.isSafeInteger(v) && v > 0 && v <= 10_000_000 ? v : null), isOptCode = v => v === null || v === 'UNKNOWN' || ERROR_SET.has(v)
export function sanitizeClientId(raw) {
  const s = typeof raw === 'string' ? raw.trim() : ''
  if (!s || UNSAFE_ID.test(s) || FORBIDDEN_KEYS.has(s) || isSecret(s)) return null
  const cleaned = s.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 64)
  return cleaned && !FORBIDDEN_KEYS.has(cleaned) && !isSecret(cleaned) ? cleaned : null
}
export function cleanErrorCode(raw, status = null) {
  let code = typeof raw === 'string' ? (Object.hasOwn(ERROR_ALIASES, raw) ? ERROR_ALIASES[raw] : ERROR_SET.has(raw) ? raw : 'UNKNOWN') : 'UNKNOWN'
  if ((code === 'UNKNOWN' || (code === 'UPSTREAM_UNAVAILABLE' && status === 429)) && status !== null && Object.hasOwn(STATUS_ERRORS, status)) code = STATUS_ERRORS[status]
  return code
}
export function isGatewayTelemetrySnapshot(v) {
  return isRec(v) && isNat(v.totalActive) && isNat(v.capturedAt) && Array.isArray(v.clients) && Array.isArray(v.recentErrors)
    && v.clients.every(c => isRec(c) && sanitizeClientId(c.clientId) === c.clientId && WIRE_SET.has(c.wire)
      && isNat(c.lastSeenAt) && isNat(c.okCount) && isNat(c.errCount) && isNat(c.activeCount) && (c.lastStatus === null || cleanStatus(c.lastStatus) === c.lastStatus)
      && (c.lastRefusal === undefined || c.lastRefusal === null || cleanRefusal(c.lastRefusal) !== null)
      && isOptCode(c.lastErrorCode) && (c.lastModelCap === null || cleanCap(c.lastModelCap) === c.lastModelCap))
    && v.recentErrors.every(e => isRec(e) && sanitizeClientId(e.clientId) === e.clientId && WIRE_SET.has(e.wire)
      && isNat(e.at) && (e.status === null || cleanStatus(e.status) === e.status) && (e.errorCode === 'UNKNOWN' || ERROR_SET.has(e.errorCode)) && (e.modelCap === null || cleanCap(e.modelCap) === e.modelCap))
}
export function createGatewayTelemetry(options) {
  const cfg = isRec(options) ? options : {}, maxClients = isNat(cfg.maxClients) && cfg.maxClients >= 1 ? cfg.maxClients : 64
  const maxRecentErrors = isNat(cfg.maxRecentErrors) ? cfg.maxRecentErrors : 16, clock = typeof cfg.now === 'function' ? cfg.now : Date.now
  const tick = () => { const t = Number(clock()); return Number.isFinite(t) && t >= 0 ? Math.trunc(t) : 0 }
  const clients = new Map(), recentErrors = [], removed = new Map() // Outstanding requests for removed clients are drained by late().
  function evict(keepId) {
    while (clients.size > maxClients) {
      let victim = null, victimTs = Infinity, victimActive = true
      for (const [key, item] of clients) {
        if (key === keepId) continue
        const active = item.activeCount > 0
        if (victim === null || (!active && victimActive) || (active === victimActive && item.lastSeenAt < victimTs)) {
          victim = key; victimTs = item.lastSeenAt; victimActive = active
        }
      }
      if (victim === null) break
      clients.delete(victim)
    }
  }
  function ensure(id, wire, ts) {
    let rec = clients.get(id)
    if (!rec) {
      rec = { clientId: id, wire, lastSeenAt: ts, okCount: 0, errCount: 0, activeCount: 0, lastStatus: null, lastErrorCode: null, lastModelCap: null, lastRefusal: null }
      clients.set(id, rec); evict(id)
    } else {
      if (wire !== 'unknown') rec.wire = wire
      rec.lastSeenAt = ts; clients.delete(id); clients.set(id, rec)
    }
    return rec
  }
  function forget(id) {
    const open = (removed.get(id) ?? 0) + (clients.get(id)?.activeCount ?? 0)
    removed.delete(id); removed.set(id, open)
    if (removed.size > MAX_REMOVED) removed.delete(removed.keys().next().value)
    return clients.delete(id)
  }
  function late(id) {
    const open = removed.get(id)
    if (open > 0) removed.set(id, open - 1)
    return open > 0 || (open === 0 && !clients.has(id))
  }
  function begin(rawClientId, rawWire) {
    const id = sanitizeClientId(rawClientId); if (!id) return false
    if (removed.get(id) === 0) removed.delete(id)
    ensure(id, cleanWire(rawWire), tick()).activeCount += 1; return true
  }
  function record(id, detail) {
    const input = isRec(detail) ? detail : {}, ts = tick(), rec = ensure(id, cleanWire(input.wire), ts)
    rec.activeCount = Math.max(0, rec.activeCount - 1)
    const status = cleanStatus(input.status), cap = cleanCap(input.modelCap)
    if (input.ok === true) {
      rec.okCount += 1; rec.lastStatus = status ?? 200; rec.lastErrorCode = null; rec.lastRefusal = null
      if (cap !== null) rec.lastModelCap = cap
    } else if (input.cancelled !== true) {
      const code = cleanErrorCode(input.errorCode, status)
      rec.errCount += 1; rec.lastStatus = status; rec.lastErrorCode = code; rec.lastModelCap = cap; rec.lastRefusal = null
      if (maxRecentErrors > 0) {
        recentErrors.unshift({ clientId: id, wire: rec.wire, at: ts, status, errorCode: code, modelCap: cap })
        if (recentErrors.length > maxRecentErrors) recentErrors.length = maxRecentErrors
      }
    }
    return true
  }
  return Object.freeze({ begin,
    end(rawClientId, detail) { const id = sanitizeClientId(rawClientId); return id !== null && !late(id) && record(id, detail) },
    track(rawClientId, rawWire) {
      if (!begin(rawClientId, rawWire)) return ignore
      const id = sanitizeClientId(rawClientId), rec = clients.get(id)
      let open = true
      return detail => {
        if (!open) return false
        open = false
        if (clients.get(id) !== rec) { late(id); return false } // Never count an old request against a new grant.
        return record(id, detail)
      }
    },
    /** The sentence is written after the request has ended, so this belongs to the error just recorded. */
    refuse(rawClientId, refusal) {
      const rec = clients.get(sanitizeClientId(rawClientId))
      if (!rec?.lastErrorCode) return false
      rec.lastRefusal = cleanRefusal(refusal)
      return rec.lastRefusal !== null
    },
    removeClient(rawClientId) {
      const id = sanitizeClientId(rawClientId); if (!id) return false
      let found = forget(id)
      for (let i = recentErrors.length - 1; i >= 0; i--) if (recentErrors[i].clientId === id) { recentErrors.splice(i, 1); found = true }
      return found
    },
    reset() { for (const id of [...clients.keys()]) forget(id); recentErrors.length = 0 },
    snapshot() {
      const ordered = [...clients.values()].sort((a, b) => ((b.activeCount > 0 ? 1 : 0) - (a.activeCount > 0 ? 1 : 0)) || (b.lastSeenAt - a.lastSeenAt)
        || (a.clientId < b.clientId ? -1 : a.clientId > b.clientId ? 1 : 0))
      return Object.freeze({ clients: Object.freeze(ordered.map(c => Object.freeze({ ...c }))),
        recentErrors: Object.freeze(recentErrors.map(e => Object.freeze({ ...e }))),
        totalActive: ordered.reduce((sum, c) => sum + c.activeCount, 0), capturedAt: tick() })
    },
  })
}
export function trackGatewayEngine(engine, telemetry) {
  return Object.freeze({ async *run(turn, signal, outbound) {
    const finish = signal.aborted ? ignore : telemetry.track(turn.session.scope, turn.wire)
    let ok = false, failure
    try {
      for await (const event of engine.run(turn, signal, outbound)) {
        if (event.kind === 'finish') ok = true
        if (event.kind === 'error') failure = event // The gateway throws this event itself.
        yield event
      }
    } catch (error) { failure = error; throw error } finally {
      const status = failure?.status
      finish(ok ? { ok } : { ok, cancelled: signal.aborted, errorCode: failure?.code,
        status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502 })
    }
  } })
}
