/** Bounded in-memory deferred cancellation queue and async backoff for uncharged paid steps
 * whose SQLite checkpoint lock was momentarily busy (SQLITE_BUSY). Never persists to disk and
 * never overrides disk truth — conditional expectedAt guards against touching another window's mark. */
import { LIVE_CODES, PAYMENT_RECORD_BUSY, tell } from './failures.ts'
import type { Live, PendingCancel } from './live-state.ts'
import { probePaidStep, tryCancelPaidStep, type CancelOutcome, type PaidSteps } from './paid-steps.ts'
import type { Deferred } from './send-types.ts'
import { waitFor } from './wait-for.ts'

export const MAX_PENDING_CANCELS = 64
export const PENDING_CANCEL_TTL_MS = 30_000
export const CANCEL_BACKOFF_MS = [20, 40, 80, 120, 160, 200] as const
export const CANCEL_RETRY_WINDOW_MS = 620

/** Repeated lost races at BEGIN share a deadline and a backoff sequence, even after a successful probe. */
export const writerWindow = () => ({ deadline: Date.now() + 500, delays: [10, 20, 40, 80, 100, 120, 130] })

export async function afterWriter(
  read: () => ReturnType<typeof probePaidStep>,
  signal: AbortSignal,
  until: number,
  budget = writerWindow(),
): Promise<ReturnType<typeof probePaidStep>> {
  const deadline = Math.min(until, budget.deadline)
  while (budget.delays.length) {
    const ms = Math.min(budget.delays.shift()!, deadline - Date.now())
    if (ms <= 0 || signal.aborted) break
    await waitFor(undefined, { ms, signal })
    if (signal.aborted) break
    const state = read()
    if (state !== 'busy') return state
  }
  return 'busy'
}

export const cancelKeyOf = (sessionId: string, step: string): string => `${sessionId}\u0000${step}`

export function queuePendingCancel(
  pendingCancels: Map<string, PendingCancel>,
  sessionId: string,
  step: string,
  expectedAt: number | undefined,
  now = Date.now(),
): void {
  for (const [k, v] of pendingCancels) {
    if (v.expiresAt <= now) pendingCancels.delete(k)
  }
  const key = cancelKeyOf(sessionId, step)
  pendingCancels.delete(key)
  pendingCancels.set(key, { sessionId, step, expectedAt, expiresAt: now + PENDING_CANCEL_TTL_MS })
  while (pendingCancels.size > MAX_PENDING_CANCELS) {
    const oldest = pendingCancels.keys().next().value
    if (oldest === undefined) break
    pendingCancels.delete(oldest)
  }
}

export async function flushPendingCancel(
  ledger: PaidSteps,
  pendingCancels: Map<string, PendingCancel>,
  sessionId: string,
  step: string,
  signal: AbortSignal,
  budgetMs: number,
  skipInitial = false,
): Promise<CancelOutcome> {
  const key = cancelKeyOf(sessionId, step)
  const entry = pendingCancels.get(key)
  if (!entry) return 'done'
  const now = Date.now()
  if (now >= entry.expiresAt) {
    pendingCancels.delete(key)
    return 'failed'
  }
  const attempt = () => tryCancelPaidStep(ledger, entry.sessionId, entry.step, {
    expectedAt: entry.expectedAt,
    noWait: true,
  })
  if (!skipInitial) {
    const first = attempt()
    if (first !== 'busy') {
      pendingCancels.delete(key)
      return first
    }
  }
  if (budgetMs <= 0 || signal.aborted) return 'busy'
  const deadline = Math.min(entry.expiresAt, Date.now() + budgetMs)
  for (const delay of CANCEL_BACKOFF_MS) {
    if (signal.aborted) break
    const ms = Math.min(delay, deadline - Date.now())
    if (ms <= 0) break
    await waitFor(undefined, { ms, signal })
    if (signal.aborted) break
    const current = pendingCancels.get(key)
    if (current !== entry) return current ? 'busy' : 'done'
    if (Date.now() >= entry.expiresAt) {
      pendingCancels.delete(key)
      return 'failed'
    }
    const res = attempt()
    if (res !== 'busy') {
      pendingCancels.delete(key)
      return res
    }
  }
  return 'busy'
}

export function hasPendingCancel(live: Pick<Live, 'pendingCancels'>, ephemeral: boolean, sessionId: string, step: string): boolean {
  return !ephemeral && live.pendingCancels.size > 0 && live.pendingCancels.has(cancelKeyOf(sessionId, step))
}

/** Synchronous zero-microtask attempt to flush a queued cancellation when no backoff wait is desired. */
export function flushStepPendingCancelSync(
  live: Pick<Live, 'ledger' | 'pendingCancels'>, ephemeral: boolean, sessionId: string, step: string,
): CancelOutcome | undefined {
  if (ephemeral || live.pendingCancels.size === 0) return undefined
  const key = cancelKeyOf(sessionId, step), entry = live.pendingCancels.get(key)
  if (!entry) return undefined
  if (Date.now() >= entry.expiresAt) { live.pendingCancels.delete(key); return 'failed' }
  const res = tryCancelPaidStep(live.ledger, entry.sessionId, entry.step, { expectedAt: entry.expectedAt, noWait: true })
  if (res !== 'busy') live.pendingCancels.delete(key)
  return res
}

/** Synchronous fast path for cancelling an uncharged paid step without introducing an extra microtask. */
export function tryCancelNotTakenNow(
  live: Pick<Live, 'ledger'>, sessionId: string, step: string, expectedAt: number | undefined,
): CancelOutcome {
  return tryCancelPaidStep(live.ledger, sessionId, step, { expectedAt, noWait: true })
}

/** Async fallback invoked only when tryCancelNotTakenNow hits SQLITE_BUSY. */
export async function finishBusyNotTakenCancel(
  live: Pick<Live, 'ledger' | 'pendingCancels'>, sessionId: string, step: string,
  expectedAt: number | undefined, signal: AbortSignal, until: number,
): Promise<CancelOutcome> {
  queuePendingCancel(live.pendingCancels, sessionId, step, expectedAt)
  const budgetMs = Math.min(CANCEL_RETRY_WINDOW_MS, Math.max(0, until - Date.now()))
  return flushPendingCancel(live.ledger, live.pendingCancels, sessionId, step, signal, budgetMs, true)
}

export async function cancelNotTakenPaidStep(
  live: Pick<Live, 'ledger' | 'pendingCancels'>, sessionId: string, step: string,
  expectedAt: number | undefined, signal: AbortSignal, until: number,
): Promise<CancelOutcome> {
  const immediate = tryCancelNotTakenNow(live, sessionId, step, expectedAt)
  return immediate !== 'busy' ? immediate : finishBusyNotTakenCancel(live, sessionId, step, expectedAt, signal, until)
}

export async function flushStepPendingCancel(
  live: Pick<Live, 'ledger' | 'pendingCancels'>, ephemeral: boolean, sessionId: string, step: string,
  signal: AbortSignal, budgetMs: number, skipInitial = false,
): Promise<CancelOutcome | undefined> {
  if (!hasPendingCancel(live, ephemeral, sessionId, step)) return undefined
  return flushPendingCancel(live.ledger, live.pendingCancels, sessionId, step, signal, budgetMs, skipInitial)
}

export function paymentBusyDeferred(deferred: Deferred): Deferred {
  return {
    ...deferred,
    finish: {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: tell(
          { code: LIVE_CODES.UNVERIFIED, message: 'The payment record is busy.' },
          { paymentHold: true, paymentBusy: true, own: PAYMENT_RECORD_BUSY },
        ),
      },
    },
  }
}
