/** The last check before one of our sends leaves this computer, and the only place that marks a step as paid.
 *
 * Two doors, one for each way to send: pi-ai's request headers (a line with an API key) and DSH's Messages request (the
 * DeepSeek login). Each checks that this very send was approved, then goes through send(): a step already paid for is
 * refused, the router has the last word, and only then is the step marked. Nothing after that can hold the send back. */
import { createHash } from 'node:crypto'
import type { PiAiRequestHeaderContext } from '@deepseek-ai/dsh-llm-pi-ai'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import {
  ACCOUNT_HOST, GATE_REFUSED_VALUE, GATE_STOP, MESSAGES_PROVIDERS, type MessagesHeaderRequest, type MessagesPrepareRequest,
} from './account-line.ts'
import { chatBaseURL, customBaseURL, isAllowedChannel, isOfficialBalanceRoute, needsPlanKey, type ChannelDescriptor } from './channels.ts'
import type { LiveLease, SendAuthorization } from './contracts.ts'
import { LIVE_CODES, PAYMENT_RECORD_BUSY, PAYMENT_RECORD_UNAVAILABLE, tell } from './failures.ts'
import type { FinishChunk } from './history.ts'
import type { Live, LiveAttempt } from './live-state.ts'
import { checkpointBusy } from './paid-checkpoint.ts'
import { probePaidStep, reservePaidStepWithToken, type PaidStepState } from './paid-steps.ts'
import { DEFAULT_SESSION_HEADER } from './profiles/builtin.ts'

export const SESSION_HEADER = DEFAULT_SESSION_HEADER

export const normalizeBaseURL = chatBaseURL

/** Stable, opaque per-session value of `x-opencode-session`; the local session id never leaves the host. */
export function sessionToken(sessionId: string): string {
  return 'dsh-' + createHash('sha256').update('smart-flash-live\u0000' + sessionId).digest('hex').slice(0, 32)
}

export function gateKey(provider: string, model: string, sessionId: string): string {
  return JSON.stringify([provider, model, sessionId])
}

// DSH supplies apiKey separately from profile headers. Pin the verified Bearer value on this
// request only (pi-ai passes request headers after SDK auth); reject conflicting host headers.
export function authorizeSend(ticket: { lease: LiveLease; authorize?: SendAuthorization }, headers: Headers, channel: ChannelDescriptor | undefined): boolean {
  if (!ticket.lease.verifyPlanKey) return !needsPlanKey(channel)
  const check = ticket.authorize
  delete ticket.authorize
  try { return check?.(headers, ticket.lease) === true } catch { return false }
}

export interface SendGate {
  gateFailure(attempt: LiveAttempt): LlmFailure | undefined
  gateStopped(attempt: LiveAttempt): boolean
  gateFinish(attempt: LiveAttempt): FinishChunk
}

export function installSendGate(live: Live): SendGate {
  const { ctx, registry, hooks, context, attempts, isPaid, ledger } = live

  /** The gate failure an attempt's logical stream reports instead of the transport's wrapper. */
  function gateFailure(attempt: LiveAttempt): LlmFailure | undefined {
    return attempt.gate === undefined ? undefined : { ...attempt.gate }
  }

  const messagesGate = hooks?.messagesGate
  /** Our gate stopped this attempt before it was sent (not the user, not an unload). */
  function gateStopped(a: LiveAttempt): boolean {
    return a.gate !== undefined && !a.approved && !a.scope.signal.aborted && !live.disposed
      && (a.stop.signal.reason as Record<PropertyKey, unknown> | undefined)?.[GATE_STOP] === true
  }
  function gateFinish(a: LiveAttempt): FinishChunk {
    return { type: 'finish', reason: { kind: 'error', failure: gateFailure(a) ?? { code: LIVE_CODES.UNVERIFIED, message: 'refused' } } }
  }
  /** The attempt a Messages request belongs to, when it is one of ours; anything else is left alone. */
  function messagesAttempt(): LiveAttempt | undefined {
    const a = context.getStore()
    return a !== undefined && MESSAGES_PROVIDERS.has(a.lease.provider) ? a : undefined
  }

  // Keep the public gate code, but distinguish a local payment hold from a provider rejecting a request.
  function paymentHold(a: LiveAttempt, state: PaidStepState | 'busy') {
    if (state === 'busy') return a.gate ??= tell({ code: LIVE_CODES.UNVERIFIED, message: 'The payment record is busy.' },
      { paymentHold: true, paymentBusy: true, own: PAYMENT_RECORD_BUSY })
    const message = state === 'unknown' ? 'Could not read the payment record.'
      : state === 'marked' ? 'This step may already have a payment record.' : 'Could not save the payment record.'
    return a.gate ??= tell({ code: LIVE_CODES.UNVERIFIED, message }, { paymentHold: true, own: state === 'unknown'
      ? PAYMENT_RECORD_UNAVAILABLE : state === 'marked'
      ? ['这一步可能已在其他窗口使用官方余额，本窗口没有发送', '请先查看其他窗口的回复，避免重复扣费']
      : ['暂时无法保存付款记录，本窗口没有发送', '请稍后再试，如仍失败请检查本机可用空间和写入权限'] })
  }

  /** The send itself, the same on both gates: a step goes to the official line once (marked here, before anything goes
   * out), and the router has the last word. Undefined: it may go; otherwise why not. */
  function send(a: LiveAttempt): LiveAttempt['gate'] {
    const p = a.lease.provider
    const paidLine = isPaid(a.lease)
    if (paidLine) {
      const state = probePaidStep(ledger, a.sessionId, a.step, 'reserve')
      if (state !== 'clear') return paymentHold(a, state)
    }
    let admitted = false
    try { admitted = a.lease.admit() === true } catch { admitted = false }
    if (!admitted) return { code: LIVE_CODES.NOT_ADMITTED, message: `${p}: the router withdrew this lease before sending` }
    if (paidLine) {
      try {
        const reserved = reservePaidStepWithToken(ledger, a.sessionId, a.step, true)
        if (!reserved.ok) return paymentHold(a, 'unknown')
        a.paidMarkAt = reserved.at
      } catch (error) {
        // A peer can claim the lock between our probe and BEGIN. Check for its payment
        // before yielding the seat. A clear read alone never excuses a failed write.
        const busy = checkpointBusy(error)
        const state = probePaidStep(ledger, a.sessionId, a.step, busy ? 'reserve' : 'probe')
        if (busy && (state === 'busy' || state === 'clear')) return paymentHold(a, 'busy')
        return paymentHold(a, state === 'busy' ? 'unknown' : state)
      }
    }
    a.approved = true
    a.sentAt = performance.now()
    return undefined
  }

  /** (A) DSH calls this before fetch for every Messages request. `undefined` = no opinion. A value refuses: it collides
   * with the body's own `model`, and DSH throws REQUEST_EXTENSION before anything is sent (DESIGN §3.2). Never throws. */
  function messagesPrepare(request: MessagesPrepareRequest): { value: string } | undefined {
    const a = messagesAttempt()
    if (a === undefined) return undefined
    const m = a.messages ??= { prepares: 0, ok: false }
    m.prepares++                                   // 第一行就计数：后面任何异常都只会让 header 拒绝
    m.ok = false
    const refuse = (code: string, message: string): { value: string } => {
      a.gate ??= { code, message }
      return { value: GATE_REFUSED_VALUE }
    }
    try {
      const p = a.lease.provider
      if (!attempts.has(a)) return refuse(LIVE_CODES.UNVERIFIED, `${p}: a send after its attempt ended was refused`)
      if (m.prepares > 1 || a.headerCalls > 0) return refuse(LIVE_CODES.UNVERIFIED, `${p}: a second send for one attempt was refused`)
      if (live.disposed || a.scope.closed || a.settled || a.signal.aborted) return refuse(LIVE_CODES.CLOSED, 'the logical call ended before this send')
      if (request.hostname.replace(/\.$/u, '').toLowerCase() !== ACCOUNT_HOST) return refuse(LIVE_CODES.ENDPOINT, `${p}: the request goes to another host; nothing was sent`)
      if (request.sessionId !== a.sessionId) return refuse(LIVE_CODES.UNLICENSED, `${p}: the send names another session`)
      const want = a.request, body = request.body, maxTokens = body['max_tokens']
      // DSH lowers the cap by itself when a long conversation leaves less room. Less than approved is fine, more never is.
      const capped = want?.maxTokens !== undefined && typeof maxTokens === 'number' && Number.isSafeInteger(maxTokens)
        && maxTokens >= 1 && maxTokens <= want.maxTokens
      if (want === undefined || body['model'] !== a.lease.model || !capped || body['stream'] !== true) {
        return refuse(LIVE_CODES.CAPABILITY, `${p}: the request differs from the approved one; nothing was sent`)
      }
      const thinking = (body['thinking'] as { type?: unknown } | null | undefined)?.type
      const sent = thinking === 'disabled' ? 'off' : (body['output_config'] as { effort?: unknown } | null | undefined)?.effort
      if (want.reasoningEffort === undefined || sent !== String(want.reasoningEffort)) {
        return refuse(LIVE_CODES.CAPABILITY, `${p}: the thinking level differs from the approved one; nothing was sent`)
      }
      m.ok = true
      return undefined
    } catch {
      return refuse(LIVE_CODES.UNVERIFIED, `${a.lease.provider}: the send could not be checked; nothing was sent`)
    }
  }

  /** (B) The last synchronous step before fetch(). A refusal aborts this attempt's own `stop`, which reaches the request's
   * signal at once, so fetch fails before connecting (DESIGN §3.3; DSH swallows a throw here). Always `undefined`. */
  function messagesHeader(request: MessagesHeaderRequest): undefined {
    const a = messagesAttempt()
    if (a === undefined) return undefined
    a.headerCalls++
    const p = a.lease.provider
    const stop = (code: string, message: string): undefined => {
      a.gate ??= { code, message }
      a.stop.abort(Object.assign(new Error(message), { [GATE_STOP]: true }))
      if (request.signal !== undefined && !request.signal.aborted) messagesGate?.broken('the refusal did not reach the request')
      return undefined
    }
    if (!attempts.has(a)) return stop(LIVE_CODES.UNVERIFIED, `${p}: a send after its attempt ended was refused`)
    if (a.headerCalls > 1 || a.messages?.prepares !== 1 || a.messages.ok !== true) return stop(LIVE_CODES.UNVERIFIED, `${p}: a second or unchecked send was refused`)
    if (live.disposed || a.scope.closed || a.settled || a.signal.aborted) return stop(LIVE_CODES.CLOSED, 'the logical call ended before this send')
    if (request.sessionId !== a.sessionId) return stop(LIVE_CODES.UNLICENSED, `${p}: the send names another session`)
    const no = send(a)
    return no === undefined ? undefined : stop(no.code, no.message)
  }

  messagesGate?.arm(ctx, { prepare: messagesPrepare, header: messagesHeader, excludeLog: () => messagesAttempt() !== undefined })

  /**
   * Final check at the last synchronous step before pi-ai dispatches one of our
   * attempts. Later listeners run first, so nothing after `admit()` can fail
   * except the host's attribution headers.
   */
  function gate(attempt: LiveAttempt, request: PiAiRequestHeaderContext, next: () => Headers): Headers {
    attempt.headerCalls++
    const refuse = (code: string, message: string, own?: readonly [string, string]): Error => {
      attempt.gate ??= own ? tell({ code, message }, { own }) : { code, message }
      return new Error(message)
    }
    if (attempt.headerCalls > 1) {
      throw refuse(LIVE_CODES.UNVERIFIED, `${attempt.lease.provider}: a second send for one subscription attempt was refused`)
    }
    if (live.disposed || attempt.scope.closed || attempt.settled || attempt.signal.aborted) {
      throw refuse(LIVE_CODES.CLOSED, 'the logical call ended before this subscription send')
    }
    const channel = registry.get(attempt.lease.route)
    const endpoint = channel?.custom ? customBaseURL(request.baseURL) : normalizeBaseURL(request.baseURL)
    const channelAllowed = isAllowedChannel(channel)
      && (channel!.billing === 'subscription'
        || (isOfficialBalanceRoute(attempt.lease.route) && attempt.lease.paidApproved === true))
    const endpointApproved = endpoint !== undefined && channelAllowed && channel!.approvedBaseURLs.includes(endpoint)
    if (endpoint !== normalizeBaseURL(attempt.lease.baseURL) || !endpointApproved) {
      throw refuse(LIVE_CODES.ENDPOINT,
        `${attempt.lease.provider}: the configured endpoint no longer matches the approved ${attempt.lease.route} subscription endpoint; nothing was sent`)
    }
    if (request.sessionId === undefined || String(request.sessionId) !== attempt.sessionId) {
      throw refuse(LIVE_CODES.UNLICENSED, `${attempt.lease.provider}: the send names another session`)
    }
    const headers = next()
    if (!authorizeSend(attempt, headers, channel)) throw refuse(LIVE_CODES.UNVERIFIED, 'The subscription credential could not be verified.',
      ['这次请求没有发出，所选账号的授权未通过检查', '请在「管理线路和账号」核对开关和授权后再试'])
    const sessionHeader = channel?.sessionHeader
    if (sessionHeader) headers.set(sessionHeader, sessionToken(attempt.sessionId))
    else headers.delete(SESSION_HEADER)
    const no = send(attempt)
    if (no !== undefined) throw refuse(no.code, no.message)
    return headers
  }

  // Prepended: the gate is the outermost listener, so it decides after every other contributor.
  ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    const attempt = context.getStore()
    const key = gateKey(request.provider, request.model, request.sessionId === undefined ? '' : String(request.sessionId))
    if (attempt === undefined) return next()
    if (!attempts.has(attempt)) {
      if (attempt.key !== key) return next()
      // Work an attempt started can outlive it; a send from it to the same route and session repeats its request.
      ctx.logger.warn(`smart-flash-live: ${attempt.lease.provider} refused a send made after its subscription attempt ended`)
      throw new Error(`${attempt.lease.provider}: a send after its subscription attempt ended was refused`)
    }
    if (attempt.key !== key) {
      const message = `${attempt.lease.provider}: the send names another provider, model or session`
      attempt.gate ??= { code: LIVE_CODES.UNLICENSED, message }
      throw new Error(message)
    }
    return gate(attempt, request, next)
  }, { prepend: true })

  return { gateFailure, gateStopped, gateFinish }
}
