import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { prepareWritableSqlite, verifyPrivateSqliteFiles } from '../posix-perms.mjs'
import { acquirePoolLock, isMemoryPath, lockPathFor } from './pool-lock.mjs'
import {
  busyError, clampBusyTimeout, DEFAULT_SHUTDOWN_BUDGET_MS, ensureSchema, isBusyError,
} from './pool-schema.mjs'

function closedError() {
  return Object.assign(new Error('POOL_CLOSED'), { code: 'POOL_CLOSED' })
}

export class PoolDatabase {
  #db
  #epoch
  #lockPath
  #lock
  #stop = new AbortController()
  #budget
  #busyDeadline = Infinity
  #timeout
  #closed = false

  constructor(path, { busyTimeoutMs, shutdownBudgetMs = DEFAULT_SHUTDOWN_BUDGET_MS }) {
    if (!Number.isFinite(shutdownBudgetMs) || shutdownBudgetMs < 1) throw new RangeError('Invalid shutdownBudgetMs')
    this.#budget = Math.min(DEFAULT_SHUTDOWN_BUDGET_MS, Math.trunc(shutdownBudgetMs))
    this.busyTimeoutMs = clampBusyTimeout(busyTimeoutMs, this.#budget)
    const file = prepareWritableSqlite(path)
    this.#db = new DatabaseSync(path)
    try {
      this.#lockPath = isMemoryPath(file) ? null : lockPathFor(realpathSync.native(file))
      this.#setTimeout(this.busyTimeoutMs)
      ensureSchema(this.#db, !this.#lockPath)
      verifyPrivateSqliteFiles(file)
    } catch (error) {
      try { this.#db.close() } catch { /* preserve the setup error */ }
      throw isBusyError(error) ? busyError(error) : error
    }
  }

  get isClosed() { return this.#closed }

  beginShutdown() {
    this.#stop.abort(closedError())
    if (!this.#closed) this.#setTimeout(0)
  }

  close() {
    if (this.#closed) return
    this.beginShutdown()
    try {
      this.#db.close()
    } finally {
      this.#closed = true
      const lock = this.#lock
      this.#lock = null
      lock?.release()
    }
  }

  #setTimeout(ms) {
    if (this.#timeout === ms) return
    this.#db.exec(`PRAGMA busy_timeout=${ms}`)
    this.#timeout = ms
  }

  // Retry a single synchronous operation only after its transaction failed to commit.
  async retryOnBusy(action, { deadlineMs = Infinity, delayMs = 15 } = {}) {
    const { signal } = this.#stop
    const deadline = Math.min(deadlineMs, Date.now() + this.#budget)
    if (!Number.isFinite(deadline)) throw new RangeError('Invalid deadlineMs')
    for (;;) {
      signal.throwIfAborted()
      // Time may have run out while the machine slept or was too busy to run this. The ledger is probably free by now, so ask once more.
      const previous = this.#busyDeadline
      try {
        this.#busyDeadline = deadline
        return action()
      } catch (error) {
        if (error.code !== 'SQLITE_BUSY' || Date.now() >= deadline) throw error
      } finally {
        this.#busyDeadline = previous
      }
      try {
        await delay(Math.min(Math.max(1, delayMs), Math.max(1, deadline - Date.now())), undefined, { signal })
      } catch (error) {
        throw signal.reason ?? error
      }
    }
  }

  get(sql, ...args) {
    this.#stop.signal.throwIfAborted()
    return this.#db.prepare(sql).get(...args)
  }
  all(sql, ...args) { return this.#db.prepare(sql).all(...args) }
  run(sql, ...args) { return this.#db.prepare(sql).run(...args).changes }

  #transaction(begin, action) {
    this.#stop.signal.throwIfAborted()
    const remaining = Math.max(0, this.#busyDeadline - Date.now())
    this.#setTimeout(Math.min(this.busyTimeoutMs, Math.trunc(remaining)))
    let started = false
    try {
      this.#db.exec(begin)
      started = true
      const result = action()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      if (started && this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw isBusyError(error) ? busyError(error) : error
    }
  }

  read(action) { return this.#transaction('BEGIN', action) }

  write(now, action, mode = 'owner') {
    return this.#transaction('BEGIN IMMEDIATE', () => {
      const meta = this.get('SELECT epoch, revision, total_changes() AS n FROM pool_meta')
      if (mode !== 'boot' && meta.epoch !== this.#epoch) {
        if (mode === 'lease') return { ok: false, reason: 'STALE_EPOCH' }
        throw new Error('STALE_EPOCH')
      }
      const result = action(meta)
      this.run('UPDATE pool_meta SET revision=revision+1, updated_at=? WHERE total_changes()!=?', now, meta.n)
      return result
    })
  }

  boot(now, initialize, options = {}) {
    let freshLock
    try {
      const owner = this.write(now, meta => {
        // A forced takeover replaced the lock file. The old handle no longer proves ownership.
        if (this.#epoch !== meta.epoch) this.#lock = undefined
        if (this.#lockPath && !this.#lock) {
          const result = acquirePoolLock(this.#lockPath, {
            ownerId: randomUUID(), force: options?.force === true, now,
          })
          if (!result.ok) return result
          freshLock = result.lock
        }
        this.run('UPDATE pool_meta SET epoch=epoch+1, switch_epoch=epoch+1')
        initialize(meta.epoch)
        const { uncertainCount } = this.get("SELECT count(*) AS uncertainCount FROM leases WHERE state!='finished' AND state='uncertain'")
        return { epoch: meta.epoch + 1, revision: meta.revision + 1, uncertainCount }
      }, 'boot')
      if (owner.ok === false) return owner
      this.#epoch = owner.epoch
      this.#lock ??= freshLock
      return owner
    } catch (error) {
      try { freshLock?.release() } catch { /* preserve the transaction error */ }
      throw error
    }
  }
}
