/** Pure policy validation, failure judgment, lease settlement, and diagnostics helpers extracted from `send.ts`. */
import { ACCOUNT_URL, MESSAGES_PROVIDERS } from './account-line.ts'
import { isAllowedChannel, isLiveRouteId, isOfficialBalanceRoute, type ChannelRegistry } from './channels.ts'
import { LIVE_CONTEXT_WINDOW } from './compaction.ts'
import { LIVE_PROVIDER, type LiveLease, type LiveRefusalReason, type LiveRequestMetrics } from './contracts.ts'
import { closedError, refusal } from './endings.ts'
import {
  CONNECT_FAILURE, GO_ON_OR, LIVE_CODES, NO_REPLY, classify429, line400, mustPay, publicFailureCode, tell, toldOf,
} from './failures.ts'
import { LIVE_STEP_RETRIES } from './flash-model.ts'
import { isSimulationProvider, type FinishChunk } from './history.ts'
import { billingOf, type Live, type LiveAttempt } from './live-state.ts'
import { paidStepState } from './paid-steps.ts'
import { ACCOUNT_PROVIDER, DEEPSEEK_PROVIDER } from './profiles/builtin.ts'
import { planQuotaRest, quotaRetryMs } from './retry-hint.ts'
import { normalizeBaseURL } from './send-gate.ts'
import type { GenerateOptions, LlmCallConfig, LlmFailure, PreparedLlmCall, RequestMessage, StreamChunk, UsageChunk } from './send-types.ts'

export const FIRST_TOKEN_TIMEOUT_MS = 45_000
export const STREAM_STALL_TIMEOUT_MS = 90_000
export const PAID_MAX_OUTPUT = 65_536
export const SILENT_TRY_MS = 6_000
export const REACH_GRACE_MS = 3_000
export const CLOSE_WAIT_MS = 1_000
export const MAX_PENDING_SHELLS = 64
const MAX_BROKEN_STEPS = 256

const KNOWN_HTTP = new Set([400, 401, 402, 403, 404, 408, 410, 413, 422, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 529, 530])
export const KNOWN_CHUNKS = new Set(['block-start', 'text-delta', 'reasoning-delta', 'tool-call-delta', 'block-end', 'usage', 'finish'])
const REQUEST_CODES: ReadonlySet<string> = new Set(['CONTEXT_WINDOW_EXCEEDED', 'INVALID_REQUEST', 'INVALID_TOOL_ARGUMENTS'])
/** DSH's own final word on a request: the same step sent again gets the same answer, so it is no broken stream. */
const FINAL_CODES: ReadonlySet<string> = new Set([
  ...REQUEST_CODES, 'CONTENT_REFUSED', 'ACCOUNT_SIGN_IN_REQUIRED', 'UNSUPPORTED_CONTENT', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL',
  'CLIENT_UPGRADE_REQUIRED', 'MODEL_UNSUPPORTED',
])
/** This DSH cannot use the model on this line. Another line may have it. */
export const NO_MODEL_CODES: ReadonlySet<string> = new Set(['CLIENT_UPGRADE_REQUIRED', 'MODEL_UNSUPPORTED', 'UNKNOWN_MODEL'])
const IN_BAND_REFUSAL_CODES: ReadonlySet<string> = new Set(['RATE_LIMIT', 'QUOTA', 'ACCOUNT_QUOTA'])
const REFUSED_OUTRIGHT: ReadonlySet<number> = new Set([401, 402, 403, 404, 410, 429, 503, 529])
const STATUS_PAUSE: Readonly<Record<number, LiveRefusalReason | undefined>> = { 401: 'auth', 403: 'permission', 404: 'model', 410: 'model' }
export const OFFICIAL_SPENT = ['官方余额不足，已自动关闭', '请等订阅能用了再发，或充值后重新打开官方余额'] as const

/** Route names of the official pay-as-you-go API, refused unless explicitly paidApproved on the official channel. */
export const OFFICIAL_PROVIDERS: ReadonlySet<string> = new Set([DEEPSEEK_PROVIDER, 'deepseek-official', ACCOUNT_PROVIDER])
/** The line certainly did not take this send, so it cost nothing. One that reported usage first may have charged for it. */
export const notTaken = (f: LlmFailure): boolean => f.status !== undefined && REFUSED_OUTRIGHT.has(f.status) && toldOf(f).charged !== true

export type LeaseResult = Parameters<LiveLease['finish']>[0]
export type LeaseState = LeaseResult['state']
export type StepFacts = { key: string; silence?: { since: number; by: number }; shortAux?: boolean }

function safeReasonCode(error: unknown): string {
  if (error instanceof TypeError) return 'TYPE_ERROR'
  if (error instanceof RangeError) return 'RANGE_ERROR'
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return error.name === 'AbortError' ? 'ABORTED' : 'TIMEOUT'
  return 'ROUTER_FINISH_FAILED'
}

export const isAbortOverridableGate = (own: LlmFailure | undefined): boolean =>
  own === undefined || own.code === LIVE_CODES.CLOSED || own.code === LIVE_CODES.NOT_ADMITTED

const positive = (v: number | undefined): number | undefined =>
  v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined

export function leasePolicyProblem(lease: LiveLease, registry: ChannelRegistry): string | undefined {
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

export function preparedProblem(prepared: PreparedLlmCall, requested: LlmCallConfig, core: boolean): string | undefined {
  const c = prepared.config
  if (c.provider !== requested.provider || c.model !== requested.model) return 'the prepared call names another provider or model than the lease'
  // As on the Messages gate, the host may shrink the allowance to fit the remaining context.
  if (typeof c.maxTokens !== 'number' || !Number.isSafeInteger(c.maxTokens) || c.maxTokens < 1 || c.maxTokens > (requested.maxTokens ?? 0)) {
    return 'the route changed the output cap'
  }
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

export function innerRequest(outer: GenerateOptions, config: LlmCallConfig, messages: readonly RequestMessage[], attempt: LiveAttempt): GenerateOptions {
  const rest: Partial<GenerateOptions> = { ...outer }
  for (const k of ['provider', 'model', 'reasoningEffort', 'temperature', 'maxTokens', 'stop', 'signal', 'messages'] as const) delete rest[k]
  return Object.freeze({
    ...rest, ...config, messages: messages as RequestMessage[], signal: attempt.signal,
    ...attempt.auxiliary ? { subscriptionOnly: true, allowOfficialFallback: false } : {},
    sessionId: attempt.sessionId as GenerateOptions['sessionId'],
  })
}

export function isUsefulChunk(chunk: StreamChunk): boolean {
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') return chunk.text.length > 0
  if (chunk.type === 'tool-call-delta') return true
  if (chunk.type === 'block-start') return chunk.blockType !== 'text' && chunk.blockType !== 'reasoning'
  if (chunk.type === 'block-end') return (chunk.block.type !== 'text' && chunk.block.type !== 'reasoning') || chunk.block.text.length > 0
  return false
}

export const endedState = (a: LiveAttempt, code: string | undefined): LeaseState =>
  !a.approved || (a.headerCalls === 1 && code === 'REQUEST_HEADERS') ? 'unsent' : a.signal.aborted ? 'cancelled' : 'unknown'

/** Attach route-scoped classification flags (official, 402 quota exemption, plan hints) onto a failure copy. */
export function tagRouteFailure(live: Pick<Live, 'registry'>, attempt: Pick<LiveAttempt, 'lease'>, failure: LlmFailure, paid: boolean): LlmFailure {
  const ch = live.registry.get(attempt.lease.route), cat = ch?.catalog
  const planCodes = !paid ? cat?.quotaErrorCodes : undefined
  const planErrorHints = !paid && Boolean(ch?.planErrorHints || cat?.planErrorHints)
  if (!paid && !planCodes && !planErrorHints) return failure
  return tell({ ...failure }, { ...paid && { official: true as const }, ...planCodes && { planCodes }, ...planErrorHints && { planErrorHints: true as const } })
}

export function judge(live: Live, attempt: LiveAttempt, rawFailure: LlmFailure, outputCommitted: boolean, billedUsage: boolean, paid: boolean): {
  state: LeaseState; reason?: LiveRefusalReason; retryMs?: number; again: boolean; exclude?: boolean; elsewhere?: boolean; paused?: boolean; silent?: boolean; ofModel?: true; contextOverflow?: true
} {
  const failure = tagRouteFailure(live, attempt, rawFailure, paid)
  const { code, status } = failure, retryMs = positive(failure.providerRetryAfterMs), wait = retryMs === undefined ? {} : { retryMs }
  const auth = code === 'MISSING_CREDENTIAL' || code === 'INVALID_CREDENTIAL' || code === 'ACCOUNT_SIGN_IN_REQUIRED'
  const model = NO_MODEL_CODES.has(code)
  // Credentials and model availability can be checked before the adapter asks for headers.
  if (!attempt.approved && (attempt.gate !== undefined || !(auth || model))) {
    if (attempt.gate && toldOf(attempt.gate).paymentHold) {
      return { state: 'unsent', again: !outputCommitted && !billedUsage, exclude: true }
    }
    const g = attempt.gate?.code
    return g === undefined || g === LIVE_CODES.CLOSED ? { state: 'unsent', again: false }
      : g === LIVE_CODES.NOT_ADMITTED ? { state: 'unsent', again: true } : { state: 'refused', again: true, exclude: true }
  }
  if (attempt.headerCalls > 1) return { state: endedState(attempt, code), again: false }
  if (code === 'REQUEST_HEADERS') return { state: 'unsent', again: false }
  if (code === 'CONTEXT_WINDOW_EXCEEDED') return { state: 'refused', reason: 'request', again: false, contextOverflow: true }
  if (code === 'INVALID_TOOL_ARGUMENTS' || code === 'CONTENT_REFUSED') return { state: 'refused', reason: 'request', again: false }
  if (paid && !(attempt.scope.signal.aborted && status === undefined) && (code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || mustPay(failure))) {
    return outputCommitted ? { state: 'refused', reason: 'billing', again: false } : { state: 'refused', reason: 'billing', again: true, paused: true }
  }
  if (attempt.scope.signal.aborted && status === undefined) return { state: 'cancelled', again: false }
  if (auth || model) return {
    state: 'refused', reason: auth ? 'auth' : 'model', again: !outputCommitted && !billedUsage, paused: true, ...model && { exclude: true },
  }
  if (outputCommitted) return { state: 'unknown', again: false }
  const planRest = paid ? undefined : planQuotaRest(live, attempt, failure)
  if (planRest?.ofModel && status === 404) return { state: 'refused', reason: 'model', ...planRest, again: true, paused: true }
  if (planRest) return { state: 'refused', reason: 'quota', ...planRest, again: true, exclude: true }
  if (mustPay(failure)) return { state: 'refused', reason: 'billing', again: true, exclude: true }
  if (status !== undefined) {
    const line = line400(failure), paused = line === 'upstream' || line === 'request' ? undefined : line ?? STATUS_PAUSE[status]
    if (paused !== undefined) return { state: 'refused', reason: paused, again: true, paused: true }
    if (status === 429) {
      const reason = classify429(failure)
      const delay = retryMs ?? (reason === 'quota' ? quotaRetryMs(live, attempt, failure.message) : undefined)
      return { state: 'refused', reason, ...delay === undefined ? {} : { retryMs: delay }, again: true }
    }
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
  retryMs?: number, reason?: LiveRefusalReason, metrics?: LiveRequestMetrics, detail?: Pick<LeaseResult, 'ofModel' | 'contextOverflow' | 'outputLimited'>,
): void {
  if (attempt.settled) return
  attempt.settled = true
  const result: LeaseResult = {
    state, ...usage === undefined ? {} : { usage: { ...usage.usage } }, ...retryMs === undefined ? {} : { retryMs },
    ...reason === undefined ? {} : { reason }, ...metrics === undefined ? {} : { metrics },
    ...detail?.ofModel && { ofModel: true }, ...detail?.contextOverflow && { contextOverflow: true },
    ...detail?.outputLimited && { outputLimited: true },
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

export function broken(live: Live, attempt: LiveAttempt, finish: FinishChunk, state: LeaseState): FinishChunk {
  if (finish.reason.kind !== 'error' || state !== 'unknown' || attempt.auxiliary || attempt.scope.signal.aborted || live.disposed) return finish
  const { brokenSteps, isPaid, ledger } = live, f = finish.reason.failure
  if (f.status !== undefined || f.code.startsWith('SMART_FLASH_LIVE_') || FINAL_CODES.has(f.code)) return finish
  const last = brokenSteps.get(attempt.sessionId), sameStep = last?.key === attempt.step ? last : undefined
  const count = (sameStep?.count ?? 0) + 1, official = isPaid(attempt.lease)
  const officialApproved = (official && attempt.approved) || sameStep?.officialApproved === true
  brokenSteps.delete(attempt.sessionId)
  brokenSteps.set(attempt.sessionId, { key: attempt.step, count, endpointId: attempt.lease.endpointId, route: attempt.lease.route, officialApproved })
  if (brokenSteps.size > MAX_BROKEN_STEPS) {
    const oldest = brokenSteps.keys().next().value
    if (oldest !== undefined) brokenSteps.delete(oldest)
  }
  const again = count <= LIVE_STEP_RETRIES, what = toldOf(f).own?.[0] ?? '回答到一半断开了'
  const own = again ? [what, '会自动重来这一步，不用重发'] as const
    : [`${what}，自动重来 ${LIVE_STEP_RETRIES} 次还是断开`, `输入框上方有「待继续的目标」时，点目标条右侧的 ▶（恢复目标），否则请稍后${GO_ON_OR}`] as const
  // A gate-approved official attempt on this step can have incurred charges even if the journal is unreadable.
  const paid = !again && (officialApproved || paidStepState(ledger, attempt.sessionId, attempt.step) === 'marked')
    ? { paid: true, ...official ? { official: true } as const : {} } as const : {}
  const { providerRetryAfterMs: _wait, ...rest } = f
  return { type: 'finish', reason: { kind: 'error', failure: tell({ ...rest, code: again ? LIVE_CODES.BROKEN : 'STREAM_CLOSED' }, { own, from: f, ...paid }) } }
}

export function unverified(live: Live, attempt: LiveAttempt, how: string, usage?: UsageChunk, running = false): FinishChunk {
  const { provider, model } = attempt.lease
  if (running) attempt.stop.abort(closedError('the subscription route answered without passing the header gate'))
  settle(live, attempt, 'unknown', usage)
  live.ctx.logger.warn(`smart-flash-live: ${provider} ${how} without passing the header gate${running ? '; stopped' : ''}`)
  if (MESSAGES_PROVIDERS.has(provider)) live.hooks?.messagesGate?.broken('a send went out without the gate')
  return refusal(LIVE_CODES.UNVERIFIED, `${provider}/${model} answered without passing the subscription gate${running ? '; the stream was stopped' : ''}`)
}

export function noteUpstreamDiff(live: Live, attempt: LiveAttempt, f: LlmFailure): void {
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
