import { lstatSync, unwatchFile, watchFile } from 'node:fs'
import { join } from 'node:path'
import type { LiveKeepWarm, ToolUsage } from './contracts.ts'
import type { GatewayErrorCode, GatewayPhase, GatewayStatus } from './gateway-contract.ts'
import { openClientCapsStore, type ClientCapsStore } from './gateway-client-caps-store.mjs'
import { stampOf } from './files.ts'
import { createGatewayEngine, homeTtlMs, type EngineDeps } from './gateway-engine.ts'
import { createConnections, type ConnectionOptions } from './gateway-connect.ts'
import { openGrants, parseGatewayCommand, savedTools, type GatewayGrants } from './gateway-grants.ts'
import { createGatewayLeases, type GatewayLeases } from './gateway-leases.ts'
import { createGatewayRoutes, type GatewayRoutes, type RouteDeps } from './gateway-routes.ts'
import { digest, openGatewayState, readGatewayState, type Consent } from './gateway-state.ts'
import { createGatewayTelemetry, trackGatewayEngine, type GatewayTelemetry } from './gateway-telemetry.mjs'
import { addWarmth, noWarmth } from './gateway-warmer.ts'
import { createGateway as createGatewayServer, createFullGatewayOptions, type Gateway } from './harness/gateway-server.mjs'
import { gatewayRefusal, type GatewayRefusal } from './harness/error-hints.mjs'
import * as gemini from './harness/gemini-generate.mjs'
import * as chat from './harness/openai-chat.mjs'
import { isLockHeld } from './harness/pool-lock.mjs'
import { openPoolStore, type PoolStore } from './harness/pool-store.mjs'
import { ensurePrivateDirectory } from './posix-perms.mjs'
import { waitFor, TIMEOUT } from './wait-for.ts'

interface Peer { readonly principal: { readonly kind: string }; readonly signal: AbortSignal }
export interface SmartFlashOwner {
  command(raw: unknown, peer: Peer): Promise<unknown>
  busy(): boolean
  /** The tools that hold a token, also while the gateway is off. */
  tools(): readonly string[]
  stop(): Promise<void>
  /** Adds connected-tool chats to desktop keep-warm status, yields a warm seat, or syncs switch changes. */
  addWarmth(desktop: LiveKeepWarm): LiveKeepWarm
  yieldWarm(): void
  warmSwitched(): void
}
export interface SmartFlashOwnerDeps extends RouteDeps, EngineDeps {
  root: string
  endSignal: AbortSignal
  port?: number
  connection?: ConnectionOptions
  /** The language of the DSH window. */
  locale?(): 'zh' | 'en'
  keepWarmFiles?: readonly string[]
  usage?(tools: readonly string[]): readonly ToolUsage[] | undefined
}

// Lines accepts a new reading after 50 s, so every meter is replaced within 80 s of its 120 s validity.
const REFRESH_MS = 30_000, BOOT_RETRY_MS = 30_000
// Nobody has used the gateway for this long: no quota is read until somebody does. A conversation keeps its account until
// just before, so the first account to answer again never takes one over.
const REST_AFTER_MS = homeTtlMs + 2 * REFRESH_MS

export function createSmartFlashOwner(d: SmartFlashOwnerDeps): SmartFlashOwner {
  const dir = join(d.root, 'gateway'), connections = createConnections(dir, d.connection)
  let phase: GatewayPhase = 'off', errorCode: GatewayErrorCode | undefined, stopError: GatewayErrorCode | undefined
  let revision = 0, switchSeq = 0, usedAt = 0, lastTick = 0
  let consentSeq = 0
  let generation: AbortController | undefined, timer: ReturnType<typeof setInterval> | undefined
  let gateway: Gateway | undefined, opening: Promise<Gateway> | undefined, stopping: Promise<void> | undefined
  let pool: PoolStore | undefined, grants: GatewayGrants | undefined, routes: GatewayRoutes | undefined
  let leases: GatewayLeases | undefined, engine: ReturnType<typeof createGatewayEngine> | undefined
  let unwatch: (() => void) | undefined
  let capStore: ClientCapsStore | undefined, rejectedCaps = 0
  let telemetry: GatewayTelemetry | undefined, filed: { stamp: string; tools: readonly string[] } | undefined
  const warmth = noWarmth()
  let cleanupVerified: (() => boolean) | undefined
  /** Immediate and late drain share one rule: unsaved writes or store faults keep the error phase. */
  function settleStop() {
    errorCode = stopError ?? (state.unsaved ? 'STORE_ERROR' : cleanupVerified ? 'DRAIN_TIMEOUT' : undefined)
    phase = errorCode ? 'error' : 'off'
  }
  const state = openGatewayState(dir, () => {
    if (state.unsaved !== undefined || phase !== 'error' || errorCode !== 'STORE_ERROR' || state.reopens) return
    settleStop()
  })
  const current = () => !d.endSignal.aborted && d.current()
  const running = () => phase === 'running' && current()
  const resting = () => Date.now() - usedAt >= REST_AFTER_MS
  /** A request can beat the first timer tick after sleep, even if the gateway never went to rest. */
  function use() {
    const refresh = resting() || Date.now() - Math.max(usedAt, lastTick) > REFRESH_MS
    usedAt = Date.now()
    if (refresh && running()) routes!.refresh(generation!.signal)
  }
  const tools = () => grants?.list().map(c => c.harnessId) ?? ((s => (filed?.stamp === s ? filed : filed = { stamp: s, tools: [...savedTools(dir).values()] }).tools)(stampOf(join(dir, 'clients.json'))))
  function status(): GatewayStatus {
    let held = 0, active = 0, uncertain = 0
    const usage = d.usage?.(tools())
    try {
      if (leases) ({ held, active, uncertain } = leases.snapshot())
    } catch (error) { if ((error as NodeJS.ErrnoException)?.code !== 'SQLITE_BUSY') storeFailed() }
    const view = running() ? routes!.view() : { models: [] }
    const error = errorCode ?? (phase === 'running' && !view.models.length ? 'NO_ELIGIBLE_MODEL' : undefined)
    return { revision: ++revision, enabled: phase === 'running' || phase === 'starting', phase,
      allowMeteredPools: running() && !!routes?.metered,
      ...view, ...(gateway && { port: gateway.port }), clients: grants ? connections.list(grants) : [], activeClients: engine?.clients() ?? 0,
      leases: { held, active, uncertain },
      ...(capStore && (capStore.unreadable || rejectedCaps) && { capStore: { unreadable: capStore.unreadable, rejected: rejectedCaps, ...capStore.unsupported && { unsupported: true } } }),
      ...(phase === 'error' && state.reopens && { reopens: true }), ...(state.unsaved && { unsaved: state.unsaved }),
      ...(telemetry && { telemetry: telemetry.snapshot() }), ...(usage && { usage }), ...(error && { errorCode: error }) }
  }

  /** What a tool prints when it is turned away. Only the reason, a time and the model of its grant ever get out. */
  function explain(clientId: string, model: string | undefined, status: number, error?: unknown) {
    const lang = d.locale?.(), { code, reason, at, guess } = Object(error) as { code?: string; reason?: string; at?: number; guess?: boolean }
    // The card in DSH repeats this sentence, so it is told the same reason and time.
    const say = (why: GatewayRefusal, about: { model?: string | undefined; at?: number | undefined; guess?: boolean | undefined } = {}) => {
      telemetry?.refuse(clientId, { reason: why, ...(about.at !== undefined && { at: about.at }), ...(about.guess && { guess: true }) })
      return gatewayRefusal(why, { lang, ...about })
    }
    if (reason === 'search' || reason === 'format') return gatewayRefusal(reason, { lang })
    if (status === 413) return gatewayRefusal('large', { lang })
    if (reason === 'crowded') return gatewayRefusal('crowded', { lang })
    if (!running()) return say(phase === 'starting' ? 'moment' : 'closing')
    if (status === 403) {
      const granted = grants!.get(clientId)?.model
      return say(granted === model ? 'wire' : 'model', { model: granted })
    }
    if (status === 429 && reason !== undefined) {
      return say(reason === 'limits' || reason === 'next' || reason === 'updating' ? reason : 'cap', { at, guess })
    }
    if (code === 'LOCAL_SEATS_BUSY') return say('full')
    const now = routes!.outlook(clientId, leases!.rest)
    return say(now.why ?? (now.at! > Date.now() ? 'limits' : 'moment'), { at: now.at, guess: now.guess })
  }

  /** Do not stay `running` while refusing every request. The error phase lets the user retry. */
  function storeFailed() {
    errorCode = 'STORE_ERROR'
    if (!state.unsaved) stopError = 'STORE_ERROR'
    void stop()
  }

  // The other DSH cannot own this socket, but its OFF takes effect here too, including during a send or consent check.
  // A backup or virus scan may hold the file for a moment. That alone must not cut off every connected tool.
  let unread: number | undefined
  function stillOn() {
    try {
      const saved = readGatewayState(dir)
      unread = undefined
      if (saved.enabled) {
        if (routes?.retain(saved.consent)) {
          engine?.interrupt(routes.granted)
          d.lines.checkLinesChanged()
        }
        return true
      }
      void stop()
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === undefined) { storeFailed(); return false }
      unread ??= Date.now()
      if (Date.now() - unread < 5_000) {
        setTimeout(() => { if (unread !== undefined && running()) stillOn() }, 1_000).unref()
        return true
      }
      storeFailed()
    }
    return false
  }

  function stop(): Promise<void> {
    clearImmediate(bootTask)
    if (stopping) return stopping
    phase = 'stopping'
    const until = Date.now() + 800, left = () => Math.max(1, until - Date.now())
    clearInterval(timer)
    unwatch?.()
    leases?.stopping(until)
    let listener = gateway, bindingDone = !opening || !!listener, drainTimedOut = false, active = true
    try { if (gateway) connections.cancelPending(gateway) } catch { stopError = 'STORE_ERROR' }
    const closing = gateway?.close({ timeoutMs: left() })
    generation?.abort()
    engine?.interrupt()
    engine?.caps.reset()
    grants?.issuer.close()
    let run: Promise<void> | undefined
    const finish = async () => {
      try {
        try {
          const drain = closing ?? opening?.then(late => {
            listener = late
            bindingDone = true
            return late.close({ timeoutMs: left() })
          }, () => { bindingDone = true; return undefined })
          if (drain) {
            const report = await waitFor(drain, { ms: left() })
            if (report === TIMEOUT || (typeof report !== 'symbol' && report && !report.settled)) drainTimedOut = true
          }
          if (leases && !await leases.drain()) stopError = 'STORE_ERROR'
        } catch { stopError = 'STORE_ERROR' }
        try { pool?.beginShutdown() } catch { stopError = 'STORE_ERROR' }
        try { pool?.close() } catch { stopError = 'STORE_ERROR' }
        if (drainTimedOut) {
          const db = pool, over = () => bindingDone && (!listener || listener.drained) && (!db || db.isClosed)
          // The computer may have slept through the time limit. What ends in the first turns after that did not take too long.
          for (let turn = 0; turn < 5 && !over(); turn++) await new Promise<void>(resolve => { setImmediate(resolve) })
          if (!over()) cleanupVerified = over
        }
      } finally {
        telemetry?.reset()
        generation = gateway = opening = engine = capStore = telemetry = routes = pool = grants = leases = unwatch = timer = filed = undefined
        settleStop()
        active = false
        if (run && stopping === run) stopping = undefined
      }
    }
    run = finish()
    if (active) stopping = run
    return run
  }
  /** What was still open after the time limit may have ended since. */
  function lateEnd() {
    if (!cleanupVerified?.()) return
    cleanupVerified = undefined
    settleStop()
  }
  function close() {
    clearTimeout(bootTimer)
    offPlan?.()
    offPlan = undefined
    const stopped = stop()
    state.close()
    return stopped
  }
  d.endSignal.addEventListener('abort', () => { void close() }, { once: true })

  // Account settings can be changed in either DSH. A window without the listener must still record its withdrawals.
  function planChanged() {
    if (!current() || d.store.unreadable || state.unsaved) return
    try {
      if (running()) {
        routes!.rows()
        if (running() && stillOn()) engine?.warmer.sweep()
        return
      }
      const { consent } = readGatewayState(dir)
      if (!consent) return
      const plan = d.store.read()
      if (d.store.unreadable || d.store.incomplete) return
      const enabled = new Set(plan.endpoints.filter(ep => ep.enabled && !ep.paidApproved).map(ep => digest(ep.id)))
      const kept = Object.entries(consent).filter(([id]) => enabled.has(id))
      if (kept.length !== Object.keys(consent).length) {
        state.save({ enabled: true, consent: kept.length ? Object.fromEntries(kept) : undefined }, true)
      }
    } catch { storeFailed() }
  }
  let offPlan: (() => void) | undefined = d.lines.onPlanChanged(planChanged)

  // The plugin and the owner RPCs are registered before any I/O, lock acquisition or socket bind.
  const lock = join(dir, 'pool.sqlite.lock')
  let bootTimer: ReturnType<typeof setTimeout> | undefined, bootDelay = 500
  const bootTask = setImmediate(boot)
  bootTask.unref()

  /** Opens what was open last time. A port or lock still taken by a DSH on its way out is tried again until the user acts. */
  function boot() {
    if (switchSeq || !current()) return
    const again = () => {
      if (switchSeq || !current() || phase !== 'error' || (errorCode !== 'PORT_IN_USE' && errorCode !== 'OWNER_LOCKED')) return
      bootTimer = setTimeout(boot, bootDelay = Math.min(BOOT_RETRY_MS, bootDelay * 2))
      bootTimer.unref()
    }
    try {
      const saved = readGatewayState(dir)
      if (!saved.enabled) {
        // The other DSH turned it off in the meantime.
        if (phase === 'error') { phase = 'off'; errorCode = stopError = undefined }
      } else if (errorCode === 'OWNER_LOCKED' && isLockHeld(lock)) again()
      else void start(d.endSignal, saved.consent ?? {}).then(again)
    } catch { phase = 'error'; errorCode = stopError = 'STORE_ERROR' }
  }

  async function start(caller: AbortSignal, savedConsent?: Consent) {
    if (phase === 'running' || phase === 'starting' || phase === 'stopping') return
    offPlan ??= d.lines.onPlanChanged(planChanged)
    stopping = undefined
    phase = 'starting'
    lastTick = usedAt = Date.now()
    errorCode = stopError = undefined
    const life = generation = new AbortController(), { signal } = life
    const abort = () => { if (generation === life) void stop() }
    caller.addEventListener('abort', abort, { once: true })
    try {
      ensurePrivateDirectory(dir)
      if (!lstatSync(dir).isDirectory()) throw Error('STORE_ERROR')
      if (!savedConsent) readGatewayState(dir)
      pool = openPoolStore(join(dir, 'pool.sqlite'), { busyTimeoutMs: 0 })
      if (pool.startedByOlder) {
        // Whoever goes back to an older version and turns the gateway off there must find it off here.
        state.save({ enabled: false })
        if (savedConsent) return await stop()
      }
      const boot = pool.bootOwner(Date.now())
      if ('ok' in boot) { stopError = errorCode = 'OWNER_LOCKED'; return await stop() }
      grants = openGrants(dir)
      connections.restore(grants)
      let stale = !savedConsent
      const paths = routes = createGatewayRoutes(d, grants, () => {
        // An account check may end after OFF. It must not write ON over it.
        if (generation !== life || !running()) { stale = true; return }
        engine?.interrupt(paths.granted)
        d.lines.checkLinesChanged()
        try { state.save({ enabled: true, consent: paths.consent() }, true) } catch { storeFailed() }
      }, savedConsent, stillOn)
      const ledger = leases = createGatewayLeases(pool, boot.epoch, d.lines, paths,
        () => { if (generation === life) storeFailed() }, id => grants?.get(id)?.harnessId)
      ledger.sync()
      const store = capStore = openClientCapsStore(d.root)
      engine = createGatewayEngine(d, paths, ledger, signal,
        () => generation === life && running() && !errorCode, id => gateway?.cancelRequest(id),
        id => store.capFor(id) ?? store.capFor(grants?.get(id)?.harnessId ?? ''), warmth)
      rejectedCaps = store.hydrate(engine.caps).length
      telemetry = createGatewayTelemetry()
      const codecs = { ...createFullGatewayOptions().codecs, gemini, chat: { ...chat,
        createChatStreamEncoder: (opts: chat.ChatEncodeOptions) => chat.createChatStreamEncoder({ ...opts, liveReasoning: true }),
      } }
      const { run } = engine.engine
      opening = createGatewayServer(trackGatewayEngine({ run: (...turn) => { use(); return run(...turn) } }, telemetry), createFullGatewayOptions(codecs, {
        port: d.port ?? 18432, listModels: client => { use(); return paths.listModels(client) }, allows: paths.allows, issuer: grants.issuer,
        history: engine.history, signal, harnessFor: id => grants?.get(id)?.harnessId, explain,
        onDenied: (id, wire, status, errorCode) => telemetry?.track(id, wire)({ ok: false, status, errorCode }),
        onInvalidate: id => { engine?.warmer.forget(id) },
      }))
      const bound = await opening
      if (signal.aborted || generation !== life) return
      gateway = bound
      const here = () => !signal.aborted && generation === life && !caller.aborted && current()
      const sees = (id: string) => paths.rows().some(r => r.id === id && r.sees)
      const look = () => Promise.all([...new Set(paths.rows().map(r => r.model))].map(m => d.readSight?.(m, signal)?.catch(() => {})))
      await waitFor(look(), { signal, ms: 2000 })
      await connections.refresh(grants, here, sees)
      if (signal.aborted || generation !== life) return
      if (caller.aborted || !current()) return await stop()
      if (savedConsent && !stillOn()) return await stopping
      if (stale) state.save({ enabled: true, consent: paths.consent() }, !!savedConsent)
      phase = 'running'
      const restore = () => paths.restore(() => {
        if (!signal.aborted) d.lines.checkLinesChanged()
      }).catch(() => { if (!signal.aborted) storeFailed() })
      const write = (action: () => void) => {
        try { action() } catch (error) {
          // The next reservation refreshes caps again. An in-flight settlement owns its own bounded busy retry.
          if ((error as NodeJS.ErrnoException)?.code !== 'SQLITE_BUSY') storeFailed()
        }
      }
      const sync = () => {
        if (!running() || signal.aborted) return
        void restore()
        // At the start DSH may not have read its models yet. The settings of the tools follow as soon as it has.
        void look().then(() => {
          const late = here() && running() ? connections.blind(grants!, sees) : undefined
          if (late?.size) return connections.refresh(grants!, here, sees, late)
        }).catch(() => {})
        if (gateway?.busy) usedAt = Date.now()
        if (!resting()) paths.refresh(signal)
        write(() => ledger.sync())
        engine?.warmer.syncSwitch()
        if (d.keepWarm?.() !== false) engine?.warmer.sweep()
      }
      const file = join(dir, 'state.json'), warmFiles = d.keepWarmFiles ?? []
      const check = () => { if (running() && !signal.aborted) stillOn() }
      const checkWarm = () => { if (running() && !signal.aborted) engine?.warmer.syncSwitch() }
      const offLines = d.lines.onLinesChanged(sync)
      unwatch = () => { offLines(); unwatchFile(file, check); for (const f of warmFiles) unwatchFile(f, checkWarm) }
      watchFile(file, { persistent: false, interval: 1_000 }, check)
      for (const f of warmFiles) watchFile(f, { persistent: false, interval: 250 }, checkWarm)
      void restore()
      paths.refresh(signal)
      timer = setInterval(() => {
        lastTick = Date.now()
        sync()
        if (running()) write(() => pool?.pruneFinished(Date.now()))
      }, REFRESH_MS)
      timer.unref()
    } catch (error) {
      if (signal.aborted || generation !== life) return
      const { code, syscall } = (error??{}) as NodeJS.ErrnoException
      const portUnavailable = code === 'EADDRINUSE' || (code === 'EACCES' && syscall === 'listen')
      // Two DSH that start together meet at the ledger. Nothing is broken then, so it is tried again like a lock.
      errorCode = portUnavailable ? 'PORT_IN_USE' : code === 'SQLITE_BUSY' ? 'OWNER_LOCKED' : 'STORE_ERROR'
      if (errorCode !== 'STORE_ERROR' || !state.unsaved) stopError = errorCode
      await stop()
    } finally { caller.removeEventListener('abort', abort) }
  }

  async function command(raw: unknown, peer: Peer) {
    const check = () => {
      if (!current() || peer?.principal?.kind !== 'owner' || !peer.signal || peer.signal.aborted) throw Error('LOCAL_OWNER_REQUIRED')
    }
    check()
    const cmd = parseGatewayCommand(raw)
    if (cmd.kind === 'gatewayStatus') {
      lateEnd()
      if (running() && !stillOn()) await stopping
      use()
      return status()
    }
    if (cmd.kind === 'setGatewayEnabled') {
      const sequence = ++switchSeq
      let saved = true
      // OFF goes to disk before anything else, whatever is wrong. Everything below may wait, fail or return early.
      if (!cmd.enabled) try { state.save({ enabled: false }) } catch { saved = false }
      if (cmd.enabled && phase === 'stopping') {
        await stopping
        check()
        if (sequence !== switchSeq) return status()
      }
      lateEnd()
      if (cleanupVerified) {
        if (!cmd.enabled) {
          if (!saved && !state.unsaved) stopError = 'STORE_ERROR'
          settleStop()
        }
        return status()
      }
      if (cmd.enabled) { use(); await start(peer.signal) }
      else {
        if (!stopping) stopError = saved || state.unsaved ? undefined : 'STORE_ERROR'
        else if (!saved && !state.unsaved) stopError = 'STORE_ERROR'
        else if (stopError === 'PORT_IN_USE' || stopError === 'OWNER_LOCKED') stopError = undefined
        await stop()
        check()
        if (sequence !== switchSeq) return status()
      }
      check()
      return status()
    }
    if (!running() || !gateway || !grants || !routes) throw Error('GATEWAY_OFF')
    if (cmd.kind === 'setGatewayMeteredPools') {
      const sequence = ++consentSeq, paths = routes
      if (!cmd.allow) paths.revokeMetered()
      else {
        const accept = await paths.confirm(cmd.accounts)
        check()
        if (stopping) await stopping
        if (sequence !== consentSeq || !running() || paths !== routes || !stillOn()) return status()
        try { accept(consent => state.save({ enabled: true, consent })) }
        catch { storeFailed(); await stopping; return status() }
        usedAt = Date.now()
        paths.refresh(generation!.signal)
      }
      if (running()) {
        try { leases!.sync() } catch (error) {
          // Safe to skip while busy: every reservation and send syncs and checks the account again.
          if ((error as NodeJS.ErrnoException)?.code !== 'SQLITE_BUSY') { stopError = errorCode = 'STORE_ERROR'; await stop() }
        }
      }
      if (stopping) await stopping
      return status()
    }
    if (cmd.kind === 'gatewayPreview' || cmd.kind === 'gatewayConnect' || cmd.kind === 'gatewayCreateClient') use()
    const server = gateway, liveGrants = grants, paths = routes
    const active = () => running() && server === gateway && !peer.signal.aborted
    const revoke = (clientId: string) => {
      try {
        if (server.revokeToken(clientId)) {
          engine?.caps.clearClient(clientId)
          telemetry?.removeClient(clientId)
          engine?.warmer.forget(clientId)
          // Re-read before editing so revoking a grant preserves changes made by the CLI.
          try { openClientCapsStore(d.root, { waitMs: 150 }).clearClient(clientId) }
          catch { /* A stale cap cannot authorize a request. */ }
        }
        return !liveGrants.get(clientId)
      } catch { storeFailed(); return false }
    }
    if (cmd.kind === 'gatewayTools') return connections.tools()
    if (cmd.kind === 'gatewayPreview') return connections.preview(cmd, gateway.port, routes.view().models, grants)
    if (cmd.kind === 'gatewayConnect') return connections.connect(cmd.ticket, server, liveGrants, () => paths.view().models, active, revoke)
    if (cmd.kind === 'gatewayCreateClient') {
      if (!routes.view().models.some(m => m.id === cmd.model && m.wires.includes(cmd.wire))) throw Error('NO_ELIGIBLE_MODEL')
      try { return grants.create(cmd, gateway.issueToken) } catch { throw Error('STORE_ERROR') }
    }
    const { clientId } = cmd
    const client = grants.get(clientId)
    if (cmd.kind === 'gatewayCheck' || cmd.kind === 'gatewayDisconnect') {
      if (!client || !connections.managed(clientId)) throw Error('INVALID_CLIENT')
      if (cmd.kind === 'gatewayCheck') return connections.check(client, grants, gateway.port)
      return connections.disconnect(client, revoke, true)
    }
    if (cmd.kind === 'gatewayRotateClient') {
      if (!client) throw Error('INVALID_CLIENT')
      if (connections.managed(clientId)) return connections.rotate(client, gateway, grants, revoke)
      try { return { clientId, token: gateway.issueToken(clientId) } } catch { throw Error('STORE_ERROR') }
    }
    if (client && connections.managed(clientId)) {
      const result = await connections.disconnect(client, revoke, false)
      if (!result.ok) return result
    } else if (!revoke(clientId)) await stop()
    return status()
  }
  return {
    command, stop: close, tools,
    addWarmth: desktop => addWarmth(desktop, warmth),
    // The seat is given back on the spot, so not while Lines is still going through its queue.
    yieldWarm: () => { queueMicrotask(() => { engine?.warmer.yield() }) },
    warmSwitched: () => { engine?.warmer.syncSwitch() },
    busy: () => !!gateway?.busy || !!engine?.clients() || phase === 'starting' || phase === 'stopping',
  }
}
