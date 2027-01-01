/**
 * L5 Smart Flash Host composition root (pure DAG).
 *
 * Delegates provider/catalog/window resolution to `./host-providers.ts` and
 * RPC command handling to `./host-commands.ts`. Enforces subscription-only locks
 * (INV-04.3), and read-only host model lists (INV-09a).
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-session-store'
import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { dshHomePath, dshPath } from '@deepseek-ai/dsh-home-paths'
import { APP_IDENTITY } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { registerRemote } from '../src/remote.ts'
import { LocalEndpointStore } from '../src/endpoint-store.ts'
import { ACCOUNT_PROVIDER, MessagesGate, createAccountLine } from './account-line.ts'
import { SUBSCRIPTIONS_API_VERSION, SUBSCRIPTIONS_SERVICE, SUBSCRIPTIONS_UNAVAILABLE, SubscriptionDispatches, leaseBillingOf, type SmartFlashSubscriptions } from './bridge-port.ts'
import { DEFAULT_REGISTRY, createChannelRegistry, type ChannelRegistry } from './channels.ts'
import { belowMinimum, createCompactionProjection, declaredContextWindow, lineWindowOf } from './compaction.ts'
import { createLeftOut, type Meter } from './left-out.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveRouting, type LiveView } from './contracts.ts'
import { checkHostApis, createDifferences, type NoteDifference } from './differences.ts'
import { isEphemeralAuxSessionId } from './dsh-compat.mjs'
import { ourError, tell } from './failures.ts'
import { LiveFlashAdapter, commonEfforts } from './flash-model.ts'
import { createSmartFlashOwner } from './gateway-owner.ts'
import { createCompactionStore, createRemoteHandler } from './host-commands.ts'
import { createHostLocale, localizeHostText, type LocaleHostLike } from './host-locale.ts'
import {
  DEFAULT_MODEL_NS, PROVIDERS_NS, actualRef, configuredProviders, configuredSettings, createHostProviders,
  createOfficialLocks, planForDesktop,
} from './host-providers.ts'
import {
  createActivationRecorder, createKeepWarmConfig, createRouteChecks, createSessionTracker, createWorkRoutesReader,
} from './host-runtime-helpers.ts'
import { createKeepAwake, type KeepAwakeOptions } from './keep-awake.ts'
import { Lines, WAIT, isBackgroundSession, type Seat } from './lines.ts'
import { bindDshLifecycle } from './live-state.ts'
import { paidSteps } from './paid-steps.ts'
import type { ProbeFetch } from './quota-probe.mjs'
import { LOG_DIR, createRunLog } from './run-log.ts'
import { createSavings } from './savings.ts'
import { SessionWarmer, type SessionWarmerOptions } from './session-warmer.ts'
import { liveSessionTagsFromHost, prepareStateDirectory } from './state-files.ts'
import { installLiveAdapter } from './step.ts'
import { UPDATING, createUpdates, standIn, type UpdateManager } from './updates.ts'
import { createDefaultModel, type DefaultModelHost } from './default-model.ts'
import { V2_STATE_DIR_NAME } from './storage/v2-store.ts'
import { waitFor } from './wait-for.ts'

export const name = 'smart-flash-subscriptions'
declare const __HB_VERSION__: string
const buildVersion = typeof __HB_VERSION__ === 'string' ? __HB_VERSION__ : '0.2.16'
export const inject = ['llm', 'sessions', 'sessionPersistence', 'settings', 'credentials', 'typert', 'typertGateway', 'connection']
declare module '@deepseek-ai/cordis' {
  interface Context { smartFlashSubscriptions: SmartFlashSubscriptions }
}

export function apply(ctx: Context, options: {
  registry?: ChannelRegistry; firstTokenTimeoutMs?: number; streamStallTimeoutMs?: number; keepAwake?: KeepAwakeOptions
  sessionWarmer?: SessionWarmerOptions; quotaFetch?: ProbeFetch
} = {}) {
  const root = dshPath('state', 'smart-flash-subscriptions'), sessionsDir = dshHomePath('sessions')
  try { prepareStateDirectory(root) } catch (error) {
    // Let the stores retry missing space or read-only media. Refuse a redirected private directory.
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' && !['EROFS', 'ENOSPC', 'EDQUOT'].includes(code ?? '')) throw error
  }

  const workRoutes = createWorkRoutesReader(join(root, 'work-routes.json'))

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

  const record = createActivationRecorder(root, buildVersion)

  const projectCompaction = createCompactionProjection(ctx, APP_IDENTITY.version)
  const { providers, defaultModel, savedLocale, stored, warmProfiles, effectiveProfiles, isProviderNs, hasSnapshot, withSnapshot } =
    configuredSettings(ctx, noteDiff, projectCompaction.capture)
  let bindings = store.read().endpoints
  const registry = options.registry ?? createChannelRegistry(providers, () => bindings)
  const savings = createSavings(root, route => registry.get(route)?.quota, () => lines.usageAccounts())
  ctx.effect(() => () => savings.dispose(), 'smart-flash: save cache totals')
  const officialLocks = createOfficialLocks(), end = new AbortController()
  let onAccountChange = () => {}
  const messagesGate = new MessagesGate({ noteDiff, onChange: () => { onAccountChange() } })
  const account = createAccountLine(ctx, { gate: messagesGate, noteDiff, enabled: () => lines.isOfficialEnabled(), onChange: () => { onAccountChange() } })
  const hp = createHostProviders({
    ctx, root, store, registry, providers, stored, account, officialLocks,
    endSignal: end.signal, noteDiff, setBindings: next => { bindings = next }, effectiveProfiles,
  })
  const lines = new Lines({
    onExternalPlan(next, namesOnly) { bindings = next; officialLocks.refresh?.(); if (!namesOnly) hp.invalidateDiscovery() },
    paymentCurrent: officialLocks.current, onSettlement: savings.settle,
    liveSessionTags: () => liveSessionTagsFromHost(ctx.get('sessionPersistence' as never), ctx.sessions, sessionsDir, sessions.isDisposed),
    store, registry, check: hp.check, keyStamp: hp.keyStamp, credentialCheck: hp.credentialCheck, identifyCredential: hp.identifyCredential, hasLinkable: hp.hasLinkable,
    models: () => hp.otherModels().map(m => m.id), configuredModels: ep => providers()?.[actualRef(ep, registry) ?? '']?.models,
    yieldWarm: () => { sessionWarmer.yieldSeat(); gateway.yieldWarm() },
    target: (ep, model, strict) => { const { target: { ref, ...target } } = hp.profileOf(ep, model, strict); return { ...target, provider: ref } },
    contextWindow: hp.contextWindow, lastWindow: hp.lastWindow, supportsImage: hp.supportsImage,
    file: join(root, 'lines.json'), sharePolicyFile: join(root, 'share-policy.json'), modesFile: join(root, 'limit-modes.json'),
  })
  hp.attachLines(lines)
  if (lines.isOfficialEnabled()) officialLocks.seedFromPlan(lines.endpointPlan().endpoints, registry, providers())
  onAccountChange = () => { try { hp.invalidateDiscovery(); lines.invalidateProviders() } catch { /* ignore */ } }
  const compaction = createCompactionStore(root, ctx, APP_IDENTITY.version), leftOut = createLeftOut(() => ctx.get('tokenMeter' as never) as Meter | undefined)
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
    if (String(ref)) { lines.accountsChanged(String(ref)); hp.invalidateDiscovery(); lines.invalidateProviders(typeof ref === 'string' ? ref : undefined) }
  })

  type ActiveLease = Seat
  type ActiveEntry = { lease: ActiveLease; session?: object; disposed?: boolean }
  const AUX_LANE = '\0auxiliary'
  const active = new Map<string, Set<ActiveEntry>>()
  const acquiring = new Map<string, number>()
  const dispatches = new SubscriptionDispatches()
  const sessions = createSessionTracker({
    getSession: id => ctx.sessions.get(SessionId(id)), lines,
    isSessionBusy: sid => active.has(sid) || active.has(`${sid}${AUX_LANE}`) || lines.hasPending(sid) || acquiring.has(sid),
    markActiveDisposed(sid, target) {
      for (const key of [sid, `${sid}${AUX_LANE}`]) {
        for (const entry of active.get(key) ?? []) if (target === undefined || entry.session === target) entry.disposed = true
      }
    },
    onForgetSession: sid => sessionWarmer.forget(sid),
  })
  const { sessionOf, syncSession, isT3Session, isSubagentSession, syncSubagentPick } = sessions

  // Polling Bridge clients have no panel watcher. Coalesce discovery and quota reads off the polling stack.
  let discovery: NodeJS.Immediate | undefined
  let lastRead: { only: ReadonlySet<string>; version: number; at: number } | undefined
  const scheduleDiscovery = (only?: ReadonlySet<string>, boot = false) => {
    if (discovery) return
    const version = hp.getProviderSeq()
    const due = only?.size && (only !== lastRead?.only || version !== lastRead.version || Date.now() - lastRead.at >= WAIT.readEveryMs)
    if (!boot && !due && !hp.isDiscoveryDirty() && !store.unreadable && hasSnapshot()) return
    discovery = setImmediate(() => {
      discovery = undefined
      if (end.signal.aborted) return
      try {
        hp.syncDiscovery()
        const routes = workRoutes()
        if (routes?.size) {
          lines.seen(true, routes)
          lastRead = { only: routes, version: hp.getProviderSeq(), at: Date.now() }
        } else lastRead = undefined
      } catch { /* Retry discovery on a subsequent poll. */ }
    })
    discovery.unref?.()
  }
  scheduleDiscovery(undefined, true)
  const bootProfiles = setImmediate(() => { hp.completeQuietly() })
  bootProfiles.unref?.()
  ctx.on('settings/document-updated', ns => { if (String(ns) === PROVIDERS_NS && !hp.hasProfilesRead()) hp.completeQuietly() })

  const warm = createKeepWarmConfig(root, dshPath('state', V2_STATE_DIR_NAME))
  const current = () => !end.signal.aborted && ctx.get(SUBSCRIPTIONS_SERVICE) === access
  const gateway = createSmartFlashOwner({
    root, lines, registry, store, current, endSignal: end.signal,
    profileOf: hp.profileOf, otherModels: hp.otherModels, getProviderSeq: hp.getProviderSeq, locale: () => hostLocale.get(), usage: tools => savings.view(tools).savings?.tools,
    keepWarm: () => sessionWarmer.status().on, keepWarmOffEpoch: () => warm.readKeepWarmState().offEpoch, keepWarmFiles: [warm.keepWarmFile, warm.keepWarmOffFile], onWarmChange: () => hostChanged(), traceWarm: chat => runLog.request({ session: chat, who: 'tool', aux: true, warm: true }),
    readSight: (model, signal) => hp.needsWindows(model) ? hp.ensureWindows(signal, model) : undefined,
    resolveCredential: ref => {
      if (updating()) throw Object.assign(Error('UPDATING'), { status: 429, code: 'RATE_LIMITED', reason: 'updating', retryAfterSec: 5 })
      return ctx.credentials.resolve(ref as Parameters<typeof ctx.credentials.resolve>[0])
    },
  })
  ctx.effect(() => () => {
    if (discovery) clearImmediate(discovery)
    clearImmediate(bootProfiles)
    end.abort()
    const stopped = gateway.stop()
    active.clear(); acquiring.clear(); sessions.clearLastSessions()
    hp.dispose(); lines.dispose()
    return stopped
  }, 'smart-flash: stop subscription routing')
  const unavailable = () => Object.assign(Error(SUBSCRIPTIONS_UNAVAILABLE), { code: SUBSCRIPTIONS_UNAVAILABLE })
  const requireCurrent = () => { if (!current()) throw unavailable() }
  ctx.on('session/disposed', s => sessions.onSessionDisposed(s))
  ctx.effect(() => () => sessions.clearDispatchObservers(), 'smart-flash: release dispatch observers')
  ctx.effect(() => { const stop = lines.onWait((id, wait) => sessions.notifyWait(id, wait)); return () => { stop(); sessions.clearWaitObservers() } }, 'smart-flash: release wait observers')

  const { isAllowedRoute, canPick, isAllowedLease } = createRouteChecks(registry, lines)

  const findPendingLease = (provider: string, model: string, id: string, purpose?: string): ActiveLease | undefined => {
    if (purpose !== undefined && (typeof purpose !== 'string' || !purpose)) return undefined
    for (const { lease } of active.get(purpose === undefined ? id : `${id}${AUX_LANE}`) ?? []) if (lease.receipt().state === 'pending' && lease.provider === provider && lease.model === model) return lease
    return undefined
  }
  const modelOf = (id: string): string | undefined => {
    if (!id) return undefined
    const sel = ctx.get('agents')?.get(SessionId(id))?.model.current()
    return sel?.provider === LIVE_PROVIDER && sel.model !== LIVE_MODEL ? sel.model : undefined
  }
  let hostVersion = 0
  const hostChanged = () => { hostVersion++ }
  const hostLocale = createHostLocale(ctx as unknown as LocaleHostLike, () => {
    ctx.emit('llm/models-updated', LIVE_PROVIDER)
    hostChanged()
  }, savedLocale)
  ctx.effect(() => () => hostLocale.dispose(), 'smart-flash: stop locale watcher')
  let previous: { revision: number; fields: Partial<LiveView> } | undefined
  const host = ctx[Symbol.for('cordis.root') as typeof Context.root]
  const defaults = createDefaultModel({
    file: join(root, 'default-model.json'), host: host as unknown as DefaultModelHost, live: LIVE_PROVIDER, signal: end.signal,
    subscription: hp.canRestoreDefault, verifyRestore: hp.verifyRestoreDefault,
  })
  const defaultModelFields = () => { const value = defaultModel(); return { ...value ? { defaultModel: value } : {}, ...defaults.fields(updates?.view()?.notice === 'installing') } }
  const diffFields = () => { const d = diffs.unread().filter(i => i.line !== ACCOUNT_PROVIDER || hp.loginPays()); return d.length ? { differences: d } : {} }
  const fullView = (id: string, model: string | undefined): LiveView => {
    const discovered = hp.syncDiscovery(), base = lines.view(id, model, sessions.earlierAccount)
    const compacts = projectCompaction(compaction.status(hp.windowValues(model ?? LIVE_MODEL), hp.outputCap(model ?? LIVE_MODEL)), model)
    const dropped = id ? leftOut(sessionOf(id), compacts, hp.subWindows(model ?? LIVE_MODEL), base) : undefined
    const fields = {
      ...hp.modelFields(model), providers: configuredProviders(providers, registry, hp.getAskFill()),
      discovered, keepAwake: keepAwake.status(), ...savings.view(gateway.tools()),
      compaction: compacts, ...dropped ? { leftOut: dropped } : {}, ...defaultModelFields(), ...diffFields(),
    }
    // Power, discovery and model/window reads can finish between RPCs without a command.
    if (previous?.revision === (base.revision ?? 0) + hostVersion && !isDeepStrictEqual(previous.fields, fields)) hostChanged()
    const keepWarm = gateway.addWarmth(sessionWarmer.status(id || undefined)), revision = (base.revision ?? 0) + hostVersion
    previous = { revision, fields }
    return { ...base, ...fields, revision, keepWarm }
  }

  const access: SmartFlashSubscriptions = {
    apiVersion: SUBSCRIPTIONS_API_VERSION,
    view: id => { requireCurrent(); hp.syncDiscovery(); syncSession(id); if (id) syncSubagentPick(id); lines.seen(false, undefined, modelOf(id)); return fullView(id, modelOf(id)) },
    pick: (id, pick, by) => {
      requireCurrent(); hp.syncDiscovery(); syncSession(id)
      if (pick !== 'auto' && !canPick(pick)) throw Error(localizeHostText('只能选自动、订阅线路或已开启的官方余额', hostLocale.get()))
      lines.pick(id, pick, by === 't3' || by === 'user' ? by : undefined)
      runLog.command('pick', pick, id, by)
    },
    owns: (provider, model, id, purpose) => { if (!current()) return false; const l = findPendingLease(provider, model, id, purpose); return l !== undefined && isAllowedLease(l) },
    leaseBilling: (provider, model, id, purpose) => { if (!current()) return undefined; return leaseBillingOf(findPendingLease(provider, model, id, purpose)) },
    followPick: (id, parentSessionId) => { requireCurrent(); syncSession(id); lines.followPick(id, parentSessionId) },
    linesVersion: () => { requireCurrent(); return lines.pickVersion() + hp.getProviderSeq() },
    onLinesChanged(receive) { requireCurrent(); return lines.onLinesChanged(() => { if (current()) receive() }) },
    officialBalanceEnabled: () => { requireCurrent(); hp.syncDiscovery(); return lines.isOfficialEnabled() },
    refresh: () => { requireCurrent(); hp.syncDiscovery(); lines.seen(true, workRoutes()) },
    project: id => {
      requireCurrent(); syncSession(id)
      if (id) syncSubagentPick(id)
      const only = workRoutes()
      scheduleDiscovery(only)
      return dispatches.project(sessionOf(id), withSnapshot(() => lines.view(id)), lines.waiting(id), only)
    },
    observeDispatch(id, receive, opts) { requireCurrent(); return sessions.observeDispatch(id, receive, opts) },
    // INV-04.3: observeWait is read-only telemetry and NEVER clears, overrides, or bypasses subscriptionOnly.
    observeWait(id, receive) { requireCurrent(); return sessions.observeWait(id, receive) },
  }
  const mainBusy = (id: string, cur?: object): boolean => {
    for (const entry of active.get(id) ?? []) {
      if (entry.lease.receipt().state !== 'pending') continue
      if (cur !== undefined && entry.disposed && entry.session !== cur) continue
      return true
    }
    return false
  }

  const routes: LiveRouting = {
    async acquire(id, signal, required, purpose, opts) {
      requireCurrent()
      // Before a seat is taken: this copy is about to be unloaded, which would cut the answer off.
      if (updating()) throw tell(Object.assign(Error(UPDATING[hostLocale.get()]), { code: 'SMART_FLASH_UPDATING' }), { own: [UPDATING[hostLocale.get()], ''] })
      hp.syncDiscovery(); syncSession(id); syncSubagentPick(id)
      if (signal.aborted) signal.throwIfAborted()
      const callerSession = sessionOf(id)
      if (purpose === undefined && mainBusy(id, callerSession)) throw ourError('SMART_FLASH_LIVE_BUSY')
      if (purpose === undefined) sessionWarmer.pause(id)
      const warming = purpose === 'cache-warm'
      const awakeHold = warming ? { end() {} } : keepAwake.begin()
      let subscriptionOnly = opts?.subscriptionOnly === true
      let trace: ReturnType<typeof runLog.request> | undefined
      let lease: ActiveLease
      acquiring.set(id, (acquiring.get(id) ?? 0) + 1)
      const endAcquire = () => { const left = (acquiring.get(id) ?? 1) - 1; if (left > 0) acquiring.set(id, left); else acquiring.delete(id) }
      try {
        const ephemeral = isEphemeralAuxSessionId(id), t3 = isT3Session(id), only = t3 ? workRoutes() : undefined
        trace = runLog.request({
          session: id, aux: purpose !== undefined, warm: warming, hops: opts?.avoidEndpoints?.length ?? 0,
          ...opts?.model ? { model: opts.model } : {}, who: t3 ? 't3' : ephemeral || isBackgroundSession(id, callerSession?.header) ? 'bg' : 'user',
        })
        // INV-04.3: aux, T3/subscriptionOnly sessions (regardless of observeWait), and non-Flash models stay subscription-only.
        subscriptionOnly = purpose !== undefined || ephemeral || t3 || opts?.subscriptionOnly === true || opts?.allowOfficialFallback === false || opts?.model !== undefined
        await hp.ensureWindows(signal, opts?.model)
        if (signal.aborted) signal.throwIfAborted()
        const owner = sessionOf(id), background = ephemeral || t3 || isBackgroundSession(id, owner?.header)
        const primary = !!owner && !background && purpose === undefined && owner.header?.origin !== 'subagent'
        const stop = AbortSignal.any([end.signal, signal])
        lease = await lines.acquire(id, stop, required, purpose, {
          ...opts, ...background ? { background: true } : {}, ...subscriptionOnly ? { subscriptionOnly: true } : {}, primary,
          ...only ? { workRoutes: only } : {},
        })
        try {
          trace.leased(lease)
          // Taking a seat invalidates the strict reading. An earlier small window only triggers
          // a fresh lookup. Admission still checks the current facts before paying.
          if (lease.billing === 'payg' && lines.isAuto(id, opts?.model) && hp.needsWindows(opts?.model)
            && [...(hp.subWindows(opts?.model)?.values() ?? [])].some(belowMinimum)) {
            await waitFor(hp.ensureWindows(stop, opts?.model), { signal: stop })
            stop.throwIfAborted()
          }
          requireCurrent()
          if (purpose === undefined && mainBusy(id, callerSession)) throw ourError('SMART_FLASH_LIVE_BUSY')
          if (!isAllowedLease(lease) || (subscriptionOnly && lease.billing !== 'subscription')) throw ourError('SUBSCRIPTION_ONLY')
        } catch (error) { lease.finish({ state: 'unsent' }); throw error }
      } catch (error) {
        endAcquire()
        if (!acquiring.has(id) && !active.has(id) && !active.has(`${id}${AUX_LANE}`)) lines.sweepSession(id)
        if (purpose === undefined && !mainBusy(id, callerSession)) sessionWarmer.resume(id)
        awakeHold.end(false); trace?.failed(error, signal.aborted); throw error
      }
      // Warm leases count toward active capacity, but never replace a session's title or summary.
      const session = warming ? undefined : callerSession ?? sessionOf(id), key = purpose === undefined ? id : `${id}${AUX_LANE}`
      const held = active.get(key) ?? new Set<ActiveEntry>(); active.set(key, held)
      const entry: ActiveEntry = { lease, ...session ? { session } : {}, ...session && sessions.isDisposed(session) ? { disposed: true } : {} }
      held.add(entry)
      endAcquire()
      let done = false
      const release = () => {
        if (done) return; done = true; awakeHold.end(false); held.delete(entry)
        if (!held.size && active.get(key) === held) active.delete(key)
        if (purpose === undefined && !mainBusy(id, sessionOf(id))) sessionWarmer.resume(id)
      }
      return {
        ...lease,
        get billing() { return lease.billing },
        ...lines.needsKeyCheck(lease.route) && { verifyPlanKey: bind => lines.verifyPlanKey(lease.endpointId, bind) },
        admit: () => {
          if (!current() || !isAllowedLease(lease) || (subscriptionOnly && lease.billing !== 'subscription') || !lease.admit()) {
            release(); lease.finish({ state: 'unsent' }); trace.admitted(false); return false
          }
          trace.admitted(true)
          if (session !== undefined) dispatches.admitted(session, lease, purpose)
          if (purpose === undefined) sessions.notifyDispatch(id, lease.route, lease.endpointId)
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

  const subscriptionAccounts = (fresh: boolean, endpoints: readonly (typeof bindings)[number][] = lines.endpointPlan().endpoints) => {
    const rows = warmProfiles(fresh)
    return endpoints.flatMap(ep => {
      if (lines.billingOf(ep.route) !== 'subscription' && !registry.get(ep.route)?.catalog?.overageConsent) return []
      const provider = actualRef(ep, registry), profile = provider && rows?.get(provider)
      return provider && profile ? [{ id: ep.id, provider, route: ep.route, enabled: ep.enabled, ...profile }] : []
    })
  }
  lines.trackBindings(endpoints => subscriptionAccounts(false, endpoints))
  const sessionWarmer = new SessionWarmer({
    ctx, registry, onChange: hostChanged, sharedSwitch: warm,
    accounts: fresh => subscriptionAccounts(fresh),
    quotaOf: (sid, endpointId, model) => {
      const viewModel = model === undefined ? modelOf(sid) : model === LIVE_MODEL ? undefined : model
      const view = lines.view(sid, viewModel), ep = view.endpoints.find(e => e.id === endpointId)
      const meter = view.accounts.find(a => a.group === ep?.group)?.meter
      return { spent: ep?.status?.kind === 'quota' || ep?.status?.kind === 'floor', meter }
    },
    acquire: (sid, sig, req, purpose, opts) => routes.acquire(sid, sig, req, purpose, opts),
    options: { minPayloadChars: 3_000, ...options.sessionWarmer },
  })
  bindDshLifecycle(ctx, { end, hp, lines, sessionWarmer })
  ctx.effect(() => () => sessionWarmer.dispose(), 'smart-flash: stop session cache warmer')
  ctx.on('credentials/reference-updated', ref => sessionWarmer.accountsChanged(String(ref)))
  ctx.on('settings/document-updated', ns => { if (String(ns) === DEFAULT_MODEL_NS) defaults.note(); sessionWarmer.accountsChanged(); lines.accountsChanged() })
  ctx.on('llm/adapters-updated', () => sessionWarmer.accountsChanged())
  // Archiving a whole workspace says this once per chat. A deleted chat is disposed, which already forgets it.
  ctx.on('workspace/session-archived' as never, (({ sessionId }: { sessionId: unknown }) => sessionWarmer.forget(String(sessionId))) as never)

  // Without HMR the running copy stays until DSH restarts, so nothing needs holding back.
  const updating = () => ctx.get('hmr' as never) !== undefined && updates?.installing() === true
  standIn.clear()
  installLiveAdapter(ctx, routes, registry, {
    messagesGate, paidSteps: paidSteps(root),
    locale: () => hostLocale.get(),
    accountMeter: (route, endpointId) => lines.accountMeter(route, endpointId),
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
      if (purpose === undefined) sessions.notifyFailure(id, code)
    },
    noteDifference: noteDiff, watched: id => !isT3Session(id) && !isBackgroundSession(id, sessionOf(id)?.header),
    copiedFrom: sessions.copiedFrom,
    reachable: id => lines.reach(id),
    ...(options.firstTokenTimeoutMs !== undefined ? { firstTokenTimeoutMs: options.firstTokenTimeoutMs } : {}),
    ...(options.streamStallTimeoutMs !== undefined ? { streamStallTimeoutMs: options.streamStallTimeoutMs } : {}),
  })

  ctx.provide(SUBSCRIPTIONS_SERVICE, access)
  let outside: NonNullable<Parameters<typeof createUpdates>[0]['outside']> = run => run()
  const updates = typeof __HB_VERSION__ === 'string' ? createUpdates({
    root, version: buildVersion, signal: end.signal, changed: hostChanged, ended: () => stand?.ended(),
    leaving: () => defaults.leave()?.(), stayed: () => void defaults.back(true), outside: run => outside(run),
    manager: () => ctx.get('pluginManager' as never) as UpdateManager | undefined,
    busy: () => {
      if (!current() || active.size || acquiring.size || gateway.busy()) return true
      const agents = ctx.get('agents')
      return !agents || agents.list().some((agent: { status: string; inbox: { nextTurn: readonly unknown[]; nextStep: readonly unknown[] } }) => agent.status === 'running' ||
        agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0)
    },
  }) : undefined
  // DSH says this after each change to its plugins, also the one that has just enabled this one.
  ctx.on('plugin-manager/operation' as never, (({ phase }: { phase: string }) => {
    if (phase === 'started') return
    outside = AsyncLocalStorage.snapshot()
    void updates?.tick()
    void defaults.back(true)
  }) as never)
  defaults.fields()
  let stand: ReturnType<typeof standIn> | undefined
  ctx.effect(() => () => {
    if (!updating()) return defaults.left()
    // This context is on its way out, so the root one holds the place.
    const models = hp.otherModels(), lang = hostLocale.get()
    stand = standIn(lang, stream => host.llm.registerAdapter([LIVE_PROVIDER],
      Object.assign(new LiveFlashAdapter(undefined, { otherModels: () => models }, undefined, () => lang), { stream: stream as LiveFlashAdapter['stream'] })), buildVersion)
  }, 'smart-flash: answer until the updated copy loads')
  registerRemote(ctx, createRemoteHandler({
    owner: gateway, updates,
    ctx, root, store, registry, lines, providers, account, officialLocks, keepAwake, sessionWarmer: { setEnabled(on) { sessionWarmer.setEnabled(on); gateway.warmSwitched() } }, diffs, dispatches,
    quotaFetch: options.quotaFetch, endSignal: end.signal, runtimeVersion: typeof __HB_VERSION__ === 'string' ? __HB_VERSION__ : undefined,
    record, sessionOf, isSubagentSession, syncSubagentPick, isAllowedRoute, canPick, modelOf, fullView, hostChanged, saveKeepWarm(on) { warm.saveKeepWarm(on); if (!on) sessionWarmer.savedOff() },
    syncDiscovery: hp.syncDiscovery, references: hp.references, invalidateDiscovery: () => { hp.invalidateDiscovery(); sessionWarmer.accountsChanged() }, readGoModels: hp.readGoModels,
    askOllama: hp.askOllama, modelRows: hp.modelRows, setModelTicked: hp.setModelTicked, needsWindows: hp.needsWindows,
    ensureWindows: hp.ensureWindows, hasAskFill: pid => hp.getAskFill().has(pid),
    completeProfiles: hp.completeProfiles,
    logCommand: (cmdName, val, sid, by) => { runLog.command(cmdName, val, sid, by) },
  }, compaction))

  // INV-09c: taking the plugin down changes no setting. A write then waits on a host that is itself going down (5 s, until DSH ends itself), and is refused while the plugin is switched off.
  record('ready')
  ctx.effect(() => () => record('closed'), 'smart-flash: report unload')
}
