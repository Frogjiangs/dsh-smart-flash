/** One physical send: prepare, verify via send-gate, stream, enforce watchdogs, and settle the lease exactly once.
 * Tracks outputCommitted separately from billedUsage so early usage chunks never corrupt pendingShells/TTFT or block
 * pre-output refusals, while drop-after-usage remains non-replayed. */
import type {
  GenerateOptions, LlmCallConfig, LlmFailure, PreparedLlmCall, ReasoningEffortId, RequestMessage, StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { ACCOUNT_URL, MESSAGES_PROVIDERS } from './account-line.ts'
import { isAllowedChannel, isLiveRouteId, isOfficialBalanceRoute, type ChannelRegistry } from './channels.ts'
import { LIVE_CONTEXT_WINDOW, LIVE_MAX_OUTPUT } from './compaction.ts'
import { LIVE_MODEL, LIVE_PROVIDER, type LiveLease, type LiveRefusalReason, type LiveRequestMetrics } from './contracts.ts'
import { describeShape } from './differences.ts'
import { aborted, closedError, failureOf, refusal, terminal } from './endings.ts'
import {
  CONNECT_FAILURE, GO_ON_OR, LINE, LIVE_CODES, NO_REPLY, classify429, line400, loginFailure, mustPay, publicFailureCode, tell, toldOf,
} from './failures.ts'
import { LIVE_STEP_RETRIES, lineEffort, lineLevels } from './flash-model.ts'
import {
  isSimulationProvider, isSuccess, liveFinish, offloadSeenImages, projectLiveHistory, unseenImage, type FinishChunk, type LiveOrigin,
} from './history.ts'
import { billingOf, type CallScope, type Live, type LiveAttempt } from './live-state.ts'
import { ACCOUNT_PROVIDER, DEEPSEEK_PROVIDER, maxOutputCapOf } from './profiles/builtin.ts'
import { readingMs, type Controls } from './request.ts'
import { gateKey, normalizeBaseURL, type SendGate } from './send-gate.ts'
import type { Deferred, UsageChunk } from './send-types.ts'
import { STOPPED, TIMEOUT, waitFor } from './wait-for.ts'

export const FIRST_TOKEN_TIMEOUT_MS = 45_000
export const STREAM_STALL_TIMEOUT_MS = 90_000
const PAID_MAX_OUTPUT = 65_536, SILENT_TRY_MS = 6_000, REACH_GRACE_MS = 3_000, CLOSE_WAIT_MS = 1_000, MAX_BROKEN_STEPS = 256

const KNOWN_HTTP = new Set([400, 401, 402, 403, 404, 408, 410, 413, 422, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 529, 530])
const KNOWN_CHUNKS = new Set(['block-start', 'text-delta', 'reasoning-delta', 'tool-call-delta', 'block-end', 'usage', 'finish'])
const REQUEST_CODES: ReadonlySet<string> = new Set(['CONTEXT_WINDOW_EXCEEDED', 'INVALID_REQUEST', 'INVALID_TOOL_ARGUMENTS'])
/** DSH's own final word on a request: the same step sent again gets the same answer, so it is no broken stream. */
const FINAL_CODES: ReadonlySet<string> = new Set([
  ...REQUEST_CODES, 'CONTENT_REFUSED', 'ACCOUNT_SIGN_IN_REQUIRED', 'UNSUPPORTED_CONTENT', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL',
  'CLIENT_UPGRADE_REQUIRED', 'MODEL_UNSUPPORTED',
])
/** This DSH cannot use the model on this line. Another line may have it. */
const NO_MODEL_CODES: ReadonlySet<string> = new Set(['CLIENT_UPGRADE_REQUIRED', 'MODEL_UNSUPPORTED', 'UNKNOWN_MODEL'])
const IN_BAND_REFUSAL_CODES: ReadonlySet<string> = new Set(['RATE_LIMIT', 'QUOTA', 'ACCOUNT_QUOTA'])
const REFUSED_OUTRIGHT: ReadonlySet<number> = new Set([401, 402, 403, 404, 410, 429, 503, 529])
const STATUS_PAUSE: Readonly<Record<number, LiveRefusalReason | undefined>> = { 401: 'auth', 403: 'permission', 404: 'model', 410: 'model' }
const OFFICIAL_SPENT = ['官方余额不足，已自动关闭', '请等订阅能用了再发，或充值后重新打开官方余额'] as const

/** Route names of the official pay-as-you-go API, refused unless explicitly paidApproved on the official channel. */
export const OFFICIAL_PROVIDERS: ReadonlySet<string> = new Set([DEEPSEEK_PROVIDER, 'deepseek-official', ACCOUNT_PROVIDER])
/** The line certainly did not take this send, so it cost nothing. One that reported usage first may have charged for it. */
export const notTaken = (f: LlmFailure): boolean => f.status !== undefined && REFUSED_OUTRIGHT.has(f.status) && toldOf(f).charged !== true

type LeaseResult = Parameters<LiveLease['finish']>[0]
type LeaseState = LeaseResult['state']
type StepFacts = { key: string; silence?: { since: number; by: number }; shortAux?: boolean }

function safeReasonCode(error: unknown): string {
  if (error instanceof TypeError) return 'TYPE_ERROR'
  if (error instanceof RangeError) return 'RANGE_ERROR'
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return error.name === 'AbortError' ? 'ABORTED' : 'TIMEOUT'
  return 'ROUTER_FINISH_FAILED'
}

const isAbortOverridableGate = (own: LlmFailure | undefined): boolean =>
  own === undefined || own.code === LIVE_CODES.CLOSED || own.code === LIVE_CODES.NOT_ADMITTED

const positive = (v: number | undefined): number | undefined =>
  v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined

function leasePolicyProblem(lease: LiveLease, registry: ChannelRegistry): string | undefined {
  if (lease.provider === LIVE_PROVIDER || isSimulationProvider(lease.provider)) return `the lease names non-physical route "${lease.provider}"`
  if (!isLiveRouteId(lease.route)) return `the lease names unknown subscription route "${String(lease.route)}"`
  const channel = registry.get(lease.route)
  if (!isAllowedChannel(channel)) return `${lease.provider}: route "${lease.route}" is not an allowed subscription or paid channel`
  const billing = billingOf(lease, registry)
  if (OFFICIAL_PROVIDERS.has(lease.provider) && (channel!.billing === 'subscription' || lease.paidApproved !== true)) {
    return `the lease names the official pay-as-you-go route "${lease.provider}"`
  }
  if (billing !== 'subscription' && (!isOfficialBalanceRoute(lease.route) || lease.paidApproved !== true)) {
    return `${lease.provider}: paid route is not enabled`
  }
  const normalized = normalizeBaseURL(lease.baseURL), messages = MESSAGES_PROVIDERS.has(lease.provider)
  if (messages || normalized === ACCOUNT_URL) {
    return messages && normalized === ACCOUNT_URL && isOfficialBalanceRoute(lease.route)
      ? undefined : `${lease.provider}: the lease pairs a provider with another provider's endpoint`
  }
  return channel!.approvedBaseURLs.includes(normalized)
    ? undefined : `${lease.provider}: the lease endpoint is not the approved ${lease.route} subscription endpoint`
}

function preparedProblem(prepared: PreparedLlmCall, requested: LlmCallConfig, core: boolean): string | undefined {
  const c = prepared.config
  if (c.provider !== requested.provider || c.model !== requested.model) return 'the prepared call names another provider or model than the lease'
  if (c.maxTokens !== requested.maxTokens) return 'the route changed the output cap'
  if (c.temperature !== requested.temperature) return 'the route changed the temperature'
  if (c.stop !== undefined) return 'the route added stop sequences'
  if (requested.reasoningEffort !== undefined) {
    if (c.reasoningEffort !== requested.reasoningEffort) return 'the route changed the reasoning effort'
  } else if (c.reasoningEffort !== undefined) {
    if (prepared.adapterDefaults.reasoningEffort !== true) return 'the route carries a reasoning effort the logical call did not ask for'
    if (!core && String(c.reasoningEffort) !== 'off') return 'the provider turns thinking on by default, which the logical call did not ask for'
  }
  const window = prepared.context?.contextWindow
  if (window === undefined) return 'the route states no context window'
  if (window < LIVE_CONTEXT_WINDOW) return `context window ${window} is below the logical ${LIVE_CONTEXT_WINDOW}`
  return prepared.inputModalities !== undefined && !prepared.inputModalities.includes('text') ? 'the route does not accept text' : undefined
}

function innerRequest(outer: GenerateOptions, config: LlmCallConfig, messages: readonly RequestMessage[], signal: AbortSignal): GenerateOptions {
  const rest: Partial<GenerateOptions> = { ...outer }
  for (const k of ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop', 'signal', 'messages'] as const) delete rest[k]
  return Object.freeze({ ...rest, ...config, messages: messages as RequestMessage[], signal })
}

function isUsefulChunk(chunk: StreamChunk): boolean {
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') return chunk.text.length > 0
  if (chunk.type === 'tool-call-delta') return true
  if (chunk.type === 'block-start') return chunk.blockType !== 'text' && chunk.blockType !== 'reasoning'
  if (chunk.type === 'block-end') return (chunk.block.type !== 'text' && chunk.block.type !== 'reasoning') || chunk.block.text.length > 0
  return false
}

const endedState = (a: LiveAttempt, code: string | undefined): LeaseState =>
  !a.approved || (a.headerCalls === 1 && code === 'REQUEST_HEADERS') ? 'unsent' : a.signal.aborted ? 'cancelled' : 'unknown'

function judge(attempt: LiveAttempt, failure: LlmFailure, outputCommitted: boolean, billedUsage: boolean, paid: boolean): {
  state: LeaseState; reason?: LiveRefusalReason; retryMs?: number; again: boolean; exclude?: boolean; elsewhere?: boolean; paused?: boolean; silent?: boolean
} {
  const { code, status } = failure, retryMs = positive(failure.providerRetryAfterMs), wait = retryMs === undefined ? {} : { retryMs }
  if (!attempt.approved) {
    const g = attempt.gate?.code
    return g === undefined || g === LIVE_CODES.CLOSED ? { state: 'unsent', again: false }
      : g === LIVE_CODES.NOT_ADMITTED ? { state: 'unsent', again: true } : { state: 'refused', again: true, exclude: true }
  }
  if (attempt.headerCalls > 1) return { state: endedState(attempt, code), again: false }
  if (code === 'REQUEST_HEADERS') return { state: 'unsent', again: false }
  if (code === 'CONTEXT_WINDOW_EXCEEDED' || code === 'INVALID_TOOL_ARGUMENTS' || code === 'CONTENT_REFUSED') return { state: 'refused', reason: 'request', again: false }
  if (paid && !(attempt.scope.signal.aborted && status === undefined) && (code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || mustPay(failure))) {
    return outputCommitted ? { state: 'refused', reason: 'billing', again: false } : { state: 'refused', reason: 'billing', again: true, paused: true }
  }
  if (attempt.scope.signal.aborted && status === undefined) return { state: 'cancelled', again: false }
  if (code === 'ACCOUNT_SIGN_IN_REQUIRED') return { state: 'refused', reason: 'auth', again: !outputCommitted && !billedUsage, paused: true }
  if (outputCommitted) return { state: 'unknown', again: false }
  if (mustPay(failure)) return { state: 'refused', reason: 'billing', again: true, exclude: true }
  if (status !== undefined) {
    const line = line400(failure), paused = line === 'upstream' || line === 'request' ? undefined : line ?? STATUS_PAUSE[status]
    if (paused !== undefined) return { state: 'refused', reason: paused, again: true, paused: true }
    if (status === 429) return { state: 'refused', reason: classify429({ code, message: failure.message }), ...wait, again: true }
    if (status >= 500 || line === 'upstream') return { state: 'refused', reason: 'upstream', ...wait, again: true }
    if (status === 408 || status === 409) return { state: 'unknown', ...wait, again: true }
    if (line === 'request' || REQUEST_CODES.has(code) || status === 400 || status === 413 || status === 422) return { state: 'refused', reason: 'request', again: !paid, elsewhere: true }
    return { state: 'refused', ...wait, again: true, exclude: status >= 400 && status < 500 }
  }
  if (IN_BAND_REFUSAL_CODES.has(code)) return { state: 'refused', reason: classify429({ code, message: failure.message }), ...wait, again: true }
  if (billedUsage) return { state: 'unknown', again: false }
  if (code === 'EMPTY_RESPONSE') return { state: 'refused', reason: 'upstream', again: true }
  if (CONNECT_FAILURE.test(failure.message)) return { state: 'refused', reason: 'connect', again: true, silent: true }
  if (code === 'UNKNOWN') return { state: 'unknown', ...wait, again: false }
  return { state: 'unknown', ...wait, again: true, silent: NO_REPLY.test(failure.message) }
}

/** Return one lease exactly once; a router failure never escapes into the stream. */
export function settle(
  live: Live, attempt: LiveAttempt, state: LeaseState, usage?: UsageChunk,
  retryMs?: number, reason?: LiveRefusalReason, metrics?: LiveRequestMetrics,
): void {
  if (attempt.settled) return
  attempt.settled = true
  const result: LeaseResult = {
    state, ...usage === undefined ? {} : { usage: { ...usage.usage } }, ...retryMs === undefined ? {} : { retryMs },
    ...reason === undefined ? {} : { reason }, ...metrics === undefined ? {} : { metrics },
  }
  try { attempt.lease.finish(result) } catch (error: unknown) {
    live.ctx.logger.warn(`smart-flash-live: failed to return lease to router (code=${safeReasonCode(error)}, state=${state})`)
  }
}

/** Return a lease nothing was attempted on. */
export function returnUnused(live: Live, lease: unknown): void {
  const finish = (lease as { finish?: unknown } | null)?.finish
  if (typeof finish !== 'function') return
  try { (finish as LiveLease['finish']).call(lease, { state: 'unsent' }) } catch (error: unknown) {
    live.ctx.logger.warn(`smart-flash-live: failed to return unused lease to router (code=${safeReasonCode(error)})`)
  }
}

function broken(live: Live, attempt: LiveAttempt, finish: FinishChunk, state: LeaseState): FinishChunk {
  if (finish.reason.kind !== 'error' || state !== 'unknown' || attempt.auxiliary || attempt.scope.signal.aborted || live.disposed) return finish
  const { brokenSteps, isPaid, ledger } = live, f = finish.reason.failure
  if (f.status !== undefined || f.code.startsWith('SMART_FLASH_LIVE_') || FINAL_CODES.has(f.code)) return finish
  const last = brokenSteps.get(attempt.sessionId), count = last?.key === attempt.step ? last.count + 1 : 1
  brokenSteps.delete(attempt.sessionId)
  brokenSteps.set(attempt.sessionId, { key: attempt.step, count, endpointId: attempt.lease.endpointId, route: attempt.lease.route })
  if (brokenSteps.size > MAX_BROKEN_STEPS) {
    const oldest = brokenSteps.keys().next().value
    if (oldest !== undefined) brokenSteps.delete(oldest)
  }
  const again = count <= LIVE_STEP_RETRIES, what = toldOf(f).own?.[0] ?? '回答到一半断开了'
  const own = again ? [what, '会自动重来这一步，不用重发'] as const
    : [`${what}，自动重来 ${LIVE_STEP_RETRIES} 次还是断开`, `输入框上方有「待继续的目标」时，点目标条右侧的 ▶（恢复目标），否则请稍后${GO_ON_OR}`] as const
  const paid = !again && ledger.has(attempt.sessionId, attempt.step)
    ? { paid: true, ...isPaid(attempt.lease) ? { official: true } as const : {} } as const : {}
  const { providerRetryAfterMs: _wait, ...rest } = f
  return { type: 'finish', reason: { kind: 'error', failure: tell({ ...rest, code: again ? LIVE_CODES.BROKEN : 'STREAM_CLOSED' }, { own, from: f, ...paid }) } }
}

function unverified(live: Live, attempt: LiveAttempt, how: string, usage?: UsageChunk, running = false): FinishChunk {
  const { provider, model } = attempt.lease
  if (running) attempt.stop.abort(closedError('the subscription route answered without passing the header gate'))
  settle(live, attempt, 'unknown', usage)
  live.ctx.logger.warn(`smart-flash-live: ${provider} ${how} without passing the header gate${running ? '; stopped' : ''}`)
  if (MESSAGES_PROVIDERS.has(provider)) live.hooks?.messagesGate?.broken('a send went out without the gate')
  return refusal(LIVE_CODES.UNVERIFIED, `${provider}/${model} answered without passing the subscription gate${running ? '; the stream was stopped' : ''}`)
}

function noteUpstreamDiff(live: Live, attempt: LiveAttempt, f: LlmFailure): void {
  const note = live.hooks?.noteDifference
  if (!note || !attempt.approved || attempt.signal.aborted) return
  const route = attempt.lease.route
  const ownCode = f.code === 'ABORTED' || f.code === 'REQUEST_HEADERS' || f.code === 'TRANSPORT' || f.code.startsWith('SMART_FLASH_LIVE_')
  if (f.code === 'EMPTY_RESPONSE') note('schema_changed', route, 'HTTP 200 stream content', 'EMPTY_RESPONSE')
  else if (f.status !== undefined && !KNOWN_HTTP.has(f.status)) note('unknown_error', route, 'known HTTP status', 'HTTP_' + f.status)
  else if (f.status === undefined && publicFailureCode(f) === undefined && !FINAL_CODES.has(f.code) && !ownCode && !NO_REPLY.test(f.message)) {
    note('unknown_error', route, 'known error code', /^[A-Z_]{2,48}$/.test(f.code) ? f.code : 'UNKNOWN_CODE')
  }
}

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
    settle(live, attempt, 'ok', usage, undefined, undefined, metrics)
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
    const verdict = judge(attempt, reason.failure, outputCommitted, billedUsage, isPaid(lease))
    noteUpstreamDiff(live, attempt, reason.failure)
    settle(live, attempt, verdict.state, usage, verdict.retryMs, verdict.reason)
    const own = !attempt.approved || reason.failure.code === 'REQUEST_HEADERS' ? gateFailure(attempt) : undefined
    const spent = isPaid(lease) && verdict.reason === 'billing' ? tell({ ...reason.failure }, { own: OFFICIAL_SPENT }) : undefined
    const said = own ?? (isPaid(lease) && billedUsage ? tell(spent ?? { ...reason.failure }, { charged: true }) : spent)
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
  if (result !== TIMEOUT && result !== STOPPED) box.next = undefined
  return result
}

function firstWord(live: Live, lease: LiveLease, readMs: number, silence: { since: number; by: number } | undefined) {
  const { hooks } = live, startMs = hooks?.firstTokenTimeoutMs ?? FIRST_TOKEN_TIMEOUT_MS, usualMs = startMs + readMs, startedAt = Date.now()
  let shortMs = silence && Math.max(1, Math.min(Math.min(startMs, SILENT_TRY_MS) + readMs, silence.by - startedAt))
  let reached: boolean | undefined
  return {
    startedAt,
    ms: (reading: boolean): number => shortMs !== undefined || reading ? Math.max(1, startedAt + (shortMs ?? usualMs) - Date.now()) : usualMs,
    usual: (): boolean => shortMs === undefined,
    more(): boolean {
      if (silence === undefined || shortMs === undefined || Date.now() >= startedAt + usualMs) return false
      if (live.heardAt > silence.since || reached === true) { shortMs = undefined; return true }
      if (reached !== undefined || hooks?.reachable === undefined) return false
      reached = false
      void hooks.reachable(lease.endpointId).then(ok => { if (ok) { reached = true; live.heardAt = Date.now() } }, () => {})
      const grace = Math.min(REACH_GRACE_MS, silence.by - Date.now())
      if (grace > 0) shortMs = Date.now() - startedAt + grace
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
    scope, stop, signal: AbortSignal.any([scope.signal, stop.signal]),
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
    const maxTokens = Math.min(approved.maxTokens, paid ? PAID_MAX_OUTPUT : lease.maxTokens ?? maxOutputCapOf(lease.route, registry.get(lease.route)?.quota ?? lease.baseURL) ?? LIVE_MAX_OUTPUT)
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
    const late = problem !== undefined ? refusal(LIVE_CODES.CAPABILITY, `${lease.provider}/${lease.model}: ${problem}`)
      : record.signal.aborted ? aborted(record.signal)
      : live.disposed || scope.closed ? refusal(LIVE_CODES.CLOSED, 'the logical call ended before this subscription send')
      : gateOff()
    if (late !== undefined) { yield unsent(late); return undefined }
    const keepImages = prepared.inputModalities?.includes('image') === true && ctx.get('attachments') !== undefined
      && !(paid && unseenImage(outer.messages) === 'turn') && !messagesLine
    const history = projectLiveHistory(paid && keepImages ? offloadSeenImages(outer.messages) : outer.messages, lease, { keepImages })
    record.requestMessages = history.messages
    const request = innerRequest(outer, prepared.config, history.messages, record.signal)
    inner = record.request = request
    tickets.set(request, record)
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
    const first = firstWord(live, lease, readingMs(history.messages), step.silence)
    const box: { next?: Promise<IteratorResult<StreamChunk>> } = {}
    while (true) {
      const timeoutMs = outputCommitted ? hooks?.streamStallTimeoutMs ?? STREAM_STALL_TIMEOUT_MS : first.ms(box.next !== undefined)
      let next: IteratorYieldResult<StreamChunk> | typeof TIMEOUT | undefined, thrown: LlmFailure | undefined
      try {
        const read = await nextChunk(live, record, source, timeoutMs, box)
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
        const state = endedState(record, fact.code), own = !record.approved || fact.code === 'REQUEST_HEADERS' ? gateFailure(record) : undefined
        settle(live, record, state, usage)
        if (usage !== undefined) yield usage
        yield record.signal.aborted && isAbortOverridableGate(own) ? aborted(record.signal) : broken(live, record, terminal(own ?? fact, record.signal), state)
        return undefined
      }
      if (next === TIMEOUT) {
        if (!outputCommitted && first.more()) continue
        const firstWait = !outputCommitted, limitSec = Math.max(1, Math.round((firstWait ? Date.now() - first.startedAt : timeoutMs) / 1_000))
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
      const chunk = next.value
      lease.alive?.()
      if (chunk.type !== 'usage' && (chunk.type !== 'finish' || chunk.reason.kind !== 'error' || chunk.reason.failure.status !== undefined)) live.heardAt = Date.now()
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
        if (!isUsefulChunk(chunk)) { pendingShells.push(chunk); continue }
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
