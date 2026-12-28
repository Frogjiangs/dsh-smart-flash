/** Shared leaf types for the transport layer (breaks SCC-1 between send.ts, endings.ts, send-gate.ts and live-state.ts). */
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { LiveRoute } from './contracts.ts'
import type { FinishChunk } from './history.ts'

export type { GenerateOptions, LlmCallConfig, LlmFailure, PreparedLlmCall, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'
export type UsageChunk = Extract<StreamChunk, { type: 'usage' }>

/** A failed attempt the step may send again elsewhere; nothing of it reached the consumer. */
export interface Deferred {
  readonly usage?: UsageChunk
  readonly finish: FinishChunk
  readonly endpointId: string
  readonly route: LiveRoute
  /** The line will not take this very request, or a full first-token timeout on the user's message: the step skips it. */
  readonly exclude?: boolean
  /** Its provider will not have the request as it is (a 400 of any wording). Another provider may: step.ts asks each once. */
  readonly elsewhere?: boolean
  /** The line waits for a person (key, permission, model, official balance). line-health.ts keeps that and lifts it once fixed:
   * the step keeps no second record, or it would never go back. */
  readonly paused?: boolean
  /** Nothing came back at all (no status, no chunk): a connection that failed or stayed silent. */
  readonly silent?: boolean
}
