import { closeSync, constants, existsSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname, uptime } from 'node:os'
import { ensurePrivateFile, POSIX_FILE_MODE } from '../posix-perms.mjs'

const EXCLUSIVE_FLAGS = constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY

export function isMemoryPath(dbPath) {
  return !dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')
}

export function lockPathFor(dbPath) {
  return isMemoryPath(dbPath) ? null : `${dbPath}.lock`
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

export function readLockHolder(lockPath) {
  try {
    if (process.platform !== 'win32' && !lstatSync(lockPath).isFile()) return null
    const raw = readFileSync(lockPath, 'utf8').trim()
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    if (!Number.isSafeInteger(parsed.pid) || parsed.pid <= 0 || typeof parsed.ownerId !== 'string' || !parsed.ownerId) return null
    if (parsed.host !== undefined && typeof parsed.host !== 'string') return null
    return {
      pid: parsed.pid,
      ownerId: parsed.ownerId,
      acquiredAt: typeof parsed.acquiredAt === 'number' ? parsed.acquiredAt : 0,
      host: typeof parsed.host === 'string' ? parsed.host : '',
      ...(Number.isFinite(parsed.uptime) && { uptime: parsed.uptime }),
    }
  } catch {
    return null
  }
}

/** After a power cut another program may have the dead owner's PID. Uptime only grows until the computer starts again,
 * so a lock taken at a later uptime than now is from an earlier start. The wall clock can be set and proves nothing. */
function isStale(holder, isAlive = isPidAlive, now = uptime()) {
  if (holder === null || (holder.host && holder.host !== hostname())) return false
  return !isAlive(holder.pid) || (holder.uptime !== undefined && holder.uptime > now + 1)
}

/** Look without touching the lock or the database of whoever holds it. */
export function isLockHeld(lockPath) {
  return existsSync(lockPath) && !isStale(readLockHolder(lockPath))
}

function makeLockHandle(lockPath, ownerId) {
  let released = false
  return {
    lockPath,
    ownerId,
    release() {
      if (released) return false
      const current = readLockHolder(lockPath)
      if (!current || current.ownerId !== ownerId) return false
      try {
        unlinkSync(lockPath)
        released = true
        return true
      } catch (error) {
        if (error?.code === 'ENOENT') return false
        throw error
      }
    },
  }
}

export function acquirePoolLock(lockPath, options = {}) {
  if (!lockPath) return { ok: true, lock: null }
  const { ownerId, force = false, now = Date.now(), isAlive = isPidAlive, uptime: up = uptime() } = options
  if (typeof ownerId !== 'string' || !ownerId) throw new RangeError('Invalid ownerId')
  const payload = JSON.stringify({ pid: process.pid, ownerId, acquiredAt: now, host: hostname(), uptime: up }) + '\n'
  // The caller holds BEGIN IMMEDIATE, serializing stale-PID checks and replacement.
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd
    try {
      fd = openSync(lockPath, EXCLUSIVE_FLAGS, POSIX_FILE_MODE)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      // Only a writer may tighten a legacy lock. An unreadable holder cannot prove a stale PID.
      let holder = null
      try {
        ensurePrivateFile(lockPath)
        holder = readLockHolder(lockPath)
      } catch { /* occupied unless the owner explicitly forces takeover */ }
      const stale = isStale(holder, isAlive, up)
      if (!stale && !force) {
        return { ok: false, code: 'OWNER_LOCKED', reason: 'OWNER_LOCKED', holder, lockPath }
      }
      try {
        unlinkSync(lockPath)
      } catch (unlinkError) {
        if (unlinkError.code !== 'ENOENT') throw unlinkError
      }
      continue
    }
    try {
      writeFileSync(fd, payload)
    } catch (error) {
      try { closeSync(fd) } catch {}
      try { unlinkSync(lockPath) } catch {}
      throw error
    }
    try {
      closeSync(fd)
    } catch (error) {
      try { unlinkSync(lockPath) } catch {}
      throw error
    }
    return { ok: true, lock: makeLockHandle(lockPath, ownerId) }
  }
  return { ok: false, code: 'OWNER_LOCKED', reason: 'OWNER_LOCKED', holder: readLockHolder(lockPath), lockPath }
}
