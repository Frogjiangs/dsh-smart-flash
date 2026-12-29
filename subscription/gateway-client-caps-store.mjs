import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const maxClients = 64
const bounds = { maxConcurrent: 32, maxPerWindow: 600 }
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const dictionary = source => Object.assign(Object.create(null), source)

// A gateway token is 43 base64url characters, never a grant ID.
function publicId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9._:-]{1,64}$/.test(id) && !/^[a-zA-Z0-9_-]{43}$/.test(id)
}

function knownCap(row) {
  if (!record(row)) return
  const cap = Object.create(null)
  for (const [key, max] of Object.entries(bounds)) {
    if (!Object.hasOwn(row, key)) continue
    const n = row[key]
    if (!Number.isInteger(n) || n < 1 || n > max) return
    cap[key] = n
  }
  return cap
}

function load(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    if (record(value) && Object.hasOwn(value, 'schemaVersion') && Number.isSafeInteger(value.schemaVersion)
        && value.schemaVersion >= 1 && Object.hasOwn(value, 'clients') && record(value.clients)) return value
  } catch (error) {
    if (error.code === 'ENOENT') return { schemaVersion: 1, clients: Object.create(null) }
    if (!(error instanceof SyntaxError)) throw error
  }
}

function replace(file, data) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const staging = file + '.' + randomUUID() + '.tmp'
  const fd = openSync(staging, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, JSON.stringify(data) + '\n')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(staging, file)
  } catch (error) {
    rmSync(staging, { force: true })
    throw error
  }
}

export function openClientCapsStore(root) {
  const file = join(root, 'gateway', 'client-caps.v1.json')
  let document = load(file)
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
    const cap = publicId(id) && knownCap(row)
    if (!cap || !Object.keys(row).length) {
      // Higher schemas may have different bounds. Leave their unsupported rows untouched.
      if (document.schemaVersion === 1) unreadable = true
      continue
    }
    // A rule containing only newer fields stays on disk but has no v1 effect.
    if (Object.keys(cap).length) rules[id] = Object.freeze(cap)
  }

  function commit(id, cap) {
    if (unreadable) throw Error('Repair the client caps file before editing')
    if (JSON.stringify(load(file)) !== JSON.stringify(document)) throw Error('Client caps changed, reopen before editing')
    const next = dictionary(clients)
    // Preserve existing extensions on disk. New input contributes only validated limits.
    if (cap) next[id] = { ...clients[id], ...cap }
    else {
      const { maxConcurrent, maxPerWindow, ...other } = next[id]
      if (Object.keys(other).length) next[id] = other
      else delete next[id]
    }
    const updated = { ...document, clients: next }
    replace(file, updated)
    document = updated
    clients = next
    if (cap) rules[id] = cap
    else delete rules[id]
  }

  function setClientCap(id, patch) {
    if (!publicId(id)) throw new TypeError('Invalid public client ID')
    const cap = knownCap(patch)
    if (!cap || !Object.keys(cap).length) throw new RangeError('Invalid client limits')
    if (Object.hasOwn(clients, id) && !knownCap(clients[id])) throw Error('Unsupported client limits')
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
    unreadable, setClientCap, clearClient, hydrate,
    capFor: id => publicId(id) ? rules[id] : undefined,
    snapshot: () => Object.freeze(dictionary(rules)),
  }
}
