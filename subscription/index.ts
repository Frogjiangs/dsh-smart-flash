/**
 * L5 Smart Flash Host composition root (`<= 500` lines, pure DAG).
 *
 * Delegates provider/catalog/window resolution to `./host-providers.ts` and
 * RPC command handling to `./host-commands.ts`. Enforces subscription-only locks
 * (INV-04.3), and read-only host model lists (INV-09a).
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-session-store'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dshPath } from '@deepseek-ai/dsh-home-paths'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { registerRemote } from '../src/remote.ts'
import { LocalEndpointStore } from '../src/endpoint-store.ts'
import { ACCOUNT_PROVIDER, MessagesGate, createAccountLine } from './account-line.ts'
import { SUBSCRIPTIONS_API_VERSION, SUBSCRIPTIONS_SERVICE, SUBSCRIPTIONS_UNAVAILABLE, SubscriptionDispatches, type SmartFlashSubscriptions } from './bridge-port.ts'
import { DEFAULT_REGISTRY, createChannelRegistry, isAllowedChannel, isLiveRouteId, isOfficialBalanceRoute, type ChannelRegistry } from './channels.ts'
import { declaredContextWindow, lineWindowOf } from './compaction.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveRoute, type LiveRouting, type LiveView } from './contracts.ts'
import { checkHostApis, createDifferences, type NoteDifference } from './differences.ts'
import { ourError, type UpstreamPublicCode } from './failures.ts'
import { readJsonFile, writeJsonFile } from './files.ts'
import { commonEfforts } from './flash-model.ts'
import { createCompactionStore, createRemoteHandler } from './host-commands.ts'
import {
  PROVIDERS_NS, actualRef, configuredProviders, configuredSettings, createHostProviders,
  createOfficialLocks, planForDesktop,
} from './host-providers.ts'
import { createKeepAwake, type KeepAwakeOptions } from './keep-awake.ts'
import { Lines, WORK_SESSION_PREFIX, isBackgroundSession, isChildSession, type Seat } from './lines.ts'
import { paidSteps } from './paid-steps.ts'
import { CORE_ROUTE_IDS } from './profiles/builtin.ts'
import { LOG_DIR, createRunLog } from './run-log.ts'
import { SessionWarmer, type SessionWarmerOptions } from './session-warmer.ts'
import { installLiveAdapter } from './step.ts'
import { readV2Config, resolveV2Paths, writeKeepWarm, V2_STATE_DIR_NAME } from './storage/v2-store.ts'

export const name = 'smart-flash-subscriptions'
declare const __HB_VERSION__: string
const buildVersion = typeof __HB_VERSION__ === 'string' ? __HB_VERSION__ : '0.2.16'
export const inject = ['llm', 'sessions', 'sessionPersistence', 'settings', 'credentials', 'typert', 'typertGateway', 'connection']
declare module '@deepseek-ai/cordis' {
  interface Context { smartFlashSubscriptions: SmartFlashSubscriptions }
}

export function apply(ctx: Context, options: {
  registry?: ChannelRegistry; firstTokenTimeoutMs?: number; streamStallTimeoutMs?: number; keepAwake?: KeepAwakeOptions
  sessionWarmer?: SessionWarmerOptions
} = {}) {
  const root = dshPath('state', 'smart-flash-subscriptions')
  try { mkdirSync(root, { recursive: true, mode: 0o700 }) } catch { /* store degrades safely if state dir is read-only */ }

  // A local caller can narrow T3 work without changing account switches or the owner's pick.
  // Missing means normal operation. An unreadable or invalid restriction grants no routes.
  const workRoutes = (): ReadonlySet<string> | undefined => {
    try {
      const ids: unknown = JSON.parse(readFileSync(join(root, 'work-routes.json'), 'utf8'))
      return new Set(Array.isArray(ids) && ids.every(id => CORE_ROUTE_IDS.includes(id)) ? ids : [])
    } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : new Set() }
  }

  let probeSid: string | undefined
  const runLog = createRunLog({
    dir: join(root, LOG_DIR), version: buildVersion,
    probe: () => {
      const sid = probeSid
      return sid !== undefined && current() && sessionOf(sid) !== undefined ? lines.view(sid).endpoints : undefined
    },
  })
  ctx.effect(() => () => runLog.dispose(), 'smart-flash: close run log')

  const store = new LocalEndpointStore(join(root, 'endpoints.sqlite'), planForDesktop(options.registry ?? DEFAULT_REGISTRY))
  ctx.effect(() => () => store.close(), 'smart-flash: close subscription endpoint storage')

  const keepAwake = createKeepAwake({ statePath: join(root, 'keep-awake.json'), ...options.keepAwake })
  ctx.effect(() => () => keepAwake.dispose(), 'smart-flash: release keep-awake')

  const diffs = createDifferences({ file: join(root, 'differences.json'), pluginVersion: buildVersion })
  const noteDiff: NoteDifference = (kind, line, expected, observed) => {
    diffs.note(kind, line, expected, observed)
    runLog.difference(kind, line, observed)
  }
  checkHostApis(ctx, noteDiff)

  const seen = new Set<string>()
  const record = (phase: string) => {
    if (seen.has(phase)) return
    seen.add(phase)
    writeJsonFile(join(root, 'activation.json'), {
      version: buildVersion, pid: process.pid, at: Date.now(), mode: 'subscription', phase,
      registered: seen.has('ready'), panel: seen.has('panel'), admitted: seen.has('request'),
    })
  }

  const { providers, defaultModel, stored, warmProfiles, effectiveProfiles, isProviderNs } = configuredSettings(ctx, noteDiff)
  let bindings = store.read().endpoints
  const registry = options.registry ?? createChannelRegistry(providers, () => bindings)
  const officialLocks = createOfficialLocks()
  const end = new AbortController()

  let onAccountChange = () => {}
  const messagesGate = new MessagesGate({ noteDiff, onChange: () => { onAccountChange() } })
  const account = createAccountLine(ctx, { gate: messagesGate, noteDiff, enabled: () => lines.isOfficialEnabled(), onChange: () => { onAccountChange() } })
  const hp = createHostProviders({
    ctx, root, store, registry, providers, stored, account, officialLocks,
    endSignal: end.signal, noteDiff, setBindings: next => { bindings = next }, effectiveProfiles,
  })

  const lines = new Lines({
    store, registry, check: hp.check,
    yieldWarm: () => sessionWarmer.yieldSeat(),
    target: (ep, model, strict) => { const { target: { ref, ...target } } = hp.profileOf(ep, model, strict); return { ...target, provider: ref } },
    contextWindow: hp.contextWindow, supportsImage: hp.supportsImage,
    file: join(root, 'lines.json'), sharePolicyFile: join(root, 'share-policy.json'), modesFile: join(root, 'limit-modes.json'),
  })
  hp.attachLines(lines)
  if (lines.isOfficialEnabled()) officialLocks.seedFromPlan(lines.endpointPlan().endpoints, registry, providers())
  onAccountChange = () => { try { hp.invalidateDiscovery(); lines.invalidateProviders() } catch { /* ignore */ } }
  const compaction = createCompactionStore(root, ctx, APP_IDENTITY.version)

  ctx.on('settings/document-updated', ns => {
    // 供应商也可以写在自己单独的一行配置里，那一行改了同样要重读。
    const shared = String(ns) === PROVIDERS_NS, resync = () => { try { hp.syncDiscovery(true) } catch { /* ignore */ } }
    if (!isProviderNs(ns)) return
    hp.invalidateDiscovery()
    if (shared) {
      hp.resetModelsCache()
      // 设置库刚才读不到：绑定和计划一起重读，不拿旧绑定去认新读到的账号。
      if (store.unreadable) resync()
      else { bindings = lines.endpointPlan().endpoints; lines.reload() }
    }
    lines.invalidateProviders()
    if (shared && lines.hasLinesWatchers()) resync()
  })
  ctx.on('credentials/reference-updated', ref => {
    // 先记下换了密钥，再叫醒排队的请求：它们拿的就是新密钥。
    if (String(ref)) { lines.accountsChanged(String(ref)); hp.invalidateDiscovery(); lines.invalidateProviders() }
  })

  type ActiveLease = Seat
  const AUX_LANE = '\0auxiliary'
  const active = new Map<string, Set<ActiveLease>>()
  const dispatches = new SubscriptionDispatches()

  const bootDiscovery = setImmediate(() => { if (!end.signal.aborted && hp.isDiscoveryDirty()) { try { hp.syncDiscovery() } catch { /* ignore */ } } })
  bootDiscovery.unref?.()
  const bootProfiles = setImmediate(() => { hp.completeQuietly() })
  bootProfiles.unref?.()
  ctx.on('settings/document-updated', ns => { if (String(ns) === PROVIDERS_NS && !hp.hasProfilesRead()) hp.completeQuietly() })

  ctx.effect(() => () => { clearImmediate(bootDiscovery); clearImmediate(bootProfiles); end.abort(); active.clear(); hp.dispose(); lines.dispose() }, 'smart-flash: stop subscription routing')
  const current = () => !end.signal.aborted && ctx.get(SUBSCRIPTIONS_SERVICE) === access
  const unavailable = () => Object.assign(Error(SUBSCRIPTIONS_UNAVAILABLE), { code: SUBSCRIPTIONS_UNAVAILABLE })
  const requireCurrent = () => { if (!current()) throw unavailable() }
  const sessionOf = (id: string) => (id ? ctx.sessions.get(SessionId(id)) : undefined)
  const observers = new Map<string, Set<(route: LiveRoute, endpoint: string) => void>>()
  const failureObservers = new Map<string, Set<(code: UpstreamPublicCode | undefined) => void>>()
  const waitObservers = new Map<string, Set<(wait: ReturnType<Lines['waiting']>) => void>>()
  const t3Stops = new Map<string, Set<() => void>>()
  // `keepMark`: the session still sends (sessions.ts forgetSession). Its Bridge mark stays until that step ends, and
  // goes with the session entry then; a later release by the Bridge only touches that entry.
  const clearSessionObservers = (id: string, keepMark = false) => {
    observers.delete(id); failureObservers.delete(id); waitObservers.delete(id)
    const stops = t3Stops.get(id); if (stops) { t3Stops.delete(id); if (!keepMark) for (const stop of stops) stop() }
  }
  const pruneStaleObservers = () => {
    for (const map of [observers, failureObservers, waitObservers, t3Stops]) {
      if (map.size <= 32) continue
      for (const sid of [...map.keys()]) if (sessionOf(sid) === undefined && !active.has(sid) && !active.has(`${sid}${AUX_LANE}`) && lines.waiting(sid) === undefined) clearSessionObservers(sid)
    }
  }
  ctx.on('session/disposed', s => {
    const sid = String(s.id), busy = active.has(sid) || active.has(`${sid}${AUX_LANE}`) || lines.waiting(sid) !== undefined
    if (!busy) clearSessionObservers(sid)
    const gone = lines.forgetSession(sid, true)
    if (busy) clearSessionObservers(sid, !gone)
    sessionWarmer.forget(sid)
  })
  ctx.effect(() => () => { observers.clear(); failureObservers.clear(); t3Stops.clear() }, 'smart-flash: release dispatch observers')
  ctx.effect(() => { const stop = lines.onWait((id, wait) => { for (const r of waitObservers.get(id) ?? []) { try { r(wait) } catch {} } }); return () => { stop(); waitObservers.clear() } }, 'smart-flash: release wait observers')

  const isAllowedRoute = (route: string): boolean => {
    if (!isLiveRouteId(route)) return false
    if (isOfficialBalanceRoute(route)) return true
    const ch = registry.get(route)
    return ch !== undefined ? isAllowedChannel(ch) : lines.billingOf(route) === 'subscription'
  }
  const canPick = (route: string) => isAllowedRoute(route)
    && (!registry.get(route)?.custom || lines.endpointPlan().endpoints.some(e => e.route === route && e.enabled))
  const isAllowedLease = (lease: ActiveLease): boolean => {
    if (!isAllowedRoute(lease.route)) return false
    if (lease.billing === 'subscription') return true
    return isOfficialBalanceRoute(lease.route) && lease.paidApproved === true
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
  const isT3Session = (id: string): boolean => upChain(id, sid => sid.startsWith(WORK_SESSION_PREFIX) || lines.isSubscriptionOnly(sid))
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
  const findPendingLease = (provider: string, model: string, id: string, purpose?: string): ActiveLease | undefined => {
    if (purpose !== undefined && (typeof purpose !== 'string' || !purpose)) return undefined
    for (const lease of active.get(purpose === undefined ? id : `${id}${AUX_LANE}`) ?? []) if (lease.receipt().state === 'pending' && lease.provider === provider && lease.model === model) return lease
    return undefined
  }
  const modelOf = (id: string): string | undefined => {
    if (!id) return undefined
    const sel = ctx.get('agents')?.get(SessionId(id))?.model.current()
    return sel?.provider === LIVE_PROVIDER && sel.model !== LIVE_MODEL ? sel.model : undefined
  }
  let hostVersion = 0
  const hostChanged = () => { hostVersion++ }
  let previous: { revision: number; fields: Partial<LiveView> } | undefined
  const defaultModelFields = () => { const value = defaultModel(); return value ? { defaultModel: value } : {} }
  const diffFields = () => { const d = diffs.unread().filter(i => i.line !== ACCOUNT_PROVIDER || hp.loginPays()); return d.length ? { differences: d } : {} }
  const fullView = (id: string, model: string | undefined): LiveView => {
    const discovered = hp.syncDiscovery(), base = lines.view(id, model)
    const fields = {
      ...hp.modelFields(model), providers: configuredProviders(providers, registry, hp.getAskFill()),
      discovered, keepAwake: keepAwake.status(), compaction: compaction.status(hp.windowValues(model ?? LIVE_MODEL), hp.outputCap(model ?? LIVE_MODEL)),
      ...defaultModelFields(), ...diffFields(),
    }
    // Power, discovery and model/window reads can finish between RPCs without a command.
    if (previous?.revision === (base.revision ?? 0) + hostVersion && !isDeepStrictEqual(previous.fields, fields)) hostChanged()
    const revision = (base.revision ?? 0) + hostVersion
    previous = { revision, fields }
    return { ...base, ...fields, revision, keepWarm: sessionWarmer.status(id || undefined) }
  }

  const access: SmartFlashSubscriptions = {
    apiVersion: SUBSCRIPTIONS_API_VERSION,
    view: id => { requireCurrent(); hp.syncDiscovery(); if (id) syncSubagentPick(id); lines.seen(); return fullView(id, modelOf(id)) },
    pick: (id, pick, by) => {
      requireCurrent(); hp.syncDiscovery()
      if (pick !== 'auto' && !canPick(pick)) throw Error('只能选自动、订阅线路或已开启的官方余额')
      lines.pick(id, pick, by === 't3' || by === 'user' ? by : undefined)
      runLog.command('pick', pick, id, by)
    },
    owns: (provider, model, id, purpose) => { if (!current()) return false; const l = findPendingLease(provider, model, id, purpose); return l !== undefined && isAllowedLease(l) },
    leaseBilling: (provider, model, id, purpose) => { if (!current()) return undefined; const l = findPendingLease(provider, model, id, purpose); return l === undefined ? undefined : l.billing === 'subscription' ? 'subscription' : 'payg' },
    followPick: (id, parentSessionId) => { requireCurrent(); lines.followPick(id, parentSessionId) },
    linesVersion: () => { requireCurrent(); return lines.pickVersion() + hp.getProviderSeq() },
    onLinesChanged(receive) { requireCurrent(); return lines.onLinesChanged(() => { if (current()) receive() }) },
    officialBalanceEnabled: () => { requireCurrent(); hp.syncDiscovery(); return lines.isOfficialEnabled() },
    refresh: () => { requireCurrent(); lines.seen(true) },
    project: id => {
      requireCurrent(); hp.syncDiscovery(); if (id) syncSubagentPick(id)
      const only = workRoutes()
      if (only) lines.seen(true, only)
      // The Bridge sends Flash 1214 only: the model the owner chats with in this session changes none of its seats.
      return dispatches.project(sessionOf(id), lines.view(id), lines.waiting(id), only)
    },
    observeDispatch(id, receive, opts) {
      requireCurrent(); pruneStaleObservers()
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
    observeWait(id, receive) {
      requireCurrent(); pruneStaleObservers()
      const watchers = waitObservers.get(id) ?? new Set(); waitObservers.set(id, watchers); watchers.add(receive)
      return () => { watchers.delete(receive); if (!watchers.size) waitObservers.delete(id) }
    },
  }
  const mainBusy = (id: string): boolean => { for (const lease of active.get(id) ?? []) if (lease.receipt().state === 'pending') return true; return false }

  const routes: LiveRouting = {
    async acquire(id, signal, required, purpose, opts) {
      requireCurrent(); hp.syncDiscovery(); syncSubagentPick(id)
      if (signal.aborted) signal.throwIfAborted()
      if (purpose === undefined && mainBusy(id)) throw ourError('SMART_FLASH_LIVE_BUSY')
      if (purpose === undefined) sessionWarmer.pause(id)
      const warming = purpose === 'cache-warm'
      const awakeHold = warming ? { end() {} } : keepAwake.begin()
      let subscriptionOnly = opts?.subscriptionOnly === true
      let trace: ReturnType<typeof runLog.request> | undefined
      let lease: ActiveLease
      try {
        const t3 = isT3Session(id), only = t3 ? workRoutes() : undefined
        trace = runLog.request({
          session: id, aux: purpose !== undefined, warm: warming, hops: opts?.avoidEndpoints?.length ?? 0,
          ...opts?.model ? { model: opts.model } : {}, who: t3 ? 't3' : isBackgroundSession(id, sessionOf(id)?.header) ? 'bg' : 'user',
        })
        // INV-04.3: aux, T3/subscriptionOnly sessions (regardless of observeWait), and non-Flash models stay subscription-only.
        subscriptionOnly = purpose !== undefined || t3 || opts?.subscriptionOnly === true || opts?.model !== undefined
        await hp.ensureWindows(signal, opts?.model)
        if (signal.aborted) signal.throwIfAborted()
        const owner = sessionOf(id), background = t3 || isBackgroundSession(id, owner?.header)
        const primary = !!owner && !background && purpose === undefined && owner.header?.origin !== 'subagent'
        lease = await lines.acquire(id, AbortSignal.any([end.signal, signal]), required, purpose, {
          ...opts, ...background ? { background: true } : {}, ...subscriptionOnly ? { subscriptionOnly: true } : {}, primary,
          ...only ? { workRoutes: only } : {},
        })
        trace.leased(lease)
        if (!current()) { lease.finish({ state: 'unsent' }); throw unavailable() }
        if (purpose === undefined && mainBusy(id)) { lease.finish({ state: 'unsent' }); throw ourError('SMART_FLASH_LIVE_BUSY') }
        if (!isAllowedLease(lease) || (subscriptionOnly && lease.billing !== 'subscription')) { lease.finish({ state: 'unsent' }); throw ourError('SUBSCRIPTION_ONLY') }
      } catch (error) {
        if (purpose === undefined && !mainBusy(id)) sessionWarmer.resume(id)
        awakeHold.end(false); trace?.failed(error, signal.aborted); throw error
      }
      // Warm leases count toward active capacity, but never replace a session's title or summary.
      const session = warming ? undefined : sessionOf(id), key = purpose === undefined ? id : `${id}${AUX_LANE}`
      const held = active.get(key) ?? new Set<ActiveLease>(); active.set(key, held); held.add(lease)
      let done = false
      const release = () => {
        if (done) return; done = true; awakeHold.end(false); held.delete(lease)
        if (!held.size && active.get(key) === held) active.delete(key)
        if (purpose === undefined && !mainBusy(id)) sessionWarmer.resume(id)
      }
      return {
        ...lease,
        admit: () => {
          if (!current() || !isAllowedLease(lease) || (subscriptionOnly && lease.billing !== 'subscription') || !lease.admit()) {
            release(); lease.finish({ state: 'unsent' }); trace.admitted(false); return false
          }
          trace.admitted(true)
          if (session !== undefined) dispatches.admitted(session, lease, purpose)
          if (purpose === undefined) for (const receive of observers.get(id) ?? []) { try { receive(lease.route, lease.endpointId) } catch { /* ignore */ } }
          record('request')
          return true
        },
        finish: result => {
          awakeHold.end(result.state === 'ok' && purpose === undefined); release(); lease.finish(result)
          dispatches.settle(session, lease, purpose); probeSid = id; trace.finished(result)
        },
      }
    },
  }

  // Do not create v2 files or take a second instance lock on a read-only startup.
  const warmFile = resolveV2Paths(dshPath('state', V2_STATE_DIR_NAME)).configFile
  const v2WarmOn = readV2Config(warmFile)?.keepWarm?.on
  const legacyWarmRaw = readJsonFile(join(root, 'keep-warm.json'))
  const legacyWarmOn = typeof (legacyWarmRaw as { on?: unknown } | undefined)?.on === 'boolean'
    ? (legacyWarmRaw as { on: boolean }).on : undefined
  const saveKeepWarm = (on: boolean) => writeKeepWarm(warmFile, on)
  const subscriptionAccounts = (fresh: boolean, endpoints: readonly (typeof bindings)[number][] = lines.endpointPlan().endpoints) => {
    const rows = warmProfiles(fresh)
    return endpoints.flatMap(ep => {
      if (lines.billingOf(ep.route) !== 'subscription') return []
      const provider = actualRef(ep, registry), profile = provider && rows?.get(provider)
      return provider && profile ? [{ id: ep.id, provider, route: ep.route, enabled: ep.enabled, ...profile }] : []
    })
  }
  lines.trackBindings(endpoints => subscriptionAccounts(false, endpoints))
  const sessionWarmer = new SessionWarmer({
    ctx, registry, onChange: hostChanged,
    accounts: fresh => subscriptionAccounts(fresh),
    quotaOf: (sid, endpointId) => {
      const view = lines.view(sid, modelOf(sid)), ep = view.endpoints.find(e => e.id === endpointId)
      const meter = view.accounts.find(a => a.group === ep?.group)?.meter
      return { spent: ep?.status?.kind === 'quota' || ep?.status?.kind === 'floor', meter }
    },
    acquire: (sid, sig, req, purpose, opts) => routes.acquire(sid, sig, req, purpose, opts),
    options: { minPayloadChars: 3_000, enabled: v2WarmOn ?? legacyWarmOn ?? true, ...options.sessionWarmer },
  })
  ctx.effect(() => () => sessionWarmer.dispose(), 'smart-flash: stop session cache warmer')
  ctx.on('credentials/reference-updated', ref => sessionWarmer.accountsChanged(String(ref)))
  ctx.on('settings/document-updated', () => { sessionWarmer.accountsChanged(); lines.accountsChanged() })
  ctx.on('llm/adapters-updated', () => sessionWarmer.accountsChanged())

  installLiveAdapter(ctx, routes, registry, {
    messagesGate, paidSteps: paidSteps(root),
    onRequestStart: (sid, lease) => sessionWarmer.begin(sid, lease),
    // The model the finished request asked for once the adapter reports it (Flash 1214 may come as undefined); the menu may have moved on since.
    onRequestSuccess: (info, lease) => sessionWarmer.touch({
      ...info, logicalModel: 'logicalModel' in info ? (info as { readonly logicalModel?: string }).logicalModel : modelOf(info.sessionId),
      background: isT3Session(info.sessionId) || isBackgroundSession(info.sessionId, sessionOf(info.sessionId)?.header),
    }, lease),
    async contextWindow(signal, model) {
      if (hp.isDiscoveryDirty()) try { hp.syncDiscovery() } catch {}
      return declaredContextWindow(lineWindowOf((await hp.ensureWindows(signal, model)).map.values()), compaction.get())
    },
    async supportsImages(signal, model) {
      if (hp.isDiscoveryDirty()) try { hp.syncDiscovery() } catch {}
      return (await hp.ensureWindows(signal, model)).images.size > 0
    },
    otherModels: hp.otherModels,
    imagePricing(model) { const line = hp.imageLine(model); return line && ctx.llm.imageRequestPricing(line.provider, line.model) },
    imageTarget(image, model) { const line = hp.imageLine(model); return line && ctx.llm.imageRequestTarget(line.provider, line.model, image) },
    async reasoning(signal, model) {
      if (hp.isDiscoveryDirty()) try { hp.syncDiscovery() } catch {}
      return commonEfforts((await hp.ensureWindows(signal, model)).levels)
    },
    onFailure(id, code, purpose, raw) {
      runLog.failure(id, code, purpose !== undefined, raw); dispatches.recordFailure(sessionOf(id), code, purpose)
      if (purpose === undefined) for (const r of [...(failureObservers.get(id) ?? [])]) { try { r(code) } catch {} }
    },
    noteDifference: noteDiff, watched: id => !isT3Session(id) && !isBackgroundSession(id, sessionOf(id)?.header),
    copiedFrom: id => { const h = sessionOf(id)?.header; return h?.isSeeded && h.origin === 'subagent' ? h.parentSession : undefined },
    reachable: id => lines.reach(id),
    ...(options.firstTokenTimeoutMs !== undefined ? { firstTokenTimeoutMs: options.firstTokenTimeoutMs } : {}),
    ...(options.streamStallTimeoutMs !== undefined ? { streamStallTimeoutMs: options.streamStallTimeoutMs } : {}),
  })

  ctx.provide(SUBSCRIPTIONS_SERVICE, access)
  registerRemote(ctx, createRemoteHandler({
    ctx, root, store, registry, lines, providers, account, officialLocks, keepAwake, sessionWarmer, diffs, dispatches,
    endSignal: end.signal, runtimeVersion: typeof __HB_VERSION__ === 'string' ? __HB_VERSION__ : undefined,
    record, sessionOf, isSubagentSession, syncSubagentPick, isAllowedRoute, canPick, modelOf, fullView, hostChanged, saveKeepWarm,
    syncDiscovery: hp.syncDiscovery, invalidateDiscovery: () => { hp.invalidateDiscovery(); sessionWarmer.accountsChanged() }, readGoModels: hp.readGoModels,
    askOllama: hp.askOllama, modelRows: hp.modelRows, setModelTicked: hp.setModelTicked, needsWindows: hp.needsWindows,
    ensureWindows: hp.ensureWindows, hasAskFill: pid => hp.getAskFill().has(pid),
    completeProfiles: hp.completeProfiles,
    logCommand: (cmdName, val, sid, by) => { runLog.command(cmdName, val, sid, by) },
  }, compaction))

  // INV-09c: taking the plugin down changes no setting. A write then waits on a host that is itself going down (5 s, until DSH ends itself), and is refused while the plugin is switched off.
  record('ready')
  ctx.effect(() => () => record('closed'), 'smart-flash: report unload')
}
