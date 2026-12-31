export function nonNegInt(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`Invalid ${label}`)
  return value
}

export function applyLimits(db, { globalCap, endpointCaps }, now) {
  if (globalCap !== undefined) {
    const cap = globalCap === null ? null : nonNegInt(globalCap, 'globalCap')
    db.run('UPDATE pool_meta SET global_cap=? WHERE global_cap IS NOT ?', cap, cap)
  }
  for (const [endpointId, cap] of Object.entries(endpointCaps ?? {})) {
    if (cap === null) db.run('DELETE FROM endpoint_caps WHERE endpoint_id=?', endpointId)
    else db.run(`INSERT INTO endpoint_caps(endpoint_id, cap, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(endpoint_id) DO UPDATE SET cap=excluded.cap, updated_at=excluded.updated_at
      WHERE cap!=excluded.cap`, endpointId, nonNegInt(cap, 'endpointCap'), now)
  }
}

export function getAccount(db, accountId) {
  const row = db.get(`SELECT account_id AS accountId, cap, cooldown_until AS cooldownUntil,
    quota_rev AS quotaRev, sampled_at AS sampledAt, endpoint_id AS endpointId,
    windows_json AS windowsJson, updated_at AS updatedAt FROM accounts WHERE account_id=?`, accountId)
  return row && { ...row }
}

export function upsertQuota(db, accountId, reading, now) {
  const current = getAccount(db, accountId)
  const cap = nonNegInt(reading.cap, 'cap')
  const cooldownUntil = nonNegInt(reading.cooldownUntil ?? 0, 'cooldownUntil')
  const revision = nonNegInt(reading.quotaRevision ?? reading.quotaRev, 'quotaRevision')
  const sampledAt = nonNegInt(reading.sampledAt ?? now, 'sampledAt')
  const { endpointId = current?.endpointId ?? null, windowsJson = current?.windowsJson ?? null } = reading
  if (current) {
    if (revision < current.quotaRev) return false
    if (revision === current.quotaRev) {
      if (sampledAt < current.sampledAt) return false
      if (sampledAt === current.sampledAt) {
        return current.cap === cap && current.cooldownUntil === cooldownUntil
          && current.endpointId === endpointId && current.windowsJson === windowsJson
      }
    }
  }
  db.run(`INSERT INTO accounts(account_id, cap, cooldown_until, quota_rev, sampled_at, endpoint_id,
      windows_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET cap=excluded.cap, cooldown_until=excluded.cooldown_until,
      quota_rev=excluded.quota_rev, sampled_at=excluded.sampled_at, endpoint_id=excluded.endpoint_id,
      windows_json=excluded.windows_json, updated_at=excluded.updated_at`,
  accountId, cap, cooldownUntil, revision, sampledAt, endpointId, windowsJson, now)
  return true
}

function parseGatewayMeta(raw) {
  if (typeof raw !== 'string' || !raw) return
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    return parsed
  } catch { return }
}

function mergeModelCooldown(currentWindows, cooldown, now) {
  const { stamp, model, until, at, guess } = cooldown
  if (typeof stamp !== 'string' || !stamp || typeof model !== 'string' || !model) return currentWindows
  const end = nonNegInt(until, 'modelCooldown.until')
  const resetAt = nonNegInt(at ?? end, 'modelCooldown.at')
  if (end <= now) return currentWindows
  const meta = parseGatewayMeta(currentWindows)
  if (!meta || meta.gateway !== stamp) return currentWindows
  const models = {}
  const existing = meta.models && typeof meta.models === 'object' && !Array.isArray(meta.models) ? meta.models : {}
  for (const [k, v] of Object.entries(existing)) {
    if (v && typeof v === 'object' && Number.isSafeInteger(v.until) && v.until > now) {
      models[k] = { until: v.until, at: Number.isSafeInteger(v.at) ? v.at : v.until, guess: Boolean(v.guess) }
    }
  }
  const prior = models[model]
  if (prior && prior.until > now && prior.at > resetAt) {
    models[model] = { ...prior, until: Math.max(prior.until, end) }
  } else {
    models[model] = { until: end, at: resetAt, guess: Boolean(guess) }
  }
  return JSON.stringify({ gateway: stamp, models, ...Number.isSafeInteger(meta.limit) && meta.limit > now && { limit: meta.limit } })
}

export function settleQuota(db, accountId, receipt, now) {
  const revision = receipt.quotaRevision ?? receipt.quotaRev
  const { cap, cooldownUntil, windowsJson, modelCooldown } = receipt
  if (revision === undefined && cap === undefined && cooldownUntil === undefined
    && windowsJson === undefined && modelCooldown === undefined) return
  const current = getAccount(db, accountId)
  if (!current) return
  const sampledAt = nonNegInt(receipt.sampledAt ?? now, 'sampledAt')
  if (revision !== undefined) {
    const nextWindows = modelCooldown ? mergeModelCooldown(windowsJson ?? current.windowsJson, modelCooldown, now) : windowsJson
    return upsertQuota(db, accountId, {
      cap: cap ?? current.cap, cooldownUntil: cooldownUntil ?? current.cooldownUntil,
      quotaRev: revision, sampledAt, windowsJson: nextWindows,
    }, now)
  }
  // Unversioned receipts can impose a restriction, never lift an existing one.
  let nextWindows = (sampledAt > current.sampledAt || (sampledAt === current.sampledAt && !current.windowsJson))
    && windowsJson !== undefined ? windowsJson : current.windowsJson
  if (modelCooldown) nextWindows = mergeModelCooldown(nextWindows, modelCooldown, now)
  db.run(`UPDATE accounts SET cap=min(cap, ?), cooldown_until=max(cooldown_until, ?),
    sampled_at=max(sampled_at, ?), windows_json=?, updated_at=? WHERE account_id=?`,
  nonNegInt(cap ?? current.cap, 'cap'), nonNegInt(cooldownUntil ?? 0, 'cooldownUntil'), sampledAt,
  nextWindows, now, accountId)
}

// Read-only snapshots must discount the same expired, unsent holds that acquire retires.
export const occupied = "state!='finished' AND (state!='held' OR deadline>?)"

export function capacity(db, now) {
  const meta = db.get('SELECT revision, epoch, global_cap FROM pool_meta')
  const global = { cap: meta.global_cap ?? Infinity, used: 0 }
  const endpoints = new Map()
  for (const row of db.all('SELECT endpoint_id, cap FROM endpoint_caps')) {
    endpoints.set(row.endpoint_id, { cap: row.cap, used: 0, limit: 0, available: 0 })
  }
  const accounts = new Map()
  let limit = 0, available = 0
  const rows = db.all(`SELECT a.account_id, a.cap, a.cooldown_until, a.quota_rev, a.endpoint_id,
    (SELECT count(*) FROM leases WHERE account_id=a.account_id AND ${occupied}) AS used
    FROM accounts a`, now)
  for (const row of rows) {
    const { cap, used } = row
    const eligible = row.cooldown_until <= now
    const headroom = eligible ? Math.max(0, cap - used) : 0
    const endpoint = endpoints.get(row.endpoint_id)
    accounts.set(row.account_id, { cap, used, eligible, endpoint, quotaRev: row.quota_rev })
    global.used += used
    if (endpoint) {
      endpoint.used += used
      endpoint.limit += cap
      endpoint.available += headroom
    } else {
      limit += cap
      available += headroom
    }
  }
  for (const endpoint of endpoints.values()) {
    limit += Math.min(endpoint.limit, endpoint.cap)
    available += Math.min(endpoint.available, Math.max(0, endpoint.cap - endpoint.used))
  }
  return {
    epoch: meta.epoch, revision: meta.revision,
    limit: Math.min(limit, global.cap),
    available: Math.min(available, Math.max(0, global.cap - global.used)),
    accounts, global,
  }
}

// A held lease is already counted at every level, so arming needs zero additional slots.
export function blocked(account, global, additional) {
  if (!account) return { ok: false, reason: 'UNKNOWN_ACCOUNT', used: 0, cap: 0 }
  if (!account.eligible) return { ok: false, reason: 'COOLDOWN', used: account.used, cap: account.cap }
  for (const bucket of [account, account.endpoint, global]) {
    if (bucket && bucket.used + additional > bucket.cap) {
      return { ok: false, reason: 'FULL', used: bucket.used, cap: bucket.cap }
    }
  }
}
