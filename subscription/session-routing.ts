import {
  BLOCKING_AUX_PURPOSES, resolveEphemeralAuxSession,
  type EphemeralAuxSessionInput, type EphemeralAuxSessionResult,
} from './dsh-compat.mjs'

/** Real sessions keep the host's existing background policy. Only known tasks may run without a session. */
export function isBackgroundAuxiliary(purpose: string | undefined): boolean {
  return typeof purpose === 'string' && !BLOCKING_AUX_PURPOSES.has(purpose.trim().toLowerCase())
}

type SessionInput = Omit<EphemeralAuxSessionInput, 'allowedPurposes' | 'nextSeq'>

/** Resolve once before acquiring a seat. A caller cannot extend the task list or supply an ID generator. */
export function resolveSessionRouting(input: SessionInput): EphemeralAuxSessionResult {
  const { sessionId, purpose, subscriptionOnly, allowOfficialFallback, droppable, untilOffsetMs } = input
  const background = isBackgroundAuxiliary(purpose)
  return resolveEphemeralAuxSession({
    sessionId, purpose, subscriptionOnly, allowOfficialFallback,
    droppable: background && droppable !== false,
    untilOffsetMs: background ? 0 : untilOffsetMs,
  })
}
