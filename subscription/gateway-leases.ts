import type { GatewayBinding, GatewayRoutes, Rest } from './gateway-routes.ts'
import { digest } from './gateway-state.ts'
import type { GatewayTurn } from './harness/gateway-server.mjs'
import type { Usage } from './harness/harness-port.js'
import type { PoolStore } from './harness/pool-store.mjs'
import type { Lines, Seat } from './lines.ts'
import { waitFor, TIMEOUT } from './wait-for.ts'

type Outcome = Parameters<Seat['finish']>[0]['state']
/** Ask again after a day even if the provider said a month: the user may have bought more meanwhile. */
const maxCooldownMs = 86_400_000
// The ledger counts seats by endpoint. A refusal belongs to its particular provider and key, even after a restart.
// Store only a stamp of the binding with the account's quota. Older records have no stamp and keep their cooldown.
const stamp = (account: string) => account && JSON.stringify({ gateway: digest(account) })
export function createGatewayLeases(pool: PoolStore, epoch: number, lines: Lines, routes: GatewayRoutes, onFailure = () => {}) {
  const signatures = new Map<string, string>()
  const pending = new Set<Promise<void>>()
  const refused = new Map<string, Rest & { until: number }>()
  let failed = false, deadline = Infinity, nextRecovery = 0

  // Only prior owners' gateway requests can be recovered here. Keep the original attempts and any paid marks.
  function recover(now: number) {
    if (now >= nextRecovery) nextRecovery = pool.expireUncertain('gateway', now)
  }

  function snapshot() {
    const now = Date.now()
    try { recover(now) } catch (error) {
      // A competing writer leaves the hold visible until the next sync or status read.
      if ((error as NodeJS.ErrnoException)?.code !== 'SQLITE_BUSY') throw error
    }
    return pool.snapshotSlots(now)
  }

  /** Mirror caps even for rows removed while the owner was offline. Never lift an outstanding provider cooldown. */
  function sync() {
    const rows = routes.rows(), now = Date.now(), globalCap = lines.totalLimit() ?? null
    for (const [key, pause] of refused) if (pause.until <= now) refused.delete(key)
    recover(now)
    const groups = Object.fromEntries(rows.map(row => [row.ep.group, row.groupCap]))
    pool.setPoolLimits({ globalCap, endpointCaps: groups }, now)
    const accounts = new Set([...pool.accountIds(), ...rows.map(r => r.ep.id)])
    for (const id of accounts) {
      const current = pool.getAccount(id), all = rows.filter(row => row.ep.id === id)
      const row = all.find(r => r.eligible) ?? all[0]
      const cap = row?.eligible ? row.limit : 0, endpointId = row?.ep.group ?? current?.endpointId ?? null
      const windowsJson = row ? stamp(row.account) : current?.windowsJson
      const replaced = current?.windowsJson && current.windowsJson !== windowsJson
      const cooldownUntil = Math.max(replaced ? 0 : current?.cooldownUntil ?? 0, row?.restUntil ?? 0)
      // Not the quota reading itself: a new one would stop a request on its way out, although the account may still answer.
      const signature = JSON.stringify([cap, endpointId, globalCap, row?.groupCap, cooldownUntil, all.map(r => [r.key, r.eligible])])
      if (signatures.get(id) === signature) continue
      const quotaRev = (current?.quotaRev ?? 0) + 1
      if (!pool.upsertAccountQuota(id, { cap, endpointId, cooldownUntil, windowsJson, quotaRev, sampledAt: now }, now)) throw Error('STORE_ERROR')
      signatures.set(id, signature)
    }
  }

  /** A refusal sent through the gateway cools the account in this store only. Lines still counts it as ready. */
  function rest(id: string, account: string): Rest | undefined {
    const now = Date.now(), own = refused.get(account), saved = pool.getAccount(id)
    const until = saved?.windowsJson && saved.windowsJson !== stamp(account) ? 0 : saved?.cooldownUntil ?? 0
    // The ledger may be written later than the answer, when another program holds it.
    if (own && own.until > now && own.until >= until) return own
    return until > now ? { at: until, guess: true } : undefined
  }
  const cooling = (id: string, account: string) => rest(id, account) !== undefined

  function fail() {
    if (failed) return
    failed = true
    onFailure()
  }

  function reserve(seat: Seat, row: GatewayBinding, turn: GatewayTurn, attemptNo = 1) {
    const accountId = row.ep.id, { requestId, deadline: until } = turn
    const holdUntil = (now: number) => Math.min(until, now + 120_000)
    let id: string, quotaRev: number, lastBeat: number
    try {
      sync()
      const account = pool.getAccount(accountId)
      if (!account || !account.cap || failed) throw Error('UNAVAILABLE')
      quotaRev = account.quotaRev
      lastBeat = Date.now()
      const result = pool.acquireLease({ attemptId: requestId + (attemptNo > 1 ? ':' + attemptNo : ''), scope: row.scope, requestId, attemptNo,
        accountId, host: 'gateway', deadline: holdUntil(lastBeat) }, lastBeat)
      if (!result.ok) throw Object.assign(Error('BUSY'), { status: 429, code: 'LOCAL_SEATS_BUSY', retryAfterSec: 1 })
      if (result.lease.epoch !== epoch || result.lease.state !== 'held') throw Error('STALE_EPOCH')
      id = result.lease.leaseId
    } catch (error) {
      seat.finish({ state: 'unsent' })
      throw error
    }
    let finished = false, attempted = false, sent = false
    function admit() {
      if (attempted || finished || failed || Date.now() >= until || cooling(accountId, row.account)) return false
      attempted = true
      sync()
      if (!routes.recheck(row, seat)) return false
      const arm = pool.armLease(id, epoch, Date.now(), undefined, { expectedQuotaRev: quotaRev })
      if (!arm.ok || !seat.admit() || !routes.recheck(row, seat)) return false
      return sent = pool.activateLease(id, epoch, Date.now()).ok
    }
    function alive() {
      if (!sent || finished) throw Error('UNSENT')
      seat.alive?.()
      const now = Date.now()
      // At the turn deadline there is nothing to renew. The engine ends the stream and settles it.
      if (now - lastBeat < 10_000 || now >= until) return
      try {
        if (!pool.heartbeatLease(id, epoch, now, holdUntil(now)).ok) throw Error('STALE_EPOCH')
        lastBeat = now
      } catch (error) {
        // A competing writer costs one beat, not the stream. The next chunk tries again.
        if ((error as NodeJS.ErrnoException)?.code !== 'SQLITE_BUSY') throw error
      }
    }
    function finish(outcome: Outcome, usage?: Usage, rests?: { ms: number; guess: boolean }) {
      if (finished) return
      finished = true
      if (!sent) outcome = 'unsent'
      const now = Date.now(), cooldownUntil = sent && rests ? now + Math.min(rests.ms, maxCooldownMs) : undefined
      if (cooldownUntil && rests) {
        // Concurrent refusals can both hit the one-day cap. Keep the later reset in the sentence.
        const prior = refused.get(row.account), at = now + rests.ms
        if (prior && prior.until > now && prior.at > at) prior.until = Math.max(prior.until, cooldownUntil)
        else refused.set(row.account, { until: cooldownUntil, at, guess: rests.guess })
      }
      try {
        // This owner has stopped the request, so it can also settle a lease that expired while the machine slept.
        const settle = () => {
          // A delayed receipt still settles its own lease, but cannot put a replacement key on hold.
          const same = cooldownUntil && pool.getAccount(accountId)?.windowsJson === stamp(row.account)
          return pool.finishLease(id, epoch, Date.now(), { outcome, usage, ...(same && { cooldownUntil }) }, { reconcile: true })
        }
        const work = pool.retryOnBusy(settle, { deadlineMs: deadline })
          .then(r => { if (!r.ok && r.reason !== 'ALREADY_FINISHED') fail() }, fail)
          .finally(() => pending.delete(work))
        pending.add(work)
      } finally {
        const tokens = usage?.input !== undefined && usage.output !== undefined ? {
          inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite, reasoningTokens: usage.reasoning,
        } : undefined
        seat.finish({ state: outcome, usage: tokens })
      }
    }
    return { admit, alive, finish, get sent() { return sent } }
  }
  return {
    reserve, sync, snapshot, cooling, rest, get failed() { return failed },
    stopping(until: number) { deadline = until },
    async drain() {
      if (pending.size && await waitFor(Promise.all([...pending]), { ms: Math.max(1, deadline - Date.now()) }) === TIMEOUT) failed = true
      return !failed
    },
  }
}
export type GatewayLeases = ReturnType<typeof createGatewayLeases>
