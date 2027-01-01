/** One physical send: prepare, verify via send-gate, stream, enforce watchdogs, and settle the lease exactly once.
 * Tracks outputCommitted separately from billedUsage so early usage chunks never corrupt pendingShells/TTFT or block
 * pre-output refusals, while drop-after-usage remains non-replayed. */
import type { GenerateOptions, LlmCallConfig, LlmFailure, ReasoningEffortId, StreamChunk } from '@deepseek-ai/dsh-llm'
import { MESSAGES_PROVIDERS } from './account-line.ts'
import { LIVE_MAX_OUTPUT, SMALL_WINDOW } from './compaction.ts'
import { LIVE_MODEL, type LiveLease, type LiveRequestMetrics } from './contracts.ts'
import { describeShape } from './differences.ts'
import { aborted, closedError, failureOf, refusal, terminal } from './endings.ts'
import { GO_ON_OR, LINE, LIVE_CODES, loginFailure, tell } from './failures.ts'
import { lineEffort, lineLevels } from './flash-model.ts'
import { isSuccess, liveFinish, offloadSeenImages, projectLiveHistory, unseenImage, type FinishChunk, type LiveOrigin } from './history.ts'
import { billingOf, type CallScope, type Live, type LiveAttempt } from './live-state.ts'
import { maxOutputCapOf } from './profiles/builtin.ts'
import { readingMs, type Controls } from './request.ts'
import { gateKey, type SendGate } from './send-gate.ts'
import {
  CLOSE_WAIT_MS, FIRST_TOKEN_TIMEOUT_MS, KNOWN_CHUNKS, MAX_PENDING_SHELLS, NO_MODEL_CODES, OFFICIAL_SPENT,
  PAID_MAX_OUTPUT, REACH_GRACE_MS, SILENT_TRY_MS, STREAM_STALL_TIMEOUT_MS,
  broken, endedState, innerRequest, isAbortOverridableGate, isUsefulChunk, judge, leasePolicyProblem,
  noteUpstreamDiff, preparedProblem, settle, tagRouteFailure, unverified, type StepFacts,
} from './send-helpers.ts'
import type { Deferred, UsageChunk } from './send-types.ts'
import { STOPPED, TIMEOUT, waitFor } from './wait-for.ts'

export {
  FIRST_TOKEN_TIMEOUT_MS, OFFICIAL_PROVIDERS, STREAM_STALL_TIMEOUT_MS, notTaken, returnUnused, settle,
} from './send-helpers.ts'

async function* conclude(
  live: Live, gate: SendGate, attempt: LiveAttempt, chunk: FinishChunk,
  outputCommitted: boolean, billedUsage: boolean, usage: UsageChunk | undefined, pendingShells: readonly StreamChunk[],
  stripped = 0, replayOrigins?: readonly LiveOrigin[],
): AsyncGenerator<StreamChunk, Deferred | undefined> {
  const { isPaid, brokenSteps } = live, { gateFailure, gateStopped, gateFinish } = gate
  if (chunk.reason.kind === 'aborted' && gateStopped(attempt)) {
    return yield* conclude(live, gate, attempt, gateFinish(attempt), outputCommitted, billedUsage, usage, pendingShells, stripped, replayOrigins)
  }
  const lease = attempt.lease, { reason } = chunk
  const origin: LiveOrigin = { provider: lease.provider, model: lease.model, route: lease.route, endpointId: lease.endpointId, ...lease.replayEpoch === undefined ? {} : { replayEpoch: lease.replayEpoch } }
  if (isSuccess(reason)) {
    if (!attempt.approved) { yield unverified(live, attempt, 'completed', usage); return undefined }
    let metrics: LiveRequestMetrics | undefined
    if (!attempt.auxiliary && attempt.sentAt !== undefined && attempt.firstTokenAt !== undefined) {
      const endAt = performance.now(), outTok = usage?.usage?.outputTokens
      metrics = {
        ttftMs: Math.max(1, Math.round(attempt.firstTokenAt - attempt.sentAt)),
        genMs: Math.max(0, Math.round(endAt - attempt.firstTokenAt)),
        totalMs: Math.max(1, Math.round(endAt - attempt.sentAt)),
        ...typeof outTok === 'number' && Number.isFinite(outTok) ? { outputTokens: outTok } : {},
        stripped,
      }
    } else {
      metrics = { stripped }
    }
    settle(live, attempt, 'ok', usage, undefined, undefined, metrics,
      reason.kind === 'max-tokens' ? { outputLimited: true } : undefined)
    if (!attempt.auxiliary) brokenSteps.delete(attempt.sessionId)
    if (!attempt.auxiliary && attempt.requestMessages && live.hooks?.onRequestSuccess) {
      const u = usage?.usage, inputTokens = u ? (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0) : 0
      try { live.hooks.onRequestSuccess({ sessionId: attempt.sessionId, endpointId: lease.endpointId, route: lease.route,
        provider: lease.provider, model: lease.model, baseURL: lease.baseURL, billing: billingOf(lease, live.registry),
        ...lease.replayEpoch === undefined ? {} : { replayEpoch: lease.replayEpoch }, ...replayOrigins?.length ? { replayOrigins } : {},
        logicalModel: attempt.logicalModel,
        messages: attempt.requestMessages, inputTokens, system: attempt.request?.system, temperature: attempt.request?.temperature,
        request: attempt.request }, lease) } catch {}
    }
    for (const shell of pendingShells) yield shell
    if (usage !== undefined) yield usage
    yield liveFinish(chunk, origin)
    return undefined
  }
  const bare = liveFinish(chunk, origin)
  if (reason.kind === 'error') {
    if (!attempt.approved && attempt.gate === undefined && reason.failure.status !== undefined) {
      yield unverified(live, attempt, `answered HTTP ${reason.failure.status}`, usage)
      return undefined
    }
    const paid = isPaid(lease), tagged = tagRouteFailure(live, attempt, reason.failure, paid)
    const verdict = judge(live, attempt, tagged, outputCommitted, billedUsage, paid)
    noteUpstreamDiff(live, attempt, tagged)
    settle(live, attempt, verdict.state, usage, verdict.retryMs, verdict.reason, undefined, verdict)
    const own = !attempt.approved || tagged.code === 'REQUEST_HEADERS' ? gateFailure(attempt) : undefined
    const spent = paid && verdict.reason === 'billing' ? tell({ ...tagged }, { own: OFFICIAL_SPENT }) : undefined
    const baseSaid = spent ?? (tagged !== reason.failure ? tagged : undefined)
    let said = own ?? (paid && billedUsage ? tell(baseSaid ?? { ...tagged }, { charged: true }) : baseSaid)
    if (own === undefined && paid && attempt.paidMarkAt !== undefined) {
      said = tell(said ?? { ...tagged }, { paidMarkAt: attempt.paidMarkAt })
    }
    const finish: FinishChunk = said === undefined ? bare : { type: 'finish', reason: { kind: 'error', failure: said } }
    if (verdict.again && !attempt.scope.signal.aborted && !live.disposed) {
      return {
        ...usage === undefined ? {} : { usage }, finish, endpointId: lease.endpointId, route: lease.route,
        ...verdict.exclude ? { exclude: true } : {}, ...verdict.elsewhere ? { elsewhere: true } : {}, ...verdict.paused ? { paused: true } : {}, ...verdict.silent ? { silent: true } : {},
      }
    }
    if (usage !== undefined) yield usage
    yield attempt.signal.aborted && isAbortOverridableGate(own) ? aborted(attempt.signal) : broken(live, attempt, finish, verdict.state)
    return undefined
  }
  settle(live, attempt, attempt.approved ? reason.kind === 'aborted' ? 'cancelled' : 'unknown' : 'unsent', usage)
  if (usage !== undefined) yield usage
  yield live.disposed ? aborted(attempt.signal) : bare
  return undefined
}

/** One read at a time. A read outlasts its timeout: it stays in the box until its chunk is handed on, so one that arrives
 * just as the time runs out is the next read's answer, never lost. */
async function nextChunk(
  live: Live, record: LiveAttempt, source: AsyncIterator<StreamChunk>,
  ms: number, box: { next?: Promise<IteratorResult<StreamChunk>> },
): Promise<IteratorResult<StreamChunk> | typeof TIMEOUT | typeof STOPPED> {
  let pending = box.next
  if (pending === undefined) {
    pending = live.context.run(record, () => source.next())
    box.next = pending
  }
  const result = await waitFor(pending, { ms, signal: record.signal, late: true })
  // A title can be displaced by a chat. Keep the seat until the adapter has seen the abort.
  if (result === STOPPED && record.lease.titleSignal?.aborted) {
    await waitFor(pending.catch(() => {}), { ms: CLOSE_WAIT_MS, signal: record.scope.signal })
  }
  if (result !== TIMEOUT && result !== STOPPED) box.next = undefined
  return result
}

function firstWord(live: Live, lease: LiveLease, readMs: number, silence: { since: number; by: number } | undefined) {
  const { hooks } = live, startMs = hooks?.firstTokenTimeoutMs ?? FIRST_TOKEN_TIMEOUT_MS, usualMs = startMs + readMs
  const startedAt = performance.now(), elapsed = () => performance.now() - startedAt
  let shortMs = silence && Math.max(1, Math.min(Math.min(startMs, SILENT_TRY_MS) + readMs, silence.by - Date.now()))
  let reached: boolean | undefined
  return {
    elapsed,
    ms: (): number => Math.ceil((shortMs ?? usualMs) - elapsed()),
    usual: (): boolean => shortMs === undefined,
    more(): boolean {
      if (silence === undefined || shortMs === undefined || elapsed() >= usualMs) return false
      if (live.heardAt > silence.since || reached === true) { shortMs = undefined; return true }
      if (reached !== undefined || hooks?.reachable === undefined) return false
      reached = false
      void hooks.reachable(lease.endpointId).then(ok => { if (ok) { reached = true; live.heardAt = Date.now() } }, () => {})
      const grace = Math.min(REACH_GRACE_MS, silence.by - Date.now(), usualMs - elapsed())
      if (grace > 0) shortMs = Math.min(usualMs, elapsed() + grace)
      return grace > 0
    },
  }
}

async function letGo(live: Live, record: LiveAttempt, source: AsyncIterator<StreamChunk>, waitMs: number): Promise<void> {
  const closed = live.context.run(record, async () => { await source.return?.() }).catch(() => {})
  if (waitMs > 0 && !record.signal.aborted) await waitFor(closed, { ms: waitMs, signal: record.signal })
}

/** One physical attempt on one lease; returns a Deferred refusal for handover or undefined once terminal. */
export async function* sendOnce(
  live: Live, gate: SendGate, scope: CallScope, outer: GenerateOptions, approved: Controls,
  lease: LiveLease, sessionId: string, step: StepFacts,
): AsyncGenerator<StreamChunk, Deferred | undefined> {
  const { ctx, registry, hooks, tickets, context, attempts } = live
  const { gateFailure, gateStopped, gateFinish } = gate
  const messagesGate = hooks?.messagesGate, stop = new AbortController()
  const record: LiveAttempt = {
    lease, sessionId, auxiliary: outer.purpose !== undefined,
    key: gateKey(lease.provider, lease.model, sessionId),
    scope, stop, signal: AbortSignal.any([scope.signal, stop.signal, ...lease.titleSignal ? [lease.titleSignal] : []]),
    headerCalls: 0, approved: false, settled: false, step: step.key,
    ...outer.model === LIVE_MODEL ? {} : { logicalModel: outer.model },
  }
  attempts.add(record)
  let inner: GenerateOptions | undefined, iterator: AsyncIterator<StreamChunk> | undefined
  let exhausted = false, outputCommitted = false, billedUsage = false, usage: UsageChunk | undefined
  const messagesLine = MESSAGES_PROVIDERS.has(lease.provider)
  const heard = (f: LlmFailure): LlmFailure => messagesLine ? loginFailure(f) : f
  const gateOff = (): FinishChunk | undefined => messagesLine && messagesGate?.armed() !== true
    ? refusal(LIVE_CODES.ENDPOINT, `${lease.provider}: the send gate for this line is not in place; nothing was sent`) : undefined
  const unsent = (finish: FinishChunk): FinishChunk => { settle(live, record, 'unsent'); return finish }
  try {
    // Inside the try: what this pauses (keeping the cache warm) goes on when the lease is finished, which `finally` makes sure of.
    if (!record.auxiliary) try { hooks?.onRequestStart?.(sessionId, lease) } catch {}
    const paid = billingOf(lease, registry) !== 'subscription'
    const policy = leasePolicyProblem(lease, registry)
      ?? (outer.model !== LIVE_MODEL && paid ? `${lease.provider}: only Flash 1214 may use the official balance` : undefined)
      ?? (record.auxiliary && paid ? `${lease.provider}: auxiliary requests may not use a paid route` : undefined)
    const barred = policy !== undefined ? refusal(LIVE_CODES.ENDPOINT, policy)
      : gateOff() ?? (record.signal.aborted ? aborted(record.signal) : undefined)
    if (barred !== undefined) { yield unsent(barred); return undefined }
    const cat = registry.get(lease.route)?.catalog
    const specCap = cat?.modelSpecs && Object.hasOwn(cat.modelSpecs, lease.model) ? cat.modelSpecs[lease.model]?.maxTokens : undefined
    const routeCap = specCap ?? maxOutputCapOf(lease.route, registry.get(lease.route)?.quota ?? lease.baseURL)
    const maxTokens = Math.min(approved.maxTokens, paid ? PAID_MAX_OUTPUT : routeCap ?? LIVE_MAX_OUTPUT, lease.maxTokens ?? LIVE_MAX_OUTPUT)
    let requested: LlmCallConfig = { provider: lease.provider, model: lease.model, ...approved, maxTokens }
    const asked = outer.reasoningEffort === undefined ? undefined : String(outer.reasoningEffort)
    let effort: { effort?: string; note?: string } = {}
    const prepOutcome = await waitFor(
      ctx.llm.prepareCall(requested, record.signal, (controls, model) => {
        const levels = lineLevels(model.reasoning)
        // M-08: short auxiliary requests (e.g. session-title) turn thinking off when the subscription line supports 'off'.
        effort = asked === undefined && step.shortAux && !paid && levels.includes('off')
          ? { effort: 'off' } : lineEffort(asked, levels, messagesLine || !paid, !record.auxiliary)
        const limit = Math.min(maxTokens, model.defaultMaxTokens ?? maxTokens)
        if (limit !== maxTokens) requested = { ...requested, maxTokens: limit }
        const bounded = limit === maxTokens ? controls : { ...controls, maxTokens: limit }
        return effort.effort === undefined ? bounded : { ...bounded, reasoningEffort: effort.effort as ReasoningEffortId }
      }).then(prepared => ({ prepared }), (error: unknown) => ({ error })),
      { signal: record.signal },
    )
    if (typeof prepOutcome === 'symbol') { yield unsent(aborted(record.signal)); return undefined }
    if ('error' in prepOutcome) {
      if (prepOutcome.error instanceof TypeError) hooks?.noteDifference?.('host_api_changed', 'dsh', 'ctx.llm.prepareCall', 'TypeError')
      const fact = heard(failureOf(prepOutcome.error))
      if (NO_MODEL_CODES.has(fact.code) && !record.signal.aborted && !live.disposed) {
        settle(live, record, 'refused', undefined, undefined, 'model')
        return { finish: terminal(fact), endpointId: lease.endpointId, route: lease.route, paused: true, exclude: true }
      }
      yield unsent(record.signal.aborted ? aborted(record.signal) : terminal(fact))
      return undefined
    }
    const { prepared } = prepOutcome
    if (!prepared?.config || typeof prepared.stream !== 'function') {
      hooks?.noteDifference?.('host_api_changed', 'dsh', 'prepareCall -> {config,stream}', describeShape(prepared))
    }
    if (effort.effort !== undefined) requested = { ...requested, reasoningEffort: effort.effort as ReasoningEffortId }
    const problem = preparedProblem(prepared, requested, registry.get(lease.route)?.core === true)
    if (problem === undefined && effort.note !== undefined && !record.auxiliary) {
      try { lease.effort?.(effort.note, effort.effort) } catch { /* telemetry cannot alter dispatch */ }
    }
    const late = record.signal.aborted ? aborted(record.signal)
      : live.disposed || scope.closed ? refusal(LIVE_CODES.CLOSED, 'the logical call ended before this subscription send')
      : gateOff()
    if (late !== undefined) { yield unsent(late); return undefined }
    if (problem !== undefined) {
      const reason = { code: LIVE_CODES.CAPABILITY, message: `${lease.provider}/${lease.model}: ${problem}` }
      const finish = unsent(problem.startsWith('context window ') ? terminal(tell(reason, { own: SMALL_WINDOW })) : refusal(reason.code, reason.message))
      if (paid && requested.reasoningEffort === undefined && prepared.config.reasoningEffort !== undefined) {
        yield finish
        return undefined
      }
      return { finish, endpointId: lease.endpointId, route: lease.route, exclude: true }
    }
    const keepImages = prepared.inputModalities?.includes('image') === true && ctx.get('attachments') !== undefined
      && !(paid && unseenImage(outer.messages) === 'turn') && !messagesLine
    const history = projectLiveHistory(paid && keepImages ? offloadSeenImages(outer.messages) : outer.messages, lease, { keepImages })
    record.requestMessages = history.messages
    const request = innerRequest(outer, prepared.config, history.messages, record)
    inner = record.request = request
    tickets.set(request, record)
    const first = firstWord(live, lease, readingMs(history.messages), step.silence)
    try {
      iterator = context.run(record, () => prepared.stream(request)[Symbol.asyncIterator]())
    } catch (error: unknown) {
      exhausted = true
      const fact = heard(failureOf(error)), own = gateFailure(record)
      settle(live, record, endedState(record, fact.code))
      yield record.signal.aborted && isAbortOverridableGate(own) ? aborted(record.signal) : terminal(own ?? fact, record.signal)
      return undefined
    }
    const source = iterator, pendingShells: StreamChunk[] = []
    const end = (chunk: FinishChunk) => conclude(live, gate, record, chunk, outputCommitted, billedUsage, usage, pendingShells, history.stripped, history.origins)
    const box: { next?: Promise<IteratorResult<StreamChunk>> } = {}
    while (true) {
      const timeoutMs = outputCommitted ? hooks?.streamStallTimeoutMs ?? STREAM_STALL_TIMEOUT_MS : first.ms()
      let next: IteratorYieldResult<StreamChunk> | typeof TIMEOUT | undefined, thrown: LlmFailure | undefined
      try {
        // A stream of synchronously resolved empty reads can starve the timer queue.
        const read = timeoutMs <= 0 ? TIMEOUT : await nextChunk(live, record, source, timeoutMs, box)
        if (read === STOPPED) throw record.signal.reason
        if (read !== TIMEOUT && read.done === true) exhausted = true
        else next = read
      } catch (error: unknown) {
        exhausted = !record.signal.aborted
        thrown = heard(failureOf(error))
      }
      if (next === undefined) {
        if (gateStopped(record)) return yield* end(gateFinish(record))
        const fact = thrown ?? { code: 'STREAM_CLOSED', message: `${lease.provider}/${lease.model} ended without a terminal finish` }
        if (!outputCommitted && !billedUsage && !record.signal.aborted && !live.disposed && record.approved) {
          return yield* end(terminal(fact))
        }
        const state = endedState(record, fact.code), own = !record.approved || fact.code === 'REQUEST_HEADERS' ? gateFailure(record) : undefined
        settle(live, record, state, usage)
        if (usage !== undefined) yield usage
        yield record.signal.aborted && isAbortOverridableGate(own) ? aborted(record.signal) : broken(live, record, terminal(own ?? fact, record.signal), state)
        return undefined
      }
      if (next === TIMEOUT) {
        if (!outputCommitted && first.more()) continue
        const firstWait = !outputCommitted, limitSec = Math.max(1, Math.round((firstWait ? first.elapsed() : timeoutMs) / 1_000))
        const own = firstWait ? [`${LINE}连接后 ${limitSec} 秒没有开始回答，已经断开`, '请稍后再发'] as const
          : [`回答到一半断开了（${limitSec} 秒没有新内容）`, `请稍后${GO_ON_OR}`] as const
        const message = `${lease.provider}/${lease.model}: ${own[0].replace(LINE, '')}`
        stop.abort(Object.assign(new Error(message), { name: 'TimeoutError' }))
        settle(live, record, record.approved ? 'unknown' : 'unsent', usage)
        const finish: FinishChunk = { type: 'finish', reason: { kind: 'error', failure: tell({ code: 'TIMEOUT', message }, { own }) } }
        if (firstWait && (!billedUsage || !paid) && record.approved && !scope.signal.aborted && !live.disposed) {
          return {
            ...usage === undefined ? {} : { usage }, finish, endpointId: lease.endpointId, route: lease.route,
            silent: usage === undefined && pendingShells.length === 0, exclude: first.usual(),
          }
        }
        if (usage !== undefined) yield usage
        yield broken(live, record, finish, record.approved ? 'unknown' : 'unsent')
        return undefined
      }
      const chunk = next.value, useful = isUsefulChunk(chunk)
      if (useful || (chunk.type === 'finish' && (chunk.reason.kind !== 'error' || chunk.reason.failure.status !== undefined))) {
        lease.alive?.()
        live.heardAt = Date.now()
      }
      if (!KNOWN_CHUNKS.has((chunk as { type?: unknown })?.type as string)) {
        hooks?.noteDifference?.('schema_changed', lease.route, 'known StreamChunk', describeShape(chunk))
      }
      if (chunk.type === 'finish') {
        exhausted = true
        await letGo(live, record, source, CLOSE_WAIT_MS)
        const { reason } = chunk
        return yield* end(messagesLine && 'failure' in reason ? { ...chunk, reason: { ...reason, failure: loginFailure(reason.failure) } } : chunk)
      }
      if (!record.approved) { yield unverified(live, record, 'streamed', undefined, true); return undefined }
      if (chunk.type === 'usage') {
        usage = chunk
        if (Object.values(chunk.usage).some(n => typeof n === 'number' && n > 0)) billedUsage = true
        continue
      }
      if (!outputCommitted) {
        if (!useful) {
          if (chunk.type === 'block-start' || chunk.type === 'block-end') {
            if (pendingShells.length === MAX_PENDING_SHELLS) pendingShells.length = 0
            pendingShells.push(chunk)
          }
          continue
        }
        if (record.firstTokenAt === undefined) record.firstTokenAt = performance.now()
        outputCommitted = true
        for (const shell of pendingShells) yield shell
        pendingShells.length = 0
      }
      yield chunk
    }
  } finally {
    if (inner !== undefined) tickets.delete(inner)
    if (iterator !== undefined && !exhausted) {
      stop.abort(closedError('the logical consumer stopped reading this subscription send'))
      void letGo(live, record, iterator, 0)
    }
    if (!record.settled) settle(live, record, record.approved ? 'cancelled' : 'unsent', usage)
    attempts.delete(record)
  }
}
