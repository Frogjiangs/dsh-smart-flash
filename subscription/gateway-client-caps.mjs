// Limits are opt-in. A client is limited once it has a cap, or when the owner sets a default for everyone.
// All other clients, such as an interactive claude-code or codex-cli, pass through and take no row here.

// Accept gateway grant UUIDs and short public aliases. Gateway credentials are 43 characters.
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const alias = /^[a-z0-9_-]{1,32}$/i
const reserved = /^(?:(?:sk|pk|rk|ak|gh[pousr]|github_pat|glpat|xox[abprs]|gsk|hf|xai|whsec|npm)[-_]|bearer|eyj[\w-]{8}|akia|aiza|[a-f0-9]{32})/i
const unlimited = Object.freeze({ ok: true, release() {} })

function positive(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError('Expected a positive integer')
}

function limited(reason, retryAfterSec = 1) {
  return { ok: false, status: 429, code: 'RATE_LIMITED', reason, retryAfterSec }
}

export function createClientLimiter({
  defaultMaxConcurrent, maxPerWindow, maxClients = 64, windowMs = 10_000, now = Date.now,
} = {}) {
  for (const n of [maxClients, windowMs]) positive(n)
  for (const n of [defaultMaxConcurrent, maxPerWindow]) if (n !== undefined) positive(n)
  const everyone = defaultMaxConcurrent !== undefined || maxPerWindow !== undefined
  const clients = new Map()
  const idle = new Set() // Oldest final release first, even when several fall in the same millisecond.

  function clearClient(id) {
    idle.delete(id)
    clients.delete(id)
  }

  function checkId(id) {
    if (typeof id !== 'string' || (!uuid.test(id) && (!alias.test(id) || reserved.test(id)))) {
      throw new TypeError('Expected a public client ID')
    }
  }

  function getOrCreate(id) {
    const existing = clients.get(id)
    if (existing) return existing
    checkId(id)
    if (clients.size === maxClients) {
      if (!idle.size) return
      clearClient(idle.values().next().value)
    }
    // A limit that nobody set is Infinity.
    const row = { active: 0, limit: defaultMaxConcurrent ?? Infinity, starts: [], windowLimit: maxPerWindow ?? Infinity }
    clients.set(id, row)
    idle.add(id)
    return row
  }

  function setClientCap(id, { maxConcurrent, maxPerWindow }) {
    if (maxConcurrent !== undefined) positive(maxConcurrent)
    if (maxPerWindow !== undefined) positive(maxPerWindow)
    const row = getOrCreate(id)
    if (!row) return false
    row.limit = maxConcurrent ?? row.limit
    row.windowLimit = maxPerWindow ?? row.windowLimit
    return true
  }

  function expire(starts, time) {
    let count = 0
    while (count < starts.length && starts[count] <= time - windowMs) count++
    if (count) starts.splice(0, count)
  }

  /** Pass the policy as `cap`. A capped client is then refused when the table is full, never let through unlimited. */
  function acquire(id, cap) {
    checkId(id)
    if (cap ? !setClientCap(id, cap) : everyone && !getOrCreate(id)) return limited('concurrency')
    const row = clients.get(id)
    if (!row) return unlimited
    const time = now(), { starts, windowLimit } = row
    expire(starts, time)
    // After a cap reduction, several starts may have to expire before the next admission.
    if (starts.length >= windowLimit) {
      const waitMs = windowMs - (time - starts[starts.length - windowLimit])
      return limited(row.active >= row.limit ? 'concurrency' : 'burst', Math.ceil(waitMs / 1000))
    }
    if (row.active >= row.limit) return limited('concurrency')

    idle.delete(id)
    starts.push(time)
    row.active++
    let released = false
    function release() {
      if (released) return
      released = true
      row.active--
      if (!row.active && clients.get(id) === row) idle.add(id)
    }
    return { ok: true, release }
  }

  function snapshot() {
    const time = now(), shown = n => n === Infinity ? null : n
    const entries = []
    for (const [id, { active, limit, starts, windowLimit }] of clients) {
      expire(starts, time)
      entries.push([id, Object.freeze({ active, limit: shown(limit), windowUsed: starts.length, windowLimit: shown(windowLimit) })])
    }
    return Object.freeze(Object.fromEntries(entries))
  }

  function reset() {
    clients.clear()
    idle.clear()
  }

  return { acquire, setClientCap, clearClient, snapshot, reset }
}
