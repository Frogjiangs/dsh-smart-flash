import type { GatewayBinding, GatewayRoutes, Rest } from './gateway-routes.ts'
import { digest } from './gateway-state.ts'
import type { GatewayTurn } from './harness/gateway-server.mjs'
import type { Usage } from './harness/harness-port.js'
import type { PoolStore } from './harness/pool-store.mjs'
import type { Lines, Seat } from './lines.ts'
import { providerId } from './profiles/savings.ts'
import { accountTag } from './tool-usage.ts'
import { waitFor, TIMEOUT } from './wait-for.ts'

type Outcome = Parameters<Seat['finish']>[0]['state']
/** Ask again after a day even if the provider said a month: the user may have bought more meanwhile. */
const maxCooldownMs = 86_400_000
type ModelRest = Rest & { until: number }
/** Use the binding generation at dispatch. A late response cannot put a new key on hold. */
type Refused = ModelRest & { id: string; credential?: string; bindingEpoch: number }
type Peer = Pick<GatewayBinding, 'credential' | 'rekeyed'>
/** `limit`: until when the key itself is limited. The ledger's own cooldown also holds trouble of one line, which no other row shares. */
type GatewayMeta = { gateway?: string; models?: Record<string, ModelRest>; limit?: number }
// The ledger counts seats by endpoint. A refusal belongs to its particular provider and key, even after a restart.
// Store only a stamp of the binding (plus any per-model cooldowns by model digest) with the account's quota.
// Older records have no stamp and keep their cooldown.
const accountStamp = (account: string | undefined) => account ? digest(account) : ''
const modelStamp = (model: string) => digest(model)
function parseMeta(raw: string | null | undefined): GatewayMeta | undefined {
  if (!raw) return
  try {
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    return data as GatewayMeta
  } catch { return }
}
const sameStamp = (raw: string | null | undefined, account: string | undefined) =>
  Boolean(account) && parseMeta(raw)?.gateway === accountStamp(account)
function encodeMeta(gateway: string, models?: Record<string, ModelRest>, limit = 0): string {
  const entries = models && Object.keys(models).length ? models : undefined
  return JSON.stringify({ gateway, ...entries && { models: entries }, ...limit > Date.now() && { limit } })
}
export function createGatewayLeases(pool: PoolStore, epoch: number, lines: Lines, routes: GatewayRoutes, onFailure = () => {},
  toolOf: (scope: string) => string | undefined = () => undefined) {
  const signatures = new Map<string, string>()
  const pending = new Set<Promise<void>>()
  const refused = new Map<string, Refused>()
  const refusedModels = new Map<string, Refused & { account: string; model: string }>()
  const modelCooldownKey = (account: string, model: string) => JSON.stringify([account, model])
  const shares = (pause: Refused, id: string, row?: Peer) => pause.id !== id && pause.credential !== undefined
    && pause.credential === row?.credential && row.rekeyed <= pause.bindingEpoch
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
    for (const [key, pause] of refusedModels) if (pause.until <= now) refusedModels.delete(key)
    recover(now)
    const groups = Object.fromEntries(rows.map(row => [row.capacityGroup ?? row.ep.group, row.groupCap]))
    pool.setPoolLimits({ globalCap, endpointCaps: groups }, now)
    const accounts = new Set([...pool.accountIds(), ...rows.map(r => r.ep.id)])
    // Read each ledger row once. Do not make the result depend on which alias is visited first.
    const stored = new Map([...accounts].map(id => [id, pool.getAccount(id)]))
    const previous = new Map([...stored].map(([id, record]) => [id, parseMeta(record?.windowsJson)]))
    for (const [id, current] of stored) {
      const all = rows.filter(row => row.ep.id === id)
      const row = all.find(r => r.eligible) ?? all[0]
      const cap = row?.eligible ? row.limit : 0, endpointId = row?.capacityGroup ?? row?.ep.group ?? current?.endpointId ?? null
      const meta = previous.get(id)
      const gateway = row ? accountStamp(row.account) : meta?.gateway
      const replaced = Boolean(current?.windowsJson && (!gateway || meta?.gateway !== gateway))
      // A provider limit follows the key. A local connection failure stays with the affected endpoint.
      const saved: GatewayMeta[] = !replaced && meta ? [meta] : []
      let limit = 0
      if (row?.credential) {
        for (const peer of rows) {
          if (peer.ep.id === id || peer.credential !== row.credential) continue
          const info = previous.get(peer.ep.id)
          if (info && info.gateway === accountStamp(peer.account) && !saved.includes(info)) saved.push(info)
          limit = Math.max(limit, peer.accountRest ?? 0)
        }
      }
      for (const m of saved) if (Number.isSafeInteger(m.limit)) limit = Math.max(limit, m.limit!)
      if (row) for (const [key, pause] of refused) {
        if (key === row.account || shares(pause, id, row)) limit = Math.max(limit, pause.until)
      }
      const cooldownUntil = Math.max(replaced ? 0 : current?.cooldownUntil ?? 0, row?.restUntil ?? 0, limit)
      const models: Record<string, ModelRest> = {}
      for (const { models: priorModels } of saved) if (priorModels) {
        for (const [mKey, pause] of Object.entries(priorModels)) {
          if (pause && Number.isSafeInteger(pause.until) && pause.until > Math.max(now, models[mKey]?.until ?? 0)) {
            models[mKey] = { until: pause.until, at: Number.isSafeInteger(pause.at) ? pause.at : pause.until, guess: Boolean(pause.guess) }
          }
        }
      }
      if (row) {
        const prefix = row.account ?? ''
        for (const pause of refusedModels.values()) {
          if (pause.until <= now || (pause.account !== prefix && !shares(pause, id, row))) continue
          const mKey = modelStamp(pause.model), prior = models[mKey]
          if (prior && prior.at > pause.at) models[mKey] = { ...prior, until: Math.max(prior.until, pause.until) }
          else models[mKey] = { until: pause.until, at: pause.at, guess: pause.guess }
        }
      }
      const windowsJson = gateway ? encodeMeta(gateway, models, limit) : (row ? undefined : current?.windowsJson)
      // Not the quota reading itself: a new one would stop a request on its way out, although the account may still answer.
      const signature = JSON.stringify([cap, endpointId, globalCap, row?.groupCap, cooldownUntil, windowsJson, all.map(r => [r.key, r.eligible])])
      if (signatures.get(id) === signature) continue
      const quotaRev = (current?.quotaRev ?? 0) + 1
      if (!pool.upsertAccountQuota(id, { cap, endpointId, cooldownUntil, windowsJson, quotaRev, sampledAt: now }, now)) throw Error('STORE_ERROR')
      signatures.set(id, signature)
    }
  }

  /** A refusal sent through the gateway cools the account (or one model) in this store only. Lines still counts it as ready. */
  function rest(id: string, account: string, model?: string, row?: Peer): Rest | undefined {
    const now = Date.now(), own = refused.get(account)
    const byModel = model === undefined ? undefined : refusedModels.get(modelCooldownKey(account ?? '', model))
    const saved = pool.getAccount(id), meta = parseMeta(saved?.windowsJson)
    const foreign = Boolean(saved?.windowsJson && !sameStamp(saved.windowsJson, account))
    const until = foreign ? 0 : saved?.cooldownUntil ?? 0
    const rawSavedModel = !foreign && model !== undefined ? meta?.models?.[modelStamp(model)] : undefined
    const savedModel = rawSavedModel && Number.isSafeInteger(rawSavedModel.until)
      ? { until: rawSavedModel.until, at: Number.isSafeInteger(rawSavedModel.at) ? rawSavedModel.at : rawSavedModel.until, guess: Boolean(rawSavedModel.guess) }
      : undefined
    let best: ModelRest | undefined
    const shared = [...refused.values(), ...[...refusedModels.values()].filter(p => p.model === model)].filter(p => shares(p, id, row))
    for (const candidate of [own, byModel, savedModel, ...shared]) {
      if (candidate && candidate.until > now
        && (!best || candidate.until > best.until || (candidate.until === best.until && candidate.at > best.at))) {
        best = candidate
      }
    }
    // The ledger may be written later than the answer, when another program holds it.
    if (best && best.until >= until) return { at: best.at, guess: best.guess }
    return until > now ? { at: until, guess: true } : undefined
  }
  const cooling = (id: string, account: string, model?: string, row?: Peer) => rest(id, account, model, row) !== undefined

  function fail() {
    if (failed) return
    failed = true
    onFailure()
  }

  function reserve(seat: Seat, row: GatewayBinding, turn: GatewayTurn, attemptNo = 1) {
    const accountId = row.ep.id, { requestId, deadline: until } = turn
    // Asked now: the token may be gone when the answer ends.
    const client = toolOf(row.scope) ?? '', warm = seat.warm === true
    const provider = providerId(row.ep.route, row.product?.quota)
    const acct = accountTag({ route: row.ep.route, group: row.ep.group, providerRef: row.ep.providerRef ?? row.target?.ref, rekeyed: row.rekeyed })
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
      if (attempted || finished || failed || Date.now() >= until || cooling(accountId, row.account, row.target?.model, row)) return false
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
    function finish(outcome: Outcome, usage?: Usage, rests?: { ms: number; guess: boolean; ofModel?: true }) {
      if (finished) return
      finished = true
      if (!sent) outcome = 'unsent'
      const now = Date.now(), cooldownUntil = sent && rests ? now + Math.min(rests.ms, maxCooldownMs) : undefined
      const modelScope = Boolean(rests?.ofModel && row.target?.model)
      if (cooldownUntil && rests) {
        // Concurrent refusals can both hit the one-day cap. Keep the later reset in the sentence.
        const at = now + rests.ms, from = { id: accountId, credential: row.credential, bindingEpoch: row.bindingEpoch }
        if (modelScope) {
          const account = row.account ?? '', model = row.target.model
          const key = modelCooldownKey(account, model), prior = refusedModels.get(key)
          if (prior && prior.until > now && prior.at > at) prior.until = Math.max(prior.until, cooldownUntil)
          else refusedModels.set(key, { ...from, account, model, until: cooldownUntil, at, guess: rests.guess })
        } else {
          const prior = refused.get(row.account)
          if (prior && prior.until > now && prior.at > at) prior.until = Math.max(prior.until, cooldownUntil)
          else refused.set(row.account, { ...from, until: cooldownUntil, at, guess: rests.guess })
        }
      }
      try {
        // This owner has stopped the request, so it can also settle a lease that expired while the machine slept.
        const settle = () => {
          // A delayed receipt still settles its own lease, but cannot put a replacement key on hold.
          // A per-model cap is persisted by binding stamp + model digest without setting account cooldownUntil.
          const same = Boolean(cooldownUntil && sameStamp(pool.getAccount(accountId)?.windowsJson, row.account))
          const saved = usage && { ...usage, ...(warm && { warm: true }), provider, acct }
          const receipt = modelScope && cooldownUntil && rests
            ? {
                outcome, usage: saved,
                ...(same && {
                  modelCooldown: {
                    stamp: accountStamp(row.account), model: modelStamp(row.target.model),
                    until: cooldownUntil, at: now + rests.ms, guess: rests.guess,
                  },
                }),
              }
            : { outcome, usage: saved, ...(same && { cooldownUntil }) }
          return pool.finishLease(id, epoch, Date.now(), receipt, { reconcile: true })
        }
        const work = pool.retryOnBusy(settle, { deadlineMs: deadline })
          .then(r => {
            if (!r.ok && r.reason !== 'ALREADY_FINISHED') return fail()
            // Rows with the same key learn of it now, so that a restart finds it too. Otherwise the next sync does it.
            if (cooldownUntil) try { sync() } catch (error) {
              if ((error as NodeJS.ErrnoException)?.code !== 'SQLITE_BUSY') fail()
            }
          }, fail)
          .finally(() => pending.delete(work))
        pending.add(work)
      } finally {
        const tokens = usage?.input !== undefined && usage.output !== undefined ? {
          inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite, reasoningTokens: usage.reasoning,
        } : undefined
        seat.finish({ state: outcome, usage: tokens, client })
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
