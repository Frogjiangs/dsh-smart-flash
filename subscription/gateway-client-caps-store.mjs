import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const maxClients = 64
const bounds = { maxConcurrent: 32, maxPerWindow: 600 }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) && !JSON.isRawJSON(value)
const dictionary = source => Object.assign(Object.create(null), source)
const sleepBuf = new Int32Array(new SharedArrayBuffer(4))
const sleepSync = ms => { if (ms > 0) Atomics.wait(sleepBuf, 0, 0, ms) }
const LOCK_WAIT_MS = 3000, LOCK_STALE_MS = 30_000, DEAD_GRACE_MS = 100, REAP_STALE_MS = 5000
const WIN_RETRY = new Set(['EPERM', 'EACCES', 'EBUSY'])

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  if (pid === process.pid) return true
  try { process.kill(pid, 0); return true }
  catch (error) { return error?.code !== 'ESRCH' }
}

function readLockMeta(lock) {
  try {
    const raw = JSON.parse(readFileSync(lock, 'utf8'))
    return record(raw) ? raw : undefined
  } catch { return undefined }
}

function isLockStale(lock) {
  const st = lstatSync(lock, { throwIfNoEntry: false })
  if (!st?.isFile()) return false
  const age = Date.now() - st.mtimeMs
  if (age > LOCK_STALE_MS) return true
  if (age < DEAD_GRACE_MS) return false
  const meta = readLockMeta(lock)
  return meta !== undefined && typeof meta.pid === 'number' && !pidAlive(meta.pid)
}

function writeLockMeta(lock, fd, token) {
  try {
    writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }) + '\n')
    fsyncSync(fd)
  } catch (error) {
    try { closeSync(fd) } catch { /* ignore */ }
    try { rmSync(lock, { force: true }) } catch { /* ignore */ }
    throw error
  }
  closeSync(fd)
}

function releaseLock(lock, token) {
  try {
    const st = lstatSync(lock, { throwIfNoEntry: false })
    if (!st?.isFile() || readLockMeta(lock)?.token !== token) return
    rmSync(lock, { force: true })
  } catch { /* ignore */ }
}

// One takeover file per abandoned lock, removed only by its creator or once the lock itself is gone.
function lockIdentity(lock) {
  const st = lstatSync(lock, { throwIfNoEntry: false })
  return st?.isFile()
    ? createHash('sha256').update(st.mtimeMs + '|' + (readLockMeta(lock)?.token ?? '')).digest('hex').slice(0, 16)
    : undefined
}

function tryReapAndAcquire(lock, token) {
  const id = lockIdentity(lock), mine = [], old = []
  if (!id) return false
  try {
    for (let n = 1; n <= 8 && !mine.length; n++) {
      const reap = lock + '.reap.' + id + '.' + n
      try { closeSync(openSync(reap, 'wx', 0o600)); mine.push(reap) }
      catch (error) {
        if (error?.code !== 'EEXIST') return false
        const st = lstatSync(reap, { throwIfNoEntry: false })
        if (!st?.isFile() || Date.now() - st.mtimeMs <= REAP_STALE_MS) return false
        old.push(reap)
      }
    }
    if (!mine.length || lockIdentity(lock) !== id || !isLockStale(lock)) return false
    rmSync(lock, { force: true })
    mine.push(...old)
    const fd = openSync(lock, 'wx', 0o600)
    writeLockMeta(lock, fd, token)
    return true
  } catch {
    return false
  } finally {
    for (const reap of mine) try { rmSync(reap, { force: true }) } catch { /* ignore */ }
  }
}

export function withCapsLock(file, fn, waitMs = LOCK_WAIT_MS) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const lock = file + '.lock', token = randomUUID(), deadline = Date.now() + Math.max(0, waitMs)
  let acquired = false
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600)
      writeLockMeta(lock, fd, token)
      acquired = true
      break
    } catch (error) {
      const retryable = error?.code === 'EEXIST' || (process.platform === 'win32' && WIN_RETRY.has(error?.code))
      if (!retryable) throw error
      if (error?.code === 'EEXIST' && isLockStale(lock) && tryReapAndAcquire(lock, token)) {
        acquired = true
        break
      }
      if (Date.now() >= deadline) throw Error('Client caps store is busy')
      sleepSync(5 + Math.floor(Math.random() * 15))
    }
  }
  try {
    return fn()
  } finally {
    if (acquired) releaseLock(lock, token)
  }
}

// A gateway token is 43 base64url characters, never a grant ID.
function publicId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9._:-]{1,64}$/.test(id) && !/^[a-zA-Z0-9_-]{43}$/.test(id)
}

// Newer clients can store 64-bit IDs and precise decimals alongside v1 limits.
// Keep a numeric token verbatim if a Number round trip would rewrite it.
function preserveNumber(_key, value, context) {
  return typeof value === 'number' && context.source !== String(value) ? JSON.rawJSON(context.source) : value
}

function diskInteger(value) {
  if (!JSON.isRawJSON(value)) return value
  const n = Number(value.rawJSON)
  if (!Number.isSafeInteger(n)) return
  // Allow 2.0 and 2e1, but never round 2.0000000000000001 into a known cap.
  const significant = text => text.split(/[eE]/, 1)[0].replace('.', '').replace(/^0+|0+$/g, '')
  if (significant(value.rawJSON) === significant(String(n))) return n
}

function knownCap(row, fromDisk = false) {
  if (!record(row)) return
  const cap = Object.create(null)
  for (const [key, max] of Object.entries(bounds)) {
    if (!Object.hasOwn(row, key)) continue
    const n = fromDisk ? diskInteger(row[key]) : row[key]
    if (!Number.isInteger(n) || n < 1 || n > max) return
    cap[key] = n
  }
  return cap
}

function load(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      const bytes = readFileSync(file)
      let value
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes), preserveNumber) }
      catch { return { bytes } }
      // Higher versions with the same clients table are editable. Other shapes belong to a different reader.
      if (record(value) && Object.hasOwn(value, 'schemaVersion')) {
        const version = diskInteger(value.schemaVersion)
        if (Number.isSafeInteger(version) && version >= 1 &&
          Object.hasOwn(value, 'clients') && record(value.clients)) return { document: value, bytes }
        if (version === 0 || version === 1) return { bytes }
      }
      return { unsupported: true }
    } catch (error) {
      if (error.code === 'ENOENT') return { document: { schemaVersion: 1, clients: Object.create(null) } }
      if (process.platform === 'win32' && WIN_RETRY.has(error?.code) && attempt < 6
          && lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
        sleepSync(8)
        continue
      }
      throw error
    }
  }
}

function replace(file, data) {
  const bytes = Buffer.from(JSON.stringify(data) + '\n')
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const staging = file + '.' + randomUUID() + '.tmp'
  const fd = openSync(staging, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(staging, file)
        return bytes
      } catch (error) {
        const dir = lstatSync(file, { throwIfNoEntry: false })?.isDirectory()
        if (process.platform !== 'win32' || dir || !WIN_RETRY.has(error?.code) || attempt >= 8) throw error
        sleepSync(10)
      }
    }
  } catch (error) {
    rmSync(staging, { force: true })
    throw error
  }
}

export function openClientCapsStore(root, opts = {}) {
  const waitMs = typeof opts?.waitMs === 'number' && opts.waitMs >= 0 ? opts.waitMs : LOCK_WAIT_MS
  const file = join(root, 'gateway', 'client-caps.v1.json')
  const source = load(file)
  let document = source.document, snapshot = source.bytes
  const rules = Object.create(null)
  let clients = Object.create(null)
  let unreadable = !document
  let count = 0
  for (const [id, row] of Object.entries(document?.clients ?? {})) {
    if (count === maxClients) {
      unreadable = true // Do not truncate an oversized file on the next edit.
      break
    }
    clients[id] = row
    count++
    const cap = publicId(id) && knownCap(row, true)
    if (!cap || !Object.keys(row).length) {
      // Higher schemas may have different bounds. Leave their unsupported rows untouched.
      if (diskInteger(document.schemaVersion) === 1) unreadable = true
      continue
    }
    // A rule containing only newer fields stays on disk but has no v1 effect.
    if (Object.keys(cap).length) rules[id] = Object.freeze(cap)
  }

  const unsupported = source.unsupported === true || Object.keys(document?.clients ?? {}).length > maxClients
  const damaged = unreadable && !unsupported ? source.bytes : undefined

  // Only an explicit clear --all can recover a damaged store. Recheck the exact bytes under the writer lock.
  function resetDamaged() {
    if (unsupported) throw Error('Unsupported client caps format')
    if (!unreadable || !damaged) throw Error('Client caps store is not damaged')
    withCapsLock(file, () => {
      if (!load(file).bytes?.equals(damaged)) throw Error('Client caps store is busy')
      writeFileSync(file + '.' + randomUUID() + '.bak', damaged, { flag: 'wx', mode: 0o600, flush: true })
      const empty = { schemaVersion: 1, clients: Object.create(null) }
      snapshot = replace(file, empty)
      document = empty
      clients = empty.clients
      for (const id of Object.keys(rules)) delete rules[id]
      unreadable = false
    }, waitMs)
  }

  function assertUnchanged() {
    const current = load(file)
    // Missing and newly created empty files have the same defaults, but different owners.
    if (!current.document || (snapshot ? !current.bytes?.equals(snapshot) : current.bytes !== undefined)) {
      throw Error('Client caps changed, reopen before editing')
    }
  }

  function commit(id, cap) {
    if (unreadable) throw Error('Repair the client caps file before editing')
    const { updated, next } = withCapsLock(file, () => {
      assertUnchanged()
      const next = dictionary(clients)
      // Preserve existing extensions on disk. New input contributes only validated limits.
      if (cap) next[id] = { ...clients[id], ...cap }
      else {
        const { maxConcurrent, maxPerWindow, ...other } = next[id]
        if (Object.keys(other).length) next[id] = other
        else delete next[id]
      }
      const updated = { ...document, clients: next }
      snapshot = replace(file, updated)
      return { updated, next }
    }, waitMs)
    document = updated
    clients = next
    if (cap) rules[id] = cap
    else delete rules[id]
  }

  function clearAll() {
    if (unreadable) throw Error('Repair the client caps file before editing')
    const ids = Object.keys(rules).sort()
    if (!ids.length) return []
    const { updated, next } = withCapsLock(file, () => {
      assertUnchanged()
      const next = dictionary(clients)
      for (const id of ids) {
        const { maxConcurrent, maxPerWindow, ...other } = next[id]
        if (Object.keys(other).length) next[id] = other
        else delete next[id]
      }
      const updated = { ...document, clients: next }
      snapshot = replace(file, updated)
      return { updated, next }
    }, waitMs)
    document = updated
    clients = next
    for (const id of ids) delete rules[id]
    return ids
  }

  function setClientCap(id, patch) {
    if (!publicId(id)) throw new TypeError('Invalid public client ID')
    const cap = knownCap(patch)
    if (!cap || !Object.keys(cap).length) throw new RangeError('Invalid client limits')
    if (Object.hasOwn(clients, id) && !knownCap(clients[id], true)) throw Error('Unsupported client limits')
    if (!Object.hasOwn(clients, id) && Object.keys(clients).length === maxClients) throw new RangeError('Too many client limits')
    const merged = Object.freeze(Object.assign(dictionary(rules[id]), cap))
    commit(id, merged)
    return merged
  }

  function clearClient(id) {
    if (!publicId(id)) throw new TypeError('Invalid public client ID')
    if (!rules[id]) return false
    commit(id)
    return true
  }

  function hydrate(limiter) {
    const rejected = []
    for (const [id, cap] of Object.entries(rules)) {
      try {
        if (!limiter.setClientCap(id, cap)) rejected.push(id)
      } catch (error) {
        // The limiter accepts UUIDs and short aliases, a subset of persisted public IDs.
        if (!(error instanceof TypeError) || error.message !== 'Expected a public client ID') throw error
        rejected.push(id)
      }
    }
    return rejected
  }

  return {
    get unreadable() { return unreadable }, unsupported, resetDamaged, setClientCap, clearClient, clearAll, hydrate,
    capFor: id => publicId(id) ? rules[id] : undefined,
    snapshot: () => Object.freeze(dictionary(rules)),
  }
}
