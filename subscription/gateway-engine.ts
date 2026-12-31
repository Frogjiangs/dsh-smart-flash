import { createHmac, randomBytes } from 'node:crypto'
import { asObject } from './files.ts'
import type { Account } from './choose.ts'
import { createAccountAvoidance, isAvoidableStatus } from './gateway-avoidance.mjs'
import { chatEvents } from './gateway-events.ts'
import { createClientLimiter, type ClientCap } from './gateway-client-caps.mjs'
import { createGatewayHistory } from './gateway-history.ts'
import { createPictures, type Pictures } from './gateway-images.ts'
import type { GatewayLeases } from './gateway-leases.ts'
import { toChatRequest } from './gateway-request.ts'
import type { GatewayBinding, GatewayFit, GatewayRoutes } from './gateway-routes.ts'
import { describeModel, FLASH_PUBLIC } from './profiles/gateway-policy.ts'
import { stream, type GatewayTransport } from './gateway-transport.ts'
import { createGatewayWarmer, noWarmth, type GatewayWarmerDeps } from './gateway-warmer.ts'
import { checkModelControls } from './harness/model-controls.mjs'
import type { GatewayEngine, GatewayTurn } from './harness/gateway-server.mjs'
import type { Event, Usage } from './harness/harness-port.js'
import { isCommittingEvent } from './harness/precommit-buffer.mjs'
import type { Lines, Seat } from './lines.ts'
import { WAIT } from './lines-types.ts'
import { isValidCredentialForKind } from './profiles/catalog-0615.mjs'
import { waitFor } from './wait-for.ts'

export interface EngineDeps {
  lines: Lines
  resolveCredential(ref: string): Promise<{ value?: unknown } | null | undefined>
  transport?: GatewayTransport
  /** Reads which accounts have a model that takes pictures, if that is not known yet or may have changed. */
  readSight?(model: string | undefined, signal: AbortSignal): Promise<unknown> | undefined
  /** Whether the user wants idle chats kept warm. */
  keepWarm?(): boolean
  /** Monotonic off-counter from shared keep-warm config so brief OFF->ON invalidates prior chats. */
  keepWarmOffEpoch?(): number
  /** One line in the run log for a ping, and a fresh look at the panel. */
  traceWarm?: GatewayWarmerDeps['trace']
  onWarmChange?(): void
}

const unavailable = () => Object.assign(Error('UNAVAILABLE'), { status: 503 })
const busy = (more: object) => Object.assign(Error('BUSY'), { status: 429, retryAfterSec: 1, ...more })
// Measured: after 429s Pi gives up at the 4th try and Codex at the 6th, within 14 s. Codex, Claude Code, OpenCode and Pi all
// sit through 118 s without a byte. A busy desktop must not end their task.
const seatWaitMs = 120_000
/** How long a conversation keeps the account it last used. */
export const homeTtlMs = 30 * 60_000
/** Another look at an account whose seats the ledger still counts, although Lines has one free. */
const ledgerRetryMs = 1000
/** Longer than any quota reading may take. */
const meterWaitMs = 20_000
const expired = () => Object.assign(Error('DEADLINE_EXCEEDED'), { status: 504, code: 'DEADLINE_EXCEEDED' })
// Match send.ts without loading the DSH send path into the standalone gateway.
const firstOutputMs = 45_000, idleMs = 90_000
/** One request with pictures may be refused twice and still go out once more. */
const maxTries = 3
/** The connection failed. A stop of our own is an AbortError, and a refusal has a status. */
const networkFaults = new Set<unknown>(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'EPROTO', 'ETIMEDOUT', 'EHOSTUNREACH',
  'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'])

export function createGatewayEngine(deps: EngineDeps, routes: GatewayRoutes, leases: GatewayLeases, generation: AbortSignal,
  ready: () => boolean, cancelRequest: (id: string) => void, capFor?: (id: string) => ClientCap | undefined, warmth = noWarmth()) {
  const history = createGatewayHistory(routes.valid)
  const pictures = createPictures()
  const avoidance = createAccountAvoidance()
  const caps = createClientLimiter()
  const active = new Map<string, { scope: string; row: GatewayBinding; preempt(): void }>()
  const homes = new Map<string, { account: Account; expires: number }>()
  const secret = randomBytes(32)
  let seq = 0
  const nextSeat = () => 'ephemeral-aux:gateway:' + ++seq
  function settle(key: string, account: Account, expires: number) {
    homes.delete(key)
    homes.set(key, { account, expires })
    if (homes.size > 512) homes.delete(homes.keys().next().value!)
  }
  const warmer = createGatewayWarmer({ lines: deps.lines, resolveCredential: deps.resolveCredential, transport: deps.transport ?? stream,
    on: () => deps.keepWarm?.() === true, offEpoch: () => deps.keepWarmOffEpoch?.() ?? 0, ready, nextSeat, stats: warmth, trace: deps.traceWarm, onChange: deps.onWarmChange,
    onWarm: ({ affinity }, { ep, target }, forMs) =>
      settle(affinity.branch, { id: ep.id, provider: target.ref, model: target.model }, Date.now() + forMs) }, routes, leases, generation)
  /** Go refuses a request without its session header. A turn with no hint gets a token of its own. */
  function sessionToken({ session, affinity, requestId }: GatewayTurn) {
    const hint = affinity.key ? [affinity.kind, affinity.key] : ['request', requestId]
    return createHmac('sha256', secret).update(JSON.stringify([session.scope, ...hint])).digest('base64url')
  }
  /** Tools give up when told to wait for days, so while another account can answer they hear one second. */
  function askAgain(scope: string, fits: GatewayFit, key?: string) {
    const { why, at = 0, guess } = routes.outlook(scope, leases.rest, key, fits), wait = at - Date.now()
    if (why) return { retryAfterSec: 1 }
    return wait > 0 ? { retryAfterSec: Math.ceil(wait / 1000), reason: 'limits', at, guess } : { retryAfterSec: 1, reason: 'next' }
  }
  async function* run(turn: GatewayTurn, signal: AbortSignal): AsyncGenerator<Event> {
    const chat = warmer.begin(turn)
    try { return yield* answer(turn, signal, chat) } finally { chat.end() }
  }
  type Chat = ReturnType<typeof warmer.begin>
  async function* answer(turn: GatewayTurn, signal: AbortSignal, chat: Chat): AsyncGenerator<Event> {
    const images = pictures(turn)
    if (images) await waitFor(deps.readSight?.(turn.model === FLASH_PUBLIC ? undefined : turn.model, signal)?.catch(() => {}) ?? Promise.resolve(), { signal, ms: 2000 })
    for (let no = 1; ; no++) {
      if (no > 1) chat.waiting()
      let begun = false
      try {
        for await (const event of attempt(turn, signal, no, images, chat)) {
          // The first try has already opened the answer.
          if (no > 1 && event.kind === 'start') continue
          begun ||= isCommittingEvent(event)
          yield event
        }
        return
      } catch (error) {
        // A refused request was not answered. Without the picture it is another one, so this does not send anything twice (INV-04).
        // Never once an answer has begun, and never more often than this. The last time goes without any picture.
        if (begun || no === maxTries || signal.aborted || !images?.without(error, no === maxTries - 1)) throw error
      }
    }
  }
  async function* attempt(turn: GatewayTurn, signal: AbortSignal, no: number, images: Pictures | undefined, chat: Chat): AsyncGenerator<Event> {
    const { requestId, deadline, session: { scope } } = turn
    const since = Date.now(), until = Math.min(deadline, since + seatWaitMs)
    const key = turn.affinity?.branch
    const sessionId = nextSeat()
    const previous = turn.controls?.previousResponseId
    /** What this request asks for and this account cannot do. */
    const misfit = (r: Parameters<GatewayFit>[0]): unknown => {
      if (!turn.wire || !r.product) return
      try { checkModelControls(turn, describeModel(r.id ?? turn.model, [r], [turn.wire])) } catch (error) { return error }
    }
    const fits: GatewayFit = r => !misfit(r)
    // The account of this chat is there, but cannot do what this one request asks for. The chat stays with it.
    let visiting = false
    let seat: Seat | undefined, committed = false
    let row: ReturnType<GatewayRoutes['candidates']>[number] | undefined, lease: ReturnType<GatewayLeases['reserve']>
    const full = new Map<string, number>()
    const occupant = { get committed() { return committed }, preempt() { active.get(requestId)?.preempt() } }
    let prior: ReturnType<typeof history.previous>, rows: ReturnType<GatewayRoutes['candidates']>
    const change = async (wakeAt: number) => {
      const wake = Promise.withResolvers<void>()
      const unwatch = deps.lines.onLinesChanged(wake.resolve)
      try {
        await waitFor(wake.promise, { signal: AbortSignal.any([signal, generation]), ms: Math.max(1, wakeAt - Date.now()) })
      } finally { unwatch() }
    }
    for (;;) {
      if (signal.aborted || generation.aborted || !ready()) throw unavailable()
      const now = Date.now()
      if (now >= deadline) throw expired()
      if (now >= until) throw busy({ code: 'LOCAL_SEATS_BUSY' })
      prior = previous ? history.previous(turn, previous) : undefined
      const allRows = routes.candidates(turn).filter(r => !previous || prior?.key === r.key)
      rows = allRows.filter(fits)
      if (!rows.length) {
        const why = allRows.length ? misfit(allRows[0]!) : undefined
        // Only the account that knows the earlier answer may go on with it, so no other one is worth waiting for.
        if (!(previous && why) && now < since + meterWaitMs && routes.renewing(turn, undefined, fits)) { await change(since + meterWaitMs); continue }
        if (why) throw why
        if (previous) throw Object.assign(Error('INVALID_HISTORY'), { status: 400, code: 'UNSUPPORTED_PREVIOUS_RESPONSE_ID' })
        throw unavailable()
      }
      const saved = key ? homes.get(key) : undefined
      const home = saved && saved.expires > now ? saved.account : undefined
      // A warm chat should not move just because another account's quota came back first.
      const homeBy = Math.min(until, since + WAIT.gatewayHomeMs)
      const own = home && (allRows.find(r => r.ep.id === home.id) ?? routes.renewing(turn, home))
      visiting = !!own && !fits(own)
      if (own && !visiting && !previous && now < homeBy && !rows.some(r => r.ep.id === own.ep.id)) {
        await change(homeBy)
        continue
      }
      const awake = rows.filter(r => !leases.cooling(r.ep.id, r.account, r.target?.model, r))
      // Pictures go to an account whose model takes them, as in DSH's own chats. Without one, the others get a sentence instead.
      const seeing = images ? awake.filter(r => r.sees) : []
      const nonCooling = new Set((seeing.length ? seeing : awake).map(r => r.ep.id))
      if (!nonCooling.size) throw busy({ code: 'RATE_LIMITED', ...askAgain(scope, fits, previous && prior?.key) })
      const open = new Set([...nonCooling].filter(id => (full.get(id) ?? 0) <= now))
      const ids = avoidance.preferHealthy(open, now)
      let wakeAt = Math.min(until, ...[...full.values()].filter(at => at > now))
      const request = { ids, model: rows[0]!.model, sessionId, deadline: until, since, home, occupant,
        onWait: (at: number) => { wakeAt = Math.min(wakeAt, at) } }
      // Prefer healthy accounts, but do not strand an available seat during soft avoidance.
      seat = deps.lines.tryGatewaySeat(request) ??
        (ids.size < open.size ? deps.lines.tryGatewaySeat({ ...request, ids: open,
          avoid: new Set([...open].filter(id => !ids.has(id))) }) : undefined)
      if (seat) {
        const { endpointId } = seat
        row = rows.find(r => r.ep.id === endpointId)
        if (!row) { seat.finish({ state: 'unsent' }); throw unavailable() }
        try { lease = leases.reserve(seat, row, turn, no); chat.seated(); break } catch (error) {
          // A DSH that crashed may have left requests nobody settled. Another account, or a moment, may do.
          if (asObject(error)?.code !== 'LOCAL_SEATS_BUSY') throw error
          full.set(endpointId, now + ledgerRetryMs)
          continue
        }
      }
      // Lines serves desktop waiters synchronously, then notifies watchers in a microtask.
      await change(wakeAt)
    }
    let expires = Math.min(deadline, Date.now() + firstOutputMs)
    const permit = caps.acquire(scope, capFor?.(scope))
    if (!permit.ok) { lease.finish('unsent'); throw Object.assign(Error(permit.code), permit) }
    try {
      const controller = new AbortController(), stop = controller.signal
      let timer: ReturnType<typeof setTimeout> | undefined
      type Outcome = Parameters<typeof lease.finish>[0]
      let outcome: Outcome = 'unknown', usage: Usage | undefined
      // `stalled`: committed output is with the client, which has not asked for more.
      let halted: Error | undefined, stalled = false
      const abort = (error: Error, state: Outcome = 'cancelled') => {
        if (stop.aborted) return
        halted = error
        controller.abort()
        try { lease.finish(state, usage) } finally { permit.release() }
        active.delete(requestId)
        clearTimeout(timer)
        // Otherwise the pending read throws `halted`, and the server answers or ends the stream with it.
        if (stalled) cancelRequest(requestId)
      }
      const leave = () => abort(unavailable())
      const cancel = () => { leave(); cancelRequest(requestId) }
      const preempt = () => abort(Object.assign(unavailable(), { disconnect: true }))
      const expire = () => abort(expired(), stalled ? 'cancelled' : 'unknown')
      // Recheck on wakeup instead of allocating a timer for every token. Also covers a blocked downstream drain.
      function watch() {
        const left = expires - Date.now()
        if (left <= 0) return expire()
        timer = setTimeout(watch, left)
        timer.unref()
      }
      active.set(requestId, { scope, preempt, row })
      signal.addEventListener('abort', leave, { once: true })
      generation.addEventListener('abort', cancel, { once: true })
      const available = () => {
        if (!stop.aborted && Date.now() >= expires) expire()
        return !stop.aborted && !signal.aborted && !generation.aborted && ready()
      }
      let iterator: AsyncIterator<Uint8Array> | undefined
      async function* bytes() {
        while (available()) {
          const chunk = await waitFor(iterator!.next(), { signal: stop })
          // A chunk can wake this up past the deadline, before the timer runs. Do not renew the lease for it.
          if (typeof chunk === 'symbol' || !available()) throw unavailable()
          if (chunk.done) return
          lease.alive()
          yield chunk.value
        }
        throw unavailable()
      }
      try {
        watch()
        if (!available() || !routes.recheck(row, seat)) throw unavailable()
        if (turn.wire && row.product) checkModelControls(turn, describeModel(row.id ?? turn.model, [row], [turn.wire]))
        images?.to(row)
        let request: Record<string, unknown> | undefined = toChatRequest(turn, row, images?.note)
        if (images) expires = Math.min(deadline, expires + images.extraMs)
        const result = await waitFor(deps.resolveCredential(row.ref), { signal: stop })
        const apiKey = typeof result === 'symbol' ? undefined : result?.value
        if (!available() || !isValidCredentialForKind(row.product.credentialKind, apiKey)) throw unavailable()
        const checkKey = row.mixed || row.product.overageConsent || row.product.requireFreshWindows || row.product.billingBoundary === 'requires-proof'
        const approved = () => !checkKey || routes.matchesCredential(row, apiKey)
        if (!approved() || !routes.recheck(row, seat)) throw unavailable()
        // DNS lookup can outlast a change of key and a new confirmation.
        const admit = () => available() && approved() && lease.admit()
        const sessionHeader = row.product.sessionHeader
          ? (turn.affinity.kind === 'session-hint' ? sessionToken(turn) : prior?.session ?? sessionToken(turn))
          : undefined
        if (!visiting) chat.stage(row, request, sessionHeader)
        iterator = (deps.transport ?? stream)(request, { ...row, apiKey, sessionHeader }, admit, stop)[Symbol.asyncIterator]()
        // An answer may take minutes. A copy with all pictures must not stay that long.
        request = undefined
        for await (const event of chatEvents(bytes(), turn.wire, requestId)) {
          if (!available()) throw unavailable()
          if (isCommittingEvent(event)) {
            if (!committed) images?.answered()
            committed = true
            expires = Math.min(deadline, Date.now() + idleMs)
          }
          if (event.kind === 'usage') usage = { ...usage, ...event.usage }
          if (event.kind === 'finish') {
            if (!lease.sent) throw unavailable()
            outcome = 'ok'
            avoidance.clear(row.ep.id)
            if (key && !visiting) settle(key, { id: seat.endpointId, provider: seat.provider, model: seat.model }, Date.now() + homeTtlMs)
            chat.answered(usage, event.reason)
            if (turn.wire === 'responses') history.bind(turn, row.key, sessionHeader)
          }
          stalled = committed
          yield event
          stalled = false
        }
      } catch (error) {
        if (halted) throw halted
        const info = asObject(error)
        if (lease.sent && (info?.refused || info?.status === 429)) {
          outcome = 'refused'
          const delay = Number(info.retryMs)
          const told = Number.isSafeInteger(delay) && delay > 0 ? delay : 0
          // Transport has classified the provider's own status and error fields. Persist only its scoped result.
          lease.finish(outcome, usage, info.status === 429 || info.quota
            ? { ms: told || 60_000, guess: !told || info.guess === true, ...(info.ofModel === true && { ofModel: true as const }) } : undefined)
          if (info.status === 429) Object.assign(info, askAgain(scope, fits, previous && prior?.key))
        }
        // This request is never sent again (INV-04). The mark only steers the next one. A failed DNS lookup comes before `sent`.
        const unreachable = iterator && !committed && networkFaults.has(info?.code)
        if (unreachable || (lease.sent && !info?.quota && isAvoidableStatus(info?.status))) avoidance.markFailure(row.ep.id, Date.now())
        if ([400, 413, 429, 503].includes(info?.status as number)) throw error
        throw lease.sent ? Error('UPSTREAM_ERROR') : unavailable()
      } finally {
        clearTimeout(timer)
        active.delete(requestId)
        signal.removeEventListener('abort', leave)
        generation.removeEventListener('abort', cancel)
        controller.abort()
        if (outcome !== 'ok') chat.clearStaged()
        lease.finish(outcome, usage)
        void iterator?.return?.().catch(() => {})
      }
    } finally { permit.release() }
  }
  const engine: GatewayEngine = { run }
  return {
    engine, history, caps, warmer,
    clients: () => new Set([...active.values()].map(a => a.scope)).size,
    interrupt(keep?: (row: GatewayBinding) => boolean) {
      if (keep) warmer.sweep()
      for (const a of [...active.values()]) if (!keep?.(a.row)) a.preempt()
    },
  }
}
