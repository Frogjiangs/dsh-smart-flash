/** Flash 1214 · one step: from taking a seat to the end of its answer.
 *
 * Registers the logical model `smart-flash-live/flash-1214` and serves it from an `llm/stream` listener. One step:
 *
 *   until = 6 h for the user's fresh message and for a step that goes on by itself (rule 3), else 2 min
 *   loop: seat = router.acquire(..., { until })             (waits in the queue; throws only past `until`)
 *         send on the seat, passing the stream through
 *         ok or stopped                                     → end
 *         「the request is wrong」 (400, 413, 422)            → another provider, each asked once; end when none takes it
 *         output already reached DSH, then broke             → BROKEN: DSH redoes the step (≤ 2), runs no tool twice
 *         anything else before output                        → the seat goes back (the router rests that line), loop
 *
 * Before output, changing lines repeats no delivered text or tool. stepKey() survives a DSH context refresh.
 * The official line marks that key at approval (send-gate.ts, paid-steps.ts). Only a send known to have
 * been refused can unmark it. A busy writer is retried locally before approval within a single short window.
 * A fresh message needs a response by OFFLINE_MS unless the silent service still responds to its own checks.
 *
 * send.ts handles the stream and watchdogs, endings.ts the outcome, request.ts the request details.
 * live-state.ts holds shared state, hide-keys.ts filters errors, flash-model.ts defines the menu entry.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { DEFAULT_REGISTRY, isOfficialBalanceRoute, type ChannelRegistry } from './channels.ts'
import { LIVE_CONTEXT_WINDOW, LIVE_DEFAULT_MAX_TOKENS } from './compaction.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveAcquireHandover, type LiveLease, type LiveRoute, type LiveRouting } from './contracts.ts'
import { isChatCatalogModel } from './dsh-compat.mjs'
import { UNLOADED, aborted, closedError, continuable, failureOf, handoverFailure, offline, refusal, terminal } from './endings.ts'
import { LIVE_CODES, tell, toldOf } from './failures.ts'
import { LiveFlashAdapter, NOT_OFFERED } from './flash-model.ts'
import { hideKeys } from './hide-keys.ts'
import { analyzeHistory, lastSubscription, unseenImage, type FinishChunk } from './history.ts'
import { SLEPT_MS, WAIT } from './lines.ts'
import { CallScope, createLive, type Live, type LiveAdapterHooks, type LiveAttempt } from './live-state.ts'
import { afterWriter, finishBusyNotTakenCancel, flushStepPendingCancel, flushStepPendingCancelSync, hasPendingCancel, paymentBusyDeferred, tryCancelNotTakenNow, writerWindow } from './paid-cancel.ts'
import { probePaidStep } from './paid-steps.ts'
import { approve, isUnattended, measureRequest, readingMs, stepKey } from './request.ts'
import { gateKey, installSendGate, type SendGate } from './send-gate.ts'
import type { Deferred } from './send-types.ts'
import { notTaken, returnUnused, sendOnce, settle, STREAM_STALL_TIMEOUT_MS } from './send.ts'
import { isBackgroundAuxiliary, resolveSessionRouting } from './session-routing.ts'
import { waitFor } from './wait-for.ts'

/** The user's fresh message: if no line has answered anything (a status or a chunk) by then, the network looks down. */
export const OFFLINE_MS = 12_000
/** Auxiliary requests with at least this many estimated input tokens pass minContextTokens so the router binds them to the hot home endpoint. */
const LONG_AUX_TOKENS = 8_000

/** Why a lease value from the router cannot be used at all, if it cannot. */
function leaseShapeProblem(lease: unknown): string | undefined {
  if (typeof lease !== 'object' || lease === null) return 'the router returned no lease'
  const value = lease as Record<string, unknown>
  for (const key of ['endpointId', 'provider', 'model', 'route', 'baseURL'] as const) {
    if (typeof value[key] !== 'string' || (key !== 'endpointId' && value[key].length === 0)) {
      return `the router returned a lease without "${key}"`
    }
  }
  if (typeof value['finish'] !== 'function' || typeof value['admit'] !== 'function') {
    return 'the router returned a lease without finish/admit'
  }
  return undefined
}

/** Wait for one lease, honoring cancellation; a lease that arrives too late goes back unused. */
async function acquire(
  live: Live,
  router: LiveRouting,
  sessionId: string,
  signal: AbortSignal,
  required: string | undefined,
  purpose: string | undefined,
  options: LiveAcquireHandover,
): Promise<{ lease: LiveLease } | { finish: FinishChunk }> {
  if (signal.aborted) return { finish: aborted(signal) }
  let pending: Promise<LiveLease>
  try {
    pending = router.acquire(sessionId, signal, required, purpose, options)
  } catch (error: unknown) {
    return { finish: signal.aborted ? aborted(signal) : terminal(failureOf(error, LIVE_CODES.NO_ROUTE)) }
  }
  const outcome = await waitFor(pending.then(lease => ({ lease }), (error: unknown) => ({ error })), { signal })
  if (typeof outcome === 'symbol') {
    void pending.then(lease => returnUnused(live, lease), () => {})
    return { finish: aborted(signal) }
  }
  if ('error' in outcome) {
    return { finish: signal.aborted ? aborted(signal) : terminal(failureOf(outcome.error, LIVE_CODES.NO_ROUTE)) }
  }
  const problem = leaseShapeProblem(outcome.lease)
  if (problem !== undefined) {
    returnUnused(live, outcome.lease)
    return { finish: refusal(LIVE_CODES.NO_ROUTE, problem) }
  }
  if (signal.aborted || live.disposed) {
    returnUnused(live, outcome.lease)
    return { finish: aborted(signal) }
  }
  return { lease: outcome.lease }
}

async function* serve(live: Live, gate: SendGate, router: LiveRouting, outer: GenerateOptions, cancel: AbortSignal): AsyncGenerator<StreamChunk> {
  const { ctx, hooks, scopes, isPaid, ledger, brokenSteps } = live
  if (live.disposed) {
    yield refusal(LIVE_CODES.CLOSED, UNLOADED)
    return
  }
  if (outer.model !== LIVE_MODEL && !hooks?.otherModels?.().some(m => isChatCatalogModel(m) && m.id === outer.model)) {
    yield terminal(tell({ code: 'UNKNOWN_MODEL', message: NOT_OFFERED.join('。') }, { own: NOT_OFFERED }))
    return
  }
  const approved = approve(outer)
  if ('code' in approved) {
    yield terminal(approved)
    return
  }
  const routing = resolveSessionRouting(outer)
  if (!routing.ok) {
    yield refusal(routing.code, routing.message)
    return
  }
  const { sessionId, ephemeral } = routing
  const aux = outer.purpose !== undefined
  const analyzed = analyzeHistory(outer.messages)
  if (analyzed.blocked !== undefined) {
    yield refusal(LIVE_CODES.HISTORY, analyzed.blocked)
    return
  }
  const account = ephemeral ? undefined : lastSubscription(outer.messages, hooks?.copiedFrom?.(sessionId))
  // Filter by the space needed on the smaller lines. Reserving a million-window subscription's
  // entire output here would make even a one-word prompt ineligible for ordinary fallback.
  const sharedOutput = Math.min(approved.maxTokens, LIVE_DEFAULT_MAX_TOKENS)
  // P2-09 & P2-10: compute pure input token estimate for all requests so 150k cache preservation & 8k hot-aux stay decoupled from minContextTokens.
  const { inputTokens, roomyContext } = measureRequest(outer.messages, outer.tools, outer.system, sharedOutput)
  const estimatedTokens = inputTokens + sharedOutput
  const minContextTokens = estimatedTokens > LIVE_CONTEXT_WINDOW ? estimatedTokens : undefined
  const shortAux = aux && isBackgroundAuxiliary(outer.purpose) && inputTokens < LONG_AUX_TOKENS
  // A picture no model has seen yet prefers a line that can see it; elsewhere it goes as a text note.
  const requireImage = outer.purpose === undefined && ctx.get('attachments') !== undefined && unseenImage(outer.messages) !== undefined
  const unattended = isUnattended(outer.messages)
  // Redoing a step that broke off: another line first (the step's key does not change when DSH refreshes the runtime
  // context for the redo). A step already sent to the official line asks for subscriptions only, in this call and in
  // any redo of it (paid-steps.ts).
  const key = stepKey(outer.messages)
  const last = ephemeral ? undefined : brokenSteps.get(sessionId)
  const redo = last?.key === key ? last : undefined
  const paymentState = () => ephemeral ? 'clear' : probePaidStep(ledger, sessionId, key)
  // The user's own fresh message, someone looking at it: not what the Bridge sends for T3, nor a word to a subagent.
  const attended = !unattended && outer.purpose === undefined && hooks?.watched?.(sessionId) === true
  const started = Date.now()
  const exclude = new Set<string>()
  /** Lines left only because they said nothing for the whole first-token time: asked again after 1, 2, 4… minutes. They
   * may be fine by then, while the others can be hours away. */
  const silentLines = new Map<string, LiveRoute>()
  let silentUntil = Infinity
  let silentRestMs = WAIT.restMaxMs
  const refusedSubscriptions: (Pick<LiveLease, 'endpointId' | 'route' | 'provider'> & { lifts?: number })[] = []
  /** The user's fresh message: the send since which nothing at all, on any line, has answered. Not the wait before it:
   * that sends nothing and hears nothing. */
  let quietSince: number | undefined
  const silentMs = OFFLINE_MS + readingMs(outer.messages)
  /** Lines that answered this step and rest now: only their next try can tell a dead network from the other lines' trouble. */
  const answered = new Set<string>()
  /** When that silence means the network is down. Long past that moment: the computer slept, it says nothing. */
  const offlineAt = () => quietSince === undefined || live.heardAt > quietSince || answered.size
    || Date.now() - quietSince > silentMs + SLEPT_MS ? Infinity : quietSince + silentMs
  /** The lines that failed this step, in the order they last did: the one longest ago is tried first. */
  const failed = new Map<string, LiveRoute>(redo ? [[redo.endpointId, redo.route]] : [])
  /** The fresh chances lines had been given (line-health.ts lift) when it last failed. */
  let lifts: number | undefined
  /** Lines that failed this step more than once, and until when it leaves them all alone. */
  const failedAgain = new Set<string>()
  // A first refusal can name an exact retry time. Only the queue decides whether that line can take the retry.
  const retryAt = new Map<string, number>()
  let restMs = WAIT.restMs / 4
  let restUntil = 0
  /** A provider refused this request as-is. Try other subscriptions, never the official balance. */
  let elsewhereBy: number | undefined
  // The line that wrote the unfinished turn is preferred, never required: the history is rewritten for any line.
  let prefer = analyzed.pin?.provider
  // A sessionless request has no session disposal event to interrupt a hung acquire or prepare.
  const caller = outer.signal === undefined ? cancel : AbortSignal.any([outer.signal, cancel])
  const scope = new CallScope(ephemeral ? AbortSignal.any([caller, AbortSignal.timeout(STREAM_STALL_TIMEOUT_MS)]) : caller)
  scopes.add(scope)
  try {
    const canWaitForPayment = !aux && !routing.subscriptionOnly && outer.model === LIVE_MODEL
    if (hasPendingCancel(live, ephemeral, sessionId, key)) {
      const budgetMs = canWaitForPayment ? Math.min(500, Math.max(0, routing.untilOffsetMs ?? 500)) : 0
      if (flushStepPendingCancelSync(live, ephemeral, sessionId, key) === 'busy' && budgetMs > 0)
        await flushStepPendingCancel(live, ephemeral, sessionId, key, scope.signal, budgetMs, true)
    }
    let initialPayment = paymentState()
    if (initialPayment === 'busy' && canWaitForPayment)
      initialPayment = await afterWriter(paymentState, scope.signal, started + (routing.untilOffsetMs ?? 500))
    const paidRedo = initialPayment === 'marked', paymentRestricted = initialPayment !== 'clear'
    let until = started + (routing.untilOffsetMs ?? (
      unattended || (attended && !paymentRestricted) ? WAIT.unattendedMs : WAIT.attendedMs))
    let prior: Deferred | undefined, paymentHeld = false
    let claims: ReturnType<typeof writerWindow> | undefined
    let noteEarlierRejection: LiveLease['noteEarlierRejection']
    while (true) {
      if (scope.signal.aborted) {
        yield aborted(scope.signal)
        return
      }
      if (prior !== undefined && Date.now() >= offlineAt()) {
        yield offline(prior)
        return
      }
      const timedOutOthers = [...new Set(silentLines.values())].filter(route => route !== prior?.route)
      if (hasPendingCancel(live, ephemeral, sessionId, key) && flushStepPendingCancelSync(live, ephemeral, sessionId, key) === 'done' && initialPayment === 'busy') {
        initialPayment = paymentState()
        if (initialPayment === 'clear') paymentHeld = false
      }
      let payment = initialPayment === 'unknown' || initialPayment === 'busy' ? initialPayment : paymentState()
      if (payment === 'busy' && !paymentRestricted && !paymentHeld && canWaitForPayment && elsewhereBy === undefined) {
        payment = await afterWriter(paymentState, scope.signal, Math.min(until, offlineAt(), silentUntil))
        if (scope.signal.aborted) continue
      }
      const unknown = payment === 'unknown' || payment === 'busy'
      if (canWaitForPayment && !paymentRestricted && (unknown || paymentHeld)) until = Math.min(until, Date.now() + WAIT.attendedMs)
      const options: LiveAcquireHandover = {
        until: Math.min(until, elsewhereBy ?? until), ...outer.model === LIVE_MODEL ? {} : { model: outer.model },
        ...account ? { answered: account } : {},
        ...unattended ? { unattended } : {}, ...requireImage ? { requireImage } : {},
        ...(routing.subscriptionOnly || aux || paymentHeld) ? { subscriptionOnly: true, allowOfficialFallback: false } : {},
        ...unknown ? { subscriptionOnly: true, paymentRecordUnavailable: !routing.subscriptionOnly && !aux,
          ...payment === 'busy' ? { paymentRecordBusy: true } : {} }
          : payment === 'marked' ? { subscriptionOnly: true, paidOnce: true } : {},
        ...(paymentRestricted || paymentHeld || unknown) ? { noQuotaWait: true } : {}, ...elsewhereBy === undefined ? {} : { subscriptionOnly: true, ...unattended ? {} : { noQuotaWait: true } },
        ...minContextTokens !== undefined ? { minContextTokens } : {},
        ...roomyContext.text + roomyContext.pictures > LIVE_CONTEXT_WINDOW ? { roomyContext } : {},
        estimatedInputTokens: inputTokens,
        ...!aux && !unattended && key ? { stepKey: key } : {},
        ...timedOutOthers.length ? { timedOutOthers } : {},
        ...exclude.size ? { excludeEndpoints: [...exclude] } : {},
        ...refusedSubscriptions.length ? { refusedSubscriptions: [...refusedSubscriptions] } : {},
        ...failed.size ? { avoidEndpoints: [...failed.keys()], avoidRoutes: [...failed.values()] } : {},
        ...failedAgain.size ? { rest: { endpoints: failedAgain, until: restUntil } } : {},
      }
      // Stay in the queue for a refresh or a newly enabled line. A silence check can interrupt that wait.
      const by = Math.min(offlineAt(), silentUntil)
      const check = by < until ? new AbortController() : undefined
      const timer = check && setTimeout(() => check.abort(), Math.max(1, by - Date.now()))
      const signal = check ? AbortSignal.any([scope.signal, check.signal]) : scope.signal
      const acquired = await acquire(live, router, sessionId, signal, prefer, outer.purpose, options)
      clearTimeout(timer)
      if (!('lease' in acquired)) {
        if (check?.signal.aborted && !scope.signal.aborted) {
          if (Date.now() >= silentUntil) {
            for (const id of silentLines.keys()) exclude.delete(id)
            silentLines.clear()
            silentUntil = Infinity
          }
          continue
        }
        // Every line left said nothing: that is no reason to give up while the step may wait. They are asked again when
        // their time comes, the step staying in the queue till then. Someone looking at it hears of the silence instead.
        if (!attended && silentLines.size && silentUntil < until && !scope.signal.aborted && !live.disposed
          && acquired.finish.reason.kind === 'error' && acquired.finish.reason.failure.code === LIVE_CODES.NO_ROUTE) {
          for (const id of silentLines.keys()) { exclude.delete(id); failedAgain.add(id) }
          restUntil = Math.max(restUntil, silentUntil)
          silentLines.clear()
          silentUntil = Infinity
          continue
        }
        if (prior !== undefined && !scope.signal.aborted && !live.disposed) {
          if (prior.usage !== undefined) yield prior.usage
          const end = handoverFailure(prior, acquired.finish)
          if (!paidRedo && end.reason.kind === 'error') {
            try { noteEarlierRejection?.() } catch { /* A panel hint cannot change a failure. */ }
          }
          yield paidRedo ? continuable(end) : end
          return
        }
        yield paidRedo && !scope.signal.aborted ? continuable(acquired.finish) : acquired.finish
        return
      }
      const attemptAt = Date.now()
      if (attended && offlineAt() === Infinity) quietSince = attemptAt
      const facts = {
        key,
        ...quietSince === undefined ? {} : { silence: { since: quietSince, by: quietSince + silentMs } },
        ...shortAux ? { shortAux: true } : {},
      }
      if (!aux) try { acquired.lease.bindStep?.(scope.signal) } catch { /* optional statistics */ }
      const deferred = yield* sendOnce(live, gate, scope, outer, approved, acquired.lease, sessionId, facts)
      if (deferred === undefined) return
      const failure = deferred.finish.reason.kind === 'error' ? deferred.finish.reason.failure : undefined
      if (failure !== undefined && isPaid(acquired.lease)) {
        const refusal = toldOf(failure)
        if (refusal.paymentBusy && !paymentHeld) {
          quietSince = undefined // The local gate sent nothing. A seat wait cannot time out as network silence.
          claims ??= writerWindow()
          initialPayment = await afterWriter(() => probePaidStep(ledger, sessionId, key, 'reserve'), scope.signal, until, claims)
          paymentHeld = initialPayment !== 'clear'
          if (initialPayment === 'busy') prior = deferred
          continue
        }
        if (refusal.paymentHold) paymentHeld = true
        // Tried only when no subscription could be: its failure never keeps the step from one that is free now.
        failedAgain.clear()
        if (notTaken(failure)) {
          let outcome = tryCancelNotTakenNow(live, sessionId, key, refusal.paidMarkAt)
          if (outcome === 'busy') outcome = await finishBusyNotTakenCancel(live, sessionId, key, refusal.paidMarkAt, scope.signal, until)
          if (outcome === 'busy') { paymentHeld = true; initialPayment = 'busy'; prior = paymentBusyDeferred(deferred); continue }
          // It may rest past the step's end: the step goes on without it, as beside a line that only rests it would get
          // the time for a seat, never the hours for a quota.
          const rest = Math.max(WAIT.restMaxMs * (1 + WAIT.jitter), failure.providerRetryAfterMs ?? 0)
          if (!deferred.paused && Date.now() + rest > until) exclude.add(deferred.endpointId)
        }
      }
      if (deferred.silent === true) answered.delete(deferred.endpointId)
      else {
        quietSince = undefined
        if (!deferred.exclude && !deferred.paused) answered.add(deferred.endpointId)
      }
      // A droppable call (a title) is simply given up (rule 4).
      if (isBackgroundAuxiliary(outer.purpose)) {
        if (deferred.usage !== undefined) yield deferred.usage
        yield deferred.finish
        return
      }
      // Rule 2: the router rested that line when its seat came back; take another immediately.
      // Only pause if the router hands back the same endpoint twice (spin guard).
      const sameEndpoint = prior?.endpointId === deferred.endpointId
      // One was given since: what this step held against the subscriptions is from before that, and void.
      const given = acquired.lease.lifts?.()
      if (prior !== undefined && given !== lifts) {
        for (const [id, route] of failed) if (!isOfficialBalanceRoute(route)) {
          failed.delete(id)
          failedAgain.delete(id)
          retryAt.delete(id)
        }
        restMs = WAIT.restMs / 4
      }
      lifts = given
      prior = deferred
      // Only the terminal refusal gets the hint. A successful retry or a cancellation must leave no warning.
      noteEarlierRejection = !aux && elsewhereBy !== undefined && !deferred.elsewhere ? acquired.lease.noteEarlierRejection : undefined
      prefer = undefined
      if (deferred.elsewhere) {
        exclude.add(deferred.route)
        elsewhereBy ??= unattended ? until : Date.now() + WAIT.attendedMs
      }
      if (deferred.exclude) {
        // judge has already ruled out committed output and a stop. Capture the rejected lease, never the edited row.
        const { endpointId, route, provider } = acquired.lease
        exclude.add(endpointId)
        // A timeout after an empty shell or a usage row is the same silence: the network is up, the line said nothing.
        // The official line is not waited for: this step went there once, and never goes again.
        if ((deferred.silent || failure?.code === 'TIMEOUT') && !isPaid(acquired.lease)) {
          silentLines.set(endpointId, route)
          silentUntil = Date.now() + silentRestMs
          silentRestMs *= 2
        }
        if (provider && !isPaid(acquired.lease)) refusedSubscriptions.push({ endpointId, route, provider, lifts: acquired.lease.lifts?.() })
      }
      // The line's own rest is as short as it says and starts over whenever it answers someone else. A step it keeps
      // refusing would go back every few seconds for hours, and rest the lines for everybody each time.
      if (failed.has(deferred.endpointId)) {
        failedAgain.add(deferred.endpointId)
        restUntil = Date.now() + restMs
        restMs = Math.min(WAIT.restMaxMs, restMs * 2)
      }
      failed.delete(deferred.endpointId)
      failed.set(deferred.endpointId, deferred.route)
      if (scope.signal.aborted) {
        yield aborted(scope.signal)
        return
      }
      const now = Date.now(), after = failure?.providerRetryAfterMs
      retryAt.delete(deferred.endpointId)
      // Preserve the usual spin guard unless a different subscription's Retry-After expired during this attempt.
      if (sameEndpoint && ![...retryAt.values()].some(at => at >= attemptAt && at <= now))
        await waitFor(undefined, { ms: 50, signal: scope.signal })
      if (after && Number.isFinite(after) && after > 0 && !deferred.exclude && !isPaid(acquired.lease) && !failedAgain.has(deferred.endpointId))
        retryAt.set(deferred.endpointId, now + after)
    }
  } finally {
    scope.close(closedError('logical call ended'))
    scopes.delete(scope)
  }
}

async function* single(chunk: StreamChunk): AsyncGenerator<StreamChunk> {
  yield chunk
}

/** Admission of one minted inner request at the `llm/stream` waterfall. */
function release(live: Live, attempt: LiveAttempt, options: GenerateOptions, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  if (live.disposed || attempt.scope.closed || attempt.settled) {
    return single(refusal(LIVE_CODES.CLOSED, 'the logical call ended before this subscription send'))
  }
  if (attempt.signal.aborted) return single(aborted(attempt.signal))
  if (options.provider !== attempt.lease.provider || options.model !== attempt.lease.model) {
    return single(refusal(LIVE_CODES.UNLICENSED, 'the send names another provider or model than its lease'))
  }
  const { verifyPlanKey } = attempt.lease
  if (!verifyPlanKey) return next()
  // Re-read after the host has prepared the physical call. Its credential notification can still be pending.
  return (async function* () {
    if (await waitFor(verifyPlanKey(check => { attempt.authorize = check }), { signal: attempt.signal }) !== true) {
      attempt.gate = { code: LIVE_CODES.NOT_ADMITTED, message: 'The account needs confirmation.' }
      yield refusal(attempt.gate.code, attempt.gate.message)
      return
    }
    yield* next()
  })()
}

/** Whether a physical `llm/stream` call inside an attempt's async context is a resend of that attempt. */
function isResend(options: GenerateOptions, active: LiveAttempt): boolean {
  const sessionId = options.sessionId === undefined ? '' : String(options.sessionId)
  if (gateKey(options.provider, options.model, sessionId) !== active.key) return false
  const expected = active.requestMessages
  if (expected === undefined) return true
  if (options.messages === expected) return true
  if (options.messages.length !== expected.length) return false
  try {
    return JSON.stringify(options.messages) === JSON.stringify(expected)
  } catch {
    return true
  }
}

/** Run an independent native `llm/stream` call outside any enclosing subscription attempt context. */
function detached({ context }: Live, next: () => AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  const stream = context.run(undefined, next)
  return (async function* () {
    const iterator = context.run(undefined, () => stream[Symbol.asyncIterator]())
    let done = false
    try {
      while (true) {
        const step = await context.run(undefined, () => iterator.next())
        if (step.done === true) {
          done = true
          return
        }
        yield step.value
      }
    } finally {
      if (!done) {
        await context.run(undefined, async () => { await iterator.return?.() })
      }
    }
  })()
}

/**
 * Register the logical model, its `llm/stream` listener and the pi-ai header
 * gate on `ctx`. All three are released with `ctx`'s fiber; release also aborts
 * every live logical call and returns every outstanding lease.
 * @param ctx - the plugin context that owns the registration.
 * @param router - lease source; owns metering, endpoints, parent providers and queueing.
 */
export function installLiveAdapter(
  ctx: Context,
  router: LiveRouting,
  registry: ChannelRegistry = DEFAULT_REGISTRY,
  hooks?: LiveAdapterHooks,
): void {
  const live = createLive(ctx, registry, hooks)
  const { tickets, context, scopes, attempts, brokenSteps } = live
  ctx.llm.registerAdapter([LIVE_PROVIDER], new LiveFlashAdapter(hooks?.contextWindow, hooks, hooks?.reasoning, hooks?.locale))
  ctx.effect(() => () => {
    live.disposed = true
    const reason = closedError(UNLOADED)
    for (const scope of scopes) scope.close(reason)
    scopes.clear()
    for (const attempt of attempts) settle(live, attempt, attempt.approved ? 'cancelled' : 'unsent')
    attempts.clear()
    brokenSteps.clear()
    live.pendingCancels.clear()
    keys.forget()
  }, 'smart-flash-live: close live calls and return leases')
  const gate = installSendGate(live)

  ctx.on('llm/stream', (options, next) => {
    const attempt = tickets.get(options)
    if (attempt !== undefined) {
      tickets.delete(options)
      return release(live, attempt, options, next)
    }
    if (options.provider !== LIVE_PROVIDER) {
      const active = context.getStore()
      if (active !== undefined && !isResend(options, active)) return detached(live, next)
      return next()
    }
    return keys.redacted(options)
  })

  const keys = hideKeys(live, (outer, cancel) => serve(live, gate, router, outer, cancel))
  const events = ctx as unknown as { on(name: string, listener: (arg?: unknown) => void): unknown }
  events.on('session/disposed', s => {
    const id = (s as { id?: unknown } | undefined)?.id
    if (id !== undefined) brokenSteps.delete(String(id))
  })
}
