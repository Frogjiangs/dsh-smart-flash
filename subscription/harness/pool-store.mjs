import { randomUUID } from 'node:crypto'
import { PoolDatabase } from './pool-db.mjs'
import { applyLimits, blocked, capacity, getAccount, occupied, upsertQuota } from './pool-quota.mjs'
import { getPaidStep, markPaid, reconcileLegacy, revokePaid, settle, usageTotals } from './pool-ledger.mjs'

/** The occupied and pending indexes leave finished rows out. SQLite uses them only when a statement says so in these words. */
const open = "state!='finished' AND"
/** A finished request answers no question any more. A week of them is kept for a look at what happened. */
const KEEP_FINISHED_MS = 7 * 86_400_000

export function openPoolStore(path, options) {
  return new PoolStore(path, options)
}

export class PoolStore {
  #db
  #initialLimits

  constructor(path, options = {}) {
    this.#db = new PoolDatabase(path, options)
    this.#initialLimits = { globalCap: options.globalCap, endpointCaps: options.endpointCaps }
  }

  get busyTimeoutMs() { return this.#db.busyTimeoutMs }
  get isClosed() { return this.#db.isClosed }
  beginShutdown() { this.#db.beginShutdown() }
  close() { this.#db.close() }
  retryOnBusy(action, options) { return this.#db.retryOnBusy(action, options) }

  bootOwner(now, outstandingSteps = [], options = {}) {
    const db = this.#db
    const marks = Array.from(outstandingSteps)
    return db.boot(now, epoch => {
      applyLimits(db, this.#initialLimits, now)
      db.run(`UPDATE leases SET state='uncertain' WHERE ${open} state IN ('armed','active') AND epoch<=?`, epoch)
      db.run(`UPDATE leases SET state='finished' WHERE ${open} state='held' AND epoch<=?`, epoch)
      for (const { ownerScope, sessionId, stepKey, markId } of marks) {
        markPaid(db, ownerScope, sessionId, stepKey, markId, now, true)
      }
    }, options)
  }

  /** An older version had the gateway last. It never reads or writes the saved switch, so that says nothing about now. */
  get startedByOlder() {
    const { epoch, switch_epoch: known } = this.#db.get('SELECT epoch, switch_epoch FROM pool_meta')
    return known !== null && known !== epoch
  }

  setPoolLimits(limits, now) {
    return this.#db.write(now, () => {
      applyLimits(this.#db, limits, now)
      return true
    })
  }

  upsertAccountQuota(accountId, account, now) {
    return this.#db.write(now, () => upsertQuota(this.#db, accountId, account, now))
  }

  upsertAccount(accountId, account, now) { return this.upsertAccountQuota(accountId, account, now) }
  getAccount(accountId) { return getAccount(this.#db, accountId) }
  accountIds() { return this.#db.read(() => this.#db.all('SELECT account_id FROM accounts').map(row => row.account_id)) }
  getUsageTotals(accountId) { return usageTotals(this.#db, accountId) }

  #expireHeld(now) {
    this.#db.run(`UPDATE leases SET state='finished' WHERE ${open} state='held' AND deadline<=?`, now)
  }

  acquireLease({ attemptId, scope, requestId, attemptNo, accountId, host, deadline }, now) {
    const db = this.#db
    return db.write(now, ({ epoch }) => {
      this.#expireHeld(now)
      const existing = db.get(`
        SELECT lease_id AS leaseId, attempt_id AS attemptId, scope, request_id AS requestId,
          attempt_no AS attemptNo, account_id AS accountId, host, epoch, state, deadline,
          heartbeat_at AS heartbeatAt, created_at AS createdAt
        FROM leases WHERE scope=? AND request_id=? AND attempt_no=?`, scope, requestId, attemptNo)
      if (existing?.state === 'finished') throw new RangeError('Finished attempt requires a new attemptNo')
      if (existing) return { ok: true, lease: { ...existing } }
      if (!Number.isSafeInteger(deadline) || deadline <= now) throw new RangeError('Invalid lease deadline')
      const { accounts, global } = capacity(db, now)
      const account = accounts.get(accountId)
      const denial = blocked(account, global, 1)
      if (denial) return denial
      const leaseId = randomUUID()
      db.run(`INSERT INTO leases(lease_id, attempt_id, scope, request_id, attempt_no, account_id, host,
        epoch, state, deadline, heartbeat_at, created_at, quota_rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, ?, ?)`,
      leaseId, attemptId, scope, requestId, attemptNo, accountId, host, epoch, deadline, now, now, account.quotaRev)
      return { ok: true, lease: { leaseId, attemptId, scope, requestId, attemptNo, accountId,
        host, epoch, state: 'held', deadline, heartbeatAt: now, createdAt: now } }
    })
  }

  #withLease(leaseId, epoch, now, states, action, reconcile = false) {
    const db = this.#db
    return db.write(now, meta => {
      const lease = db.get(`SELECT account_id, state, deadline, quota_rev FROM leases
        WHERE lease_id=? AND epoch=?`, leaseId, epoch)
      if (epoch !== meta.epoch || !lease || (lease.state === 'uncertain' && !reconcile)) {
        return { ok: false, reason: 'STALE_EPOCH' }
      }
      if (lease.state === 'finished') return { ok: false, reason: 'ALREADY_FINISHED' }
      if (states) {
        if (!states.includes(lease.state)) return { ok: false, reason: 'INVALID_STATE' }
        if (lease.deadline <= now) {
          const next = lease.state === 'held' ? 'finished' : 'uncertain'
          db.run('UPDATE leases SET state=? WHERE lease_id=?', next, leaseId)
          return { ok: false, reason: 'EXPIRED' }
        }
      }
      return action(lease)
    }, 'lease')
  }

  armLease(leaseId, epoch, now, paidStep, options) {
    const db = this.#db
    return this.#withLease(leaseId, epoch, now, ['held'], lease => {
      this.#expireHeld(now)
      const { accounts, global } = capacity(db, now)
      const account = accounts.get(lease.account_id)
      if (blocked(account, global, 0) || account.quotaRev !== lease.quota_rev
        || (options?.expectedQuotaRev !== undefined && account.quotaRev !== options.expectedQuotaRev)) {
        db.run("UPDATE leases SET state='finished' WHERE lease_id=?", leaseId)
        return { ok: false, code: 'QUOTA_DEGRADED' }
      }
      if (paidStep) {
        const { ownerScope, sessionId, stepKey, markId = leaseId } = paidStep
        if (markId !== leaseId) throw new RangeError('Paid markId must match leaseId')
        if (!markPaid(db, ownerScope, sessionId, stepKey, leaseId, now)) {
          return { ok: false, reason: 'ALREADY_PAID' }
        }
      }
      db.run("UPDATE leases SET state='armed', heartbeat_at=max(heartbeat_at, ?) WHERE lease_id=?", now, leaseId)
      return { ok: true }
    })
  }

  activateLease(leaseId, epoch, now) {
    return this.#withLease(leaseId, epoch, now, ['armed'], () => {
      this.#db.run("UPDATE leases SET state='active', heartbeat_at=max(heartbeat_at, ?) WHERE lease_id=?", now, leaseId)
      return { ok: true }
    })
  }

  heartbeatLease(leaseId, epoch, now, deadline) {
    return this.#withLease(leaseId, epoch, now, ['armed', 'active'], lease => {
      const until = deadline ?? lease.deadline
      if (!Number.isSafeInteger(until)) throw new RangeError('Invalid lease deadline')
      this.#db.run('UPDATE leases SET heartbeat_at=?, deadline=max(deadline, ?) WHERE lease_id=? AND heartbeat_at<?',
        now, until, leaseId, now)
      return { ok: true }
    })
  }

  finishLease(leaseId, epoch, now, receipt = {}, { reconcile = false } = {}) {
    if (typeof leaseId === 'object' && leaseId !== null) {
      receipt = leaseId
      leaseId = receipt.leaseId
      epoch = receipt.epoch
      now = receipt.now ?? receipt.sampledAt ?? Date.now()
    }
    return this.#withLease(leaseId, epoch, now, null, lease => {
      this.#db.run("UPDATE leases SET state='finished', heartbeat_at=max(heartbeat_at, ?) WHERE lease_id=?", now, leaseId)
      settle(this.#db, leaseId, lease.account_id, receipt, now)
      return { ok: true }
    }, reconcile)
  }

  sweepHeartbeats(now, staleMs) {
    if (!Number.isSafeInteger(staleMs) || staleMs < 0) throw new RangeError('Invalid heartbeat timeout')
    return this.#db.write(now, () => {
      this.#expireHeld(now)
      return this.#db.run(`UPDATE leases SET state='uncertain'
        WHERE ${open} state IN ('armed','active') AND (heartbeat_at<=? OR deadline<=?)`, now - staleMs, now)
    })
  }

  reconcileUncertain(leaseId, now) {
    return this.#db.write(now, () => this.#db.run(
      "UPDATE leases SET state='finished', heartbeat_at=max(heartbeat_at, ?) WHERE lease_id=? AND state='uncertain'",
      now, leaseId) === 1)
  }

  expireUncertain(host, now) {
    const db = this.#db
    return db.write(now, ({ epoch }) => {
      const prior = `${open} state='uncertain' AND host=? AND epoch<?`
      db.run(`UPDATE leases SET state='finished', heartbeat_at=max(heartbeat_at, ?)
        WHERE ${prior} AND deadline<=?`, now, host, epoch, now)
      return db.get(`SELECT min(deadline) AS next FROM leases WHERE ${prior}`, host, epoch).next ?? Infinity
    })
  }

  /** Removes a few of the oldest finished requests and says how many. Unsettled ones keep their seats, however old. */
  pruneFinished(now, limit = 10) {
    const db = this.#db
    // Recovered requests can finish much later than their neighbours. Take the oldest completions first.
    const old = db.all(`SELECT lease_id AS id FROM leases WHERE state='finished' AND heartbeat_at<?
      ORDER BY heartbeat_at LIMIT ?`, now - KEEP_FINISHED_MS, limit)
    if (!old.length) return 0
    return db.write(now, () => {
      for (const { id } of old) {
        db.run('DELETE FROM lease_settlements WHERE lease_id=?', id)
        db.run("DELETE FROM leases WHERE lease_id=? AND state='finished'", id)
      }
      return old.length
    })
  }

  snapshotSlots(now) {
    const db = this.#db
    return db.read(() => {
      const { revision, epoch, limit, available } = capacity(db, now)
      const rows = db.all(`
        SELECT host, sum(state IN ('held','armed')) AS held, sum(state='active') AS active,
          sum(state='uncertain') AS uncertain FROM leases WHERE ${occupied}
        GROUP BY host ORDER BY host`, now)
      let held = 0, active = 0, uncertain = 0
      for (const row of rows) { held += row.held; active += row.active; uncertain += row.uncertain }
      return { revision, epoch, sampledAt: now, stale: false, limit, held, active, uncertain,
        available, byHost: rows.map(row => ({ ...row })) }
    })
  }

  getSnapshot(now = Date.now()) { return this.snapshotSlots(now) }

  markStepPaid(owner, session, key, now, markId = randomUUID()) {
    return this.#db.write(now, () => markPaid(this.#db, owner, session, key, markId, now))
  }

  hasPaidStep(owner, session, key) { return this.getPaidStep(owner, session, key)?.state === 'paid' }
  getPaidStep(owner, session, key) { return getPaidStep(this.#db, owner, session, key) }

  unmarkPaidStep(owner, session, key, markId, now = Date.now()) {
    return this.#db.write(now, () => revokePaid(this.#db, owner, session, key, markId, now))
  }

  revokePaidStepNotTaken(owner, session, key, markId, now = Date.now()) {
    return this.unmarkPaidStep(owner, session, key, markId, now)
  }

  reconcilePaidStep(owner, session, key, now) {
    return this.#db.write(now, () => reconcileLegacy(this.#db, owner, session, key, now))
  }
}

export { openPoolStore as createPoolStore }
