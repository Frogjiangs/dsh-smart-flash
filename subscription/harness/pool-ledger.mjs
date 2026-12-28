import { nonNegInt, settleQuota } from './pool-quota.mjs'

const stepMatch = 'owner_scope=? AND session_id=? AND step_key=?'

export function getPaidStep(db, owner, session, key) {
  const row = db.get(`SELECT mark_id AS markId, status AS state, updated_at AS updatedAt
    FROM paid_steps WHERE ${stepMatch}`, owner, session, key)
  return row && { ...row }
}

export function markPaid(db, owner, session, key, markId, now, replay = false) {
  const current = getPaidStep(db, owner, session, key)
  if (!replay && current?.state === 'paid') return false
  if (!replay || markId != null) {
    if (typeof markId !== 'string' || !markId) throw new RangeError('Invalid markId')
    const inserted = db.run(`INSERT INTO step_mark_history(mark_id, owner_scope, session_id, step_key, created_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(mark_id) DO NOTHING`, markId, owner, session, key, now)
    // A replay must never resurrect a retired mark, even after a later attempt was revoked.
    if (!inserted) return false
  }
  // Two unmatched live add records or a legacy record require explicit reconciliation.
  if (current?.state === 'paid') markId = null
  db.run(`INSERT INTO paid_steps(owner_scope, session_id, step_key, mark_id, status, updated_at)
    VALUES (?, ?, ?, ?, 'paid', ?) ON CONFLICT(owner_scope, session_id, step_key)
    DO UPDATE SET mark_id=excluded.mark_id, status='paid', updated_at=excluded.updated_at`,
  owner, session, key, markId ?? null, now)
  return true
}

export function revokePaid(db, owner, session, key, markId, now) {
  if (typeof markId !== 'string' || !markId) return false
  return db.run(`UPDATE paid_steps SET status='notTaken', updated_at=?
    WHERE ${stepMatch} AND mark_id=? AND status='paid'`, now, owner, session, key, markId) === 1
}

export function reconcileLegacy(db, owner, session, key, now) {
  return db.run(`UPDATE paid_steps SET status='notTaken', updated_at=?
    WHERE ${stepMatch} AND mark_id IS NULL AND status='paid'`, now, owner, session, key) === 1
}

export function settle(db, leaseId, accountId, receipt, now) {
  const { outcome, usage } = receipt
  if (outcome !== undefined || usage !== undefined) {
    const tokens = name => nonNegInt(usage?.[name] ?? usage?.[name + 'Tokens'] ?? 0, name)
    db.run(`INSERT INTO lease_settlements(lease_id, account_id, outcome, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, cost_units, usage_json, settled_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, leaseId, accountId, outcome ?? 'ok',
    tokens('input'), tokens('output'), tokens('cacheRead'), tokens('cacheWrite'),
    nonNegInt(usage?.costUnits ?? 0, 'costUnits'), usage ? JSON.stringify(usage) : null, now)
  }
  settleQuota(db, accountId, receipt, now)
}

export function usageTotals(db, accountId) {
  const filter = accountId === undefined ? '' : ' WHERE account_id=?'
  const sql = `SELECT count(*) AS count, coalesce(sum(input_tokens),0) AS input,
    coalesce(sum(output_tokens),0) AS output, coalesce(sum(cache_read_tokens),0) AS cacheRead,
    coalesce(sum(cache_write_tokens),0) AS cacheWrite, coalesce(sum(cost_units),0) AS costUnits
    FROM lease_settlements${filter}`
  return { ...(filter ? db.get(sql, accountId) : db.get(sql)) }
}
