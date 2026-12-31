/**
 * Host composition helpers extracted from `subscription/index.ts` (acyclic DAG):
 * work-routes restriction reader, activation recorder, keep-warm persistence,
 * and session/observer lifecycle tracker.
 */
import { existsSync, lstatSync, readFileSync, rmdirSync, statSync, unwatchFile, watchFile } from 'node:fs'
import { join } from 'node:path'
import { isAllowedChannel, isLiveRouteId, isOfficialBalanceRoute, type ChannelRegistry } from './channels.ts'
import type { LiveRoute } from './contracts.ts'
import { isEphemeralAuxSessionId } from './dsh-compat.mjs'
import type { UpstreamPublicCode } from './failures.ts'
import { readJsonFile, writeJsonFile } from './files.ts'
import type { RemoteHandlerDeps } from './host-commands.ts'
import { lastSubscription } from './history.ts'
import type { Sess } from './lines-state.ts'
import { measureRequest } from './request.ts'
import { WORK_SESSION_PREFIX, isChildSession, type Lines, type Seat } from './lines.ts'
import { ensurePrivateDirectory } from './posix-perms.mjs'
import { CORE_ROUTE_IDS } from './profiles/builtin.ts'
import { parseV2Config, resolveV2Paths, writeKeepWarm } from './storage/v2-store.ts'

/** Picking, ownership checks and admission must agree on enabled channels and paid consent. */
export function createRouteChecks(registry: ChannelRegistry, lines: Lines) {
  const isAllowedRoute = (route: string): boolean => {
    if (!isLiveRouteId(route)) return false
    if (isOfficialBalanceRoute(route)) return true
    const ch = registry.get(route)
    return ch !== undefined ? isAllowedChannel(ch) : lines.billingOf(route) === 'subscription'
  }
  const canPick = (route: string) => isAllowedRoute(route)
    && (!registry.get(route)?.custom || lines.endpointPlan().endpoints.some(e => e.route === route && e.enabled))
  const isAllowedLease = (lease: Seat): boolean => {
    if (!isAllowedRoute(lease.route)) return false
    if (lease.billing === 'subscription') return true
    return isOfficialBalanceRoute(lease.route) && lease.paidApproved === true
  }
  return { isAllowedRoute, canPick, isAllowedLease }
}

/** A local caller can narrow T3 work without changing account switches or the owner's pick.
 * Missing means normal operation. An unreadable or invalid restriction grants no routes. */
export function createWorkRoutesReader(workFile: string): () => ReadonlySet<string> | undefined {
  let restriction: { stamp: string; routes: ReadonlySet<string> } | undefined
  return () => {
    try {
      const stat = statSync(workFile, { bigint: true, throwIfNoEntry: false })
      if (!stat) { restriction = undefined; return }
      const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/')
      if (restriction?.stamp === stamp) return restriction.routes
      const ids: unknown = JSON.parse(readFileSync(workFile, 'utf8'))
      const routes = new Set<string>(Array.isArray(ids) && ids.every(id => CORE_ROUTE_IDS.includes(id)) ? ids : [])
      restriction = { stamp, routes }
      return routes
    } catch { restriction = undefined; return new Set() }
  }
}

export function createActivationRecorder(root: string, buildVersion: string): (phase: string) => void {
  const seen = new Set<string>()
  return (phase: string) => {
    if (seen.has(phase)) return
    seen.add(phase)
    writeJsonFile(join(root, 'activation.json'), {
      version: buildVersion, pid: process.pid, at: Date.now(), mode: 'subscription', phase,
      registered: seen.has('ready'), panel: seen.has('panel'), admitted: seen.has('request'),
    }, undefined, phase === 'closed' ? { maxWaitMs: 0 } : undefined)
  }
}

export function createKeepWarmConfig(root: string, stateDir: string): {
  initialEnabled: boolean | undefined; saveKeepWarm: (on: boolean) => void
  keepWarmFile: string; keepWarmOffFile: string
  watchKeepWarm: (changed: () => void) => () => void
  readKeepWarm: () => boolean | undefined; readKeepWarmState: () => { on: boolean | undefined; offEpoch: number }
} {
  // Do not create v2 files or take a second instance lock on a read-only startup.
  const { root: warmRoot, configFile: warmFile } = resolveV2Paths(stateDir)
  const offFile = join(warmRoot, 'keep-warm-off.json')
  const pending = offFile + '.pending'
  const legacyFile = join(root, 'keep-warm.json')
  const readLegacy = () => {
    const raw = readJsonFile(legacyFile)
    return typeof (raw as { on?: unknown } | undefined)?.on === 'boolean' ? (raw as { on: boolean }).on : undefined
  }
  // Only the primary can enable warming. Unreadable paths and future formats are not repairable here.
  const readEpoch = (path: string): number | undefined => {
    try {
      const file = lstatSync(path, { throwIfNoEntry: false })
      if (!file) return path === offFile && lstatSync(path + '.bak', { throwIfNoEntry: false }) ? -1 : 0
      if (!file.isFile()) return
      const doc = JSON.parse(readFileSync(path, 'utf8'))
      if (doc?.version !== undefined || doc?.schemaVersion !== undefined) return
      const epoch = doc?.offEpoch
      return Number.isSafeInteger(epoch) && epoch > 0 ? epoch : -1
    } catch (error) { return error instanceof SyntaxError ? -1 : undefined }
  }
  const publish = (offEpoch: number) => {
    if (!Number.isSafeInteger(offEpoch) || !writeJsonFile(offFile, { offEpoch }, 2))
      throw Error('保温设置没存上，关闭记录写不进去。')
  }
  const readKeepWarmState = (): { on: boolean | undefined; offEpoch: number } => {
    const offEpoch = readEpoch(offFile)
    if (offEpoch === undefined || offEpoch < 0 || existsSync(pending)) return { on: false, offEpoch: -1 }
    if (offEpoch > 0 || existsSync(warmFile) || existsSync(warmFile + '.bak')) {
      // A backup can predate the last OFF. Use it for explicit repair only.
      const config = parseV2Config(readJsonFile(warmFile, { backup: false }))
      if (!config.ok) return { on: false, offEpoch: -1 }
      if (config.doc.keepWarm !== undefined) return { on: config.doc.keepWarm.on, offEpoch }
      if (offEpoch > 0) return { on: false, offEpoch }
    }
    return { on: readLegacy(), offEpoch }
  }
  const readKeepWarm = () => readKeepWarmState().on
  const saveKeepWarm = (on: boolean) => {
    if (process.platform !== 'win32') ensurePrivateDirectory(warmRoot)
    // Cover the gap between the two durable writes, including a restart or ON from a different DSH.
    if (!on) {
      ensurePrivateDirectory(pending)
      writeKeepWarm(warmFile, false)
    }
    let epoch = readEpoch(offFile)
    if (epoch === undefined) throw Error('保温设置没存上，关闭记录读不了。')
    const repairing = epoch < 0
    if (repairing) {
      ensurePrivateDirectory(pending)
      // A backup is a lower bound only. Skip its successor (the lost primary) and leave a
      // fresh lower bound for a second repair, even if the clock has stopped or moved back.
      const previous = readEpoch(offFile + '.bak')
      if (previous === undefined) throw Error('保温设置没存上，关闭记录读不了。')
      epoch = Math.max(1, Date.now(), previous + 1)
      publish(epoch)
    }
    if (!on || repairing || existsSync(pending)) {
      publish(epoch + 1)
      try { rmdirSync(pending) } catch (error) {
        // Windows can report EPERM while another DSH finishes removing the marker.
        // Only a confirmed absence counts as success; a blocked or unreadable marker stays an error.
        if (lstatSync(pending, { throwIfNoEntry: false })) throw error
      }
    }
    if (on) writeKeepWarm(warmFile, true)
  }
  // Poll only for the lifetime of an active chat ping. Admission checks the files synchronously too.
  const watchKeepWarm = (changed: () => void) => {
    const files = [offFile, warmFile]
    const stop = () => { for (const file of files) unwatchFile(file, changed) }
    try { for (const file of files) watchFile(file, { interval: 250, persistent: false }, changed) }
    catch { stop() }
    return stop
  }
  return { initialEnabled: readKeepWarm(), saveKeepWarm, keepWarmFile: warmFile, keepWarmOffFile: offFile, readKeepWarm, readKeepWarmState, watchKeepWarm }
}

export interface SessionTrackerDeps {
  getSession: RemoteHandlerDeps['sessionOf']
  lines: Lines
  isSessionBusy: (sid: string) => boolean
  markActiveDisposed: (sid: string, target?: object) => void
  onForgetSession: (sid: string) => void
}

export function createSessionTracker(deps: SessionTrackerDeps) {
  const { getSession, lines, isSessionBusy, markActiveDisposed, onForgetSession } = deps
  const disposedSessions = new WeakSet<object>()
  const lastSession = new Map<string, object>()
  const observers = new Map<string, Set<(route: LiveRoute, endpoint: string) => void>>()
  const failureObservers = new Map<string, Set<(code: UpstreamPublicCode | undefined) => void>>()
  const waitObservers = new Map<string, Set<(wait: ReturnType<Lines['waiting']>) => void>>()
  const t3Stops = new Map<string, Set<() => void>>()

  const sessionOf = (id: string) => {
    if (!id) return undefined
    const s = getSession(id)
    return s && !disposedSessions.has(s) ? s : undefined
  }
  const copiedFrom = (id: string) => {
    const h = sessionOf(id)?.header
    return h?.isSeeded && h.origin === 'subagent' ? h.parentSession : undefined
  }
  // Cache only the routing hint, never the messages. A reopened session may reuse an ID with different history.
  const earlier = new WeakMap<object, { seq: number; generation: number; account: Sess['account'] }>()
  const earlierAccount = (id: string): Sess['account'] => {
    const session = sessionOf(id)
    if (!session) return
    try {
      const previous = earlier.get(session), seq = session.seq, generation = session.surface?.contentGeneration
      if (previous && previous.seq === seq && previous.generation === generation) return previous.account
      const messages = session.deriveMessages()
      const last = lastSubscription(messages, copiedFrom(id))
      const account = last && { id: last.endpointId, provider: last.provider, model: last.model,
        inputTokens: measureRequest(messages, undefined, undefined, 0).inputTokens }
      if (Number.isFinite(seq) && Number.isFinite(generation)) earlier.set(session, { seq, generation, account })
      return account
    } catch { return undefined }
  }
  const syncSession = (id: string) => {
    const live = sessionOf(id)
    if (!live || lastSession.get(id) === live) return
    lastSession.set(id, live); lines.detachDisposed(id)
  }
  const clearSessionObservers = (id: string, keepMark = false): (() => void) | undefined => {
    observers.delete(id); failureObservers.delete(id); waitObservers.delete(id)
    const stops = t3Stops.get(id)
    if (!stops) return undefined
    t3Stops.delete(id)
    if (!keepMark) { for (const stop of stops) stop(); return undefined }
    return () => { for (const stop of stops) stop() }
  }
  const pruneStaleObservers = () => {
    for (const map of [observers, failureObservers, waitObservers, t3Stops]) {
      if (map.size <= 32) continue
      for (const sid of [...map.keys()]) {
        if (sessionOf(sid) === undefined && !isSessionBusy(sid)) clearSessionObservers(sid)
      }
    }
  }
  const onSessionDisposed = (s: { id: unknown }) => {
    const sid = String(s.id)
    const live = sessionOf(sid)
    const isFull = s !== null && typeof s === 'object' && 'header' in s
    if (isFull) disposedSessions.add(s as object)
    if (live && (live === s || !isFull)) disposedSessions.add(live)
    // Out-of-order dispose of an already-superseded Session object must not wipe the fresh replacement generation.
    if (isFull && live !== undefined && live !== s) {
      if (lastSession.get(sid) === s) lastSession.delete(sid)
      markActiveDisposed(sid, s as object)
      return
    }
    lastSession.delete(sid)
    markActiveDisposed(sid)
    // CORE-09: include queued blocking aux (lines.hasPending) and ensureWindows gap (acquiring) in busy check,
    // and attach deferred T3 stop callbacks so s.t3 is released once the running step finishes (zero leak).
    const busy = isSessionBusy(sid)
    const runStops = clearSessionObservers(sid, busy)
    if (lines.forgetSession(sid, true, runStops) && runStops) runStops()
    onForgetSession(sid)
  }

  const upChain = (id: string, held: (sid: string) => boolean): boolean => {
    let cur: string | undefined = id
    for (let depth = 0; depth < 8 && cur !== undefined; depth++) {
      const session = sessionOf(cur); if (session === undefined || held(cur)) return true
      const header: Parameters<typeof isChildSession>[0] = session.header
      cur = isChildSession(header) ? String(header.parentSession) : undefined
    }
    return cur !== undefined
  }
  const isT3Session = (id: string): boolean => !isEphemeralAuxSessionId(id) && upChain(id, sid => sid.startsWith(WORK_SESSION_PREFIX) || lines.isSubscriptionOnly(sid))
  const isSubagentSession = (id: string): boolean => isChildSession(sessionOf(id)?.header)
  const syncSubagentPick = (id: string): void => {
    if (!isSubagentSession(id)) return
    let cur = id; const visited = new Set<string>([id])
    for (let depth = 0; depth < 8; depth++) {
      const header = sessionOf(cur)?.header; if (!isChildSession(header)) break
      const parent: string = header.parentSession; if (visited.has(parent)) return
      visited.add(parent); cur = parent
    }
    if (cur !== id) lines.followPick(id, cur)
  }

  return {
    sessionOf, syncSession, earlierAccount, copiedFrom, onSessionDisposed, isT3Session, isSubagentSession, syncSubagentPick,
    isDisposed: (session: object) => disposedSessions.has(session),
    clearLastSessions: () => lastSession.clear(),
    clearDispatchObservers: () => { observers.clear(); failureObservers.clear(); t3Stops.clear() },
    clearWaitObservers: () => waitObservers.clear(),
    notifyDispatch(id: string, route: LiveRoute, endpoint: string) {
      for (const receive of observers.get(id) ?? []) { try { receive(route, endpoint) } catch { /* ignore */ } }
    },
    notifyFailure(id: string, code: UpstreamPublicCode | undefined) {
      for (const r of [...(failureObservers.get(id) ?? [])]) { try { r(code) } catch {} }
    },
    notifyWait(id: string, wait: ReturnType<Lines['waiting']>) {
      for (const r of waitObservers.get(id) ?? []) { try { r(wait) } catch {} }
    },
    observeDispatch(id: string, receive: (route: LiveRoute, endpoint: string) => void, opts?: { onFailure?: (code: UpstreamPublicCode | undefined) => void; subscriptionOnly?: boolean }) {
      pruneStaleObservers(); syncSession(id); if (id) syncSubagentPick(id)
      const watchers = observers.get(id) ?? new Set(); observers.set(id, watchers); watchers.add(receive)
      const onFailure = opts?.onFailure
      let fWatchers: Set<(code: UpstreamPublicCode | undefined) => void> | undefined
      if (typeof onFailure === 'function') { fWatchers = failureObservers.get(id) ?? new Set(); failureObservers.set(id, fWatchers); fWatchers.add(onFailure) }
      const stopMark = opts?.subscriptionOnly === true ? lines.requireSubscription(id) : undefined
      if (stopMark) { const set = t3Stops.get(id) ?? new Set(); t3Stops.set(id, set); set.add(stopMark) }
      return () => {
        if (stopMark) { stopMark(); const set = t3Stops.get(id); if (set) { set.delete(stopMark); if (!set.size) t3Stops.delete(id) } }
        watchers.delete(receive); if (!watchers.size) observers.delete(id)
        if (fWatchers && onFailure) { fWatchers.delete(onFailure); if (!fWatchers.size) failureObservers.delete(id) }
      }
    },
    // INV-04.3: observeWait is read-only telemetry and NEVER clears, overrides, or bypasses subscriptionOnly.
    observeWait(id: string, receive: (wait: ReturnType<Lines['waiting']>) => void) {
      pruneStaleObservers(); syncSession(id)
      const watchers = waitObservers.get(id) ?? new Set(); waitObservers.set(id, watchers); watchers.add(receive)
      return () => { watchers.delete(receive); if (!watchers.size) waitObservers.delete(id) }
    },
  }
}
