/** Bounded in-memory short-term avoidance tracker for transient 5xx/401/403 upstream failures (N5). */

export const DEFAULT_AVOIDANCE_TTL_MS = 30_000
export const DEFAULT_AVOIDANCE_MAX_ENTRIES = 256

/** Transient auth/upstream faults that should briefly steer multi-account traffic to healthy siblings. */
export function isAvoidableStatus(status) {
  return status === 401 || status === 403 || (Number.isInteger(status) && status >= 500 && status <= 599)
}

function checkedNow(now) {
  if (typeof now !== 'number' || !Number.isFinite(now)) throw new RangeError('INVALID_NOW')
  return now
}

export function createAccountAvoidance({
  ttlMs = DEFAULT_AVOIDANCE_TTL_MS,
  maxEntries = DEFAULT_AVOIDANCE_MAX_ENTRIES,
} = {}) {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError('INVALID_TTL_MS')
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new RangeError('INVALID_MAX_ENTRIES')

  /** @type {Map<string, number>} endpointId -> expiresAt */
  const entries = new Map()

  function prune(now = Date.now()) {
    const t = checkedNow(now)
    let removed = 0
    for (const [id, expiresAt] of entries) {
      if (expiresAt <= t) { entries.delete(id); removed++ }
    }
    return removed
  }

  function isAvoided(endpointId, now = Date.now()) {
    const t = checkedNow(now)
    if (typeof endpointId !== 'string' || !endpointId) return false
    const expiresAt = entries.get(endpointId)
    if (expiresAt === undefined) return false
    if (expiresAt <= t) { entries.delete(endpointId); return false }
    return true
  }

  function markFailure(endpointId, now = Date.now(), status) {
    const t = checkedNow(now)
    if (typeof endpointId !== 'string' || !endpointId) return false
    if (status !== undefined && !isAvoidableStatus(status)) return false
    entries.delete(endpointId)
    entries.set(endpointId, t + ttlMs)
    if (entries.size > maxEntries) prune(t)
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value)
    return true
  }

  function clear(endpointId) {
    return typeof endpointId === 'string' && endpointId.length > 0 ? entries.delete(endpointId) : false
  }

  function preferHealthy(candidateIds, now = Date.now()) {
    const t = checkedNow(now)
    const all = new Set(), healthy = new Set()
    if (candidateIds != null) {
      for (const id of candidateIds) {
        if (typeof id !== 'string' || !id) continue
        all.add(id)
        if (!isAvoided(id, t)) healthy.add(id)
      }
    }
    return healthy.size > 0 ? healthy : all
  }

  return Object.freeze({
    ttlMs,
    maxEntries,
    markFailure,
    clear,
    isAvoided,
    preferHealthy,
    prune,
    reset() { entries.clear() },
    get size() { return entries.size },
  })
}
