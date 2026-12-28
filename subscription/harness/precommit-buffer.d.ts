export declare const DEFAULT_MAX_PRECOMMIT_EVENTS: number
export declare const DEFAULT_MAX_PRECOMMIT_BYTES: number

import type { Event, Json, Turn as HostTurn, Usage } from './harness-port.js'
export type {
  Block, Continuation, Event, FinishReason, Json, Session, Source, TurnMessage, Usage, Wire,
} from './harness-port.js'

/** Wire decoders always return controls and join multiple beta headers into one value. */
export type Turn = HostTurn & {
  readonly controls: Readonly<Record<string, Json>> & { readonly anthropicBeta?: string }
}

export type PrecommitErrorCode = 'PRECOMMIT_BUFFER_OVERFLOW'

export declare class PrecommitBufferError extends Error {
  readonly code: PrecommitErrorCode
  readonly limit?: number
  readonly actual?: number
  constructor(code: PrecommitErrorCode, message: string, details?: { limit?: number; actual?: number })
}

export interface PrecommitBufferOptions {
  maxEvents?: number
  maxBytes?: number
  onAbort?: (reason?: unknown) => void
}

export interface FailoverErrorHint {
  readonly code?: string
  readonly status?: number
  readonly charged?: boolean
  readonly aborted?: boolean
}

export interface PrecommitPushResult {
  readonly committed: boolean
  readonly justCommitted: boolean
  readonly billedUsage: boolean
  readonly events: readonly Event[]
  readonly bufferedCount: number
  readonly bufferedBytes: number
  readonly canFailover: boolean
  readonly dropped: boolean
}

export interface AbortDiscardResult {
  readonly discardedCount: number
  readonly discardedBytes: number
  readonly committed: boolean
  readonly hadBilledUsage: boolean
}

export interface PrecommitBuffer {
  readonly outputCommitted: boolean
  readonly billedUsage: boolean
  readonly aborted: boolean
  readonly bufferedCount: number
  readonly bufferedBytes: number
  readonly latestUsage: Usage | undefined
  canSilentFailover(error?: FailoverErrorHint): boolean
  push(event: Event): PrecommitPushResult
  abortAndDiscard(reason?: unknown): AbortDiscardResult
}

export declare function hasBilledUsage(usage: Usage | undefined): boolean
export declare function isCommittingEvent(event: Event): boolean
export declare function createPrecommitBuffer(options?: PrecommitBufferOptions): PrecommitBuffer
