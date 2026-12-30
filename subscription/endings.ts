/** How a step ends, in the one shape DSH takes: a `finish` that says error or aborted, and why. What the user reads is
 * made of these facts in failures.ts. */
import { LlmError, type LlmFailure } from '@deepseek-ai/dsh-llm'
import { isOfficialBalanceRoute } from './channels.ts'
import { CONNECT_FAILURE, GO_ON_OR, HOST_WORDED, LIVE_CODES, NO_REPLY, OURS, tell, toldOf } from './failures.ts'
import type { FinishChunk } from './history.ts'
import type { Deferred } from './send-types.ts'

/** What a request still queued or on its way is told when the plugin is turned off, updated or reloaded. */
export const UNLOADED = `${OURS[LIVE_CODES.CLOSED]!.join('。')}。`

const CALL_FAILED = 'Flash 1214 · 智能订阅 call failed'
const filled = (text: unknown): text is string => typeof text === 'string' && text.length > 0

/** Serializable facts of any thrown value, preferring an attached LlmFailure. */
export function failureOf(error: unknown, fallbackCode = 'UNKNOWN'): LlmFailure {
  const failure = (error as { failure?: LlmFailure } | null)?.failure
  if (typeof failure === 'object' && filled(failure?.message) && filled(failure.code)) return failure
  if (!(error instanceof Error)) return { message: String(error) || CALL_FAILED, code: fallbackCode }
  const code = (error as Error & { code?: unknown }).code
  const ownCode = filled(code) ? code : error.name === 'AbortError' ? 'ABORTED' : fallbackCode
  return tell({ message: error.message || CALL_FAILED, code: ownCode }, toldOf(error))
}

export function terminal(fact: LlmFailure, signal?: AbortSignal): FinishChunk {
  return {
    type: 'finish',
    reason: signal?.aborted === true || fact.code === 'ABORTED'
      ? { kind: 'aborted', failure: fact }
      : { kind: 'error', failure: fact },
  }
}

export function refusal(code: string, message: string): FinishChunk {
  return terminal({ code, message })
}

export function aborted(signal: AbortSignal): FinishChunk {
  const said = signal.reason instanceof Error ? signal.reason.message : ''
  return terminal({ code: 'ABORTED', message: said || 'Flash 1214 · 智能订阅 call aborted' })
}

export function closedError(message: string): LlmError {
  return LlmError.fromFailure({ code: LIVE_CODES.CLOSED, message })
}

/** The last upstream refusal of the step, and why no line took it after (waited past its deadline). */
export function handoverFailure(prior: Deferred, next: FinishChunk): FinishChunk {
  if (prior.finish.reason.kind !== 'error' || next.reason.kind !== 'error') return prior.finish
  const from = prior.finish.reason.failure, then = next.reason.failure
  if (toldOf(from).paymentHold) return prior.finish
  // A code DSH words itself would hide ours (「设置 → 模型」): the router's code goes instead, the status stays.
  const code = HOST_WORDED.has(from.code) ? then.code : from.code
  // Preserve the original code, status and text on "from" for public classification. "then" explains the failed handover.
  const official = isOfficialBalanceRoute(prior.route) ? { official: true } as const : {}
  return { type: 'finish', reason: { kind: 'error', failure: tell({ ...from, code, message: `${from.message}；${then.message}` }, { from, then, ...official }) } }
}

/** The redo of a step that already went to the official line once (it broke off, or the same step is asked again), with no subscription to take it: a code DSH offers 「继续生成」 for, so the user decides whether to pay again. */
export function continuable(end: FinishChunk): FinishChunk {
  if (end.reason.kind !== 'error') return end
  const f = end.reason.failure
  return terminal(tell({ ...f, code: 'STREAM_CLOSED' }, { from: toldOf(f).from ?? f, paid: true }))
}

/** No line answered the user's fresh message at all (every try failed to connect or stayed silent): say so in time, with
 * a code DSH offers 「继续生成」 for. */
export function offline(prior: Deferred): FinishChunk {
  const first = prior.finish.reason.kind === 'error' ? prior.finish.reason.failure.message : ''
  const refused = CONNECT_FAILURE.test(first) || NO_REPLY.test(first)
  const own = [refused ? '连不上服务商，可能是网络断了或代理不通'
    : '所有线路都没有回应，可能是网络断了或代理不通', `请检查网络后${GO_ON_OR}`] as const
  return terminal(tell({ code: 'TIMEOUT', message: own.join('。') }, { own }))
}
