/// <reference lib="es2018.asynciterable" />
import type { SmartFlashSubscriptions } from './bridge-v1.js'

/** A billing gate that cannot establish the lease's billing rejects with BILLING_UNVERIFIED. */
export type { BillingErrorCode } from './bridge-v1.js'
export type Stop = () => void
export type Json = null | boolean | number | string | readonly Json[] | { readonly [k: string]: Json }
export type Wire = 'chat' | 'responses' | 'messages' | 'gemini'
export type CoreWire = 'chat' | 'responses' | 'messages'
export type GatewayWire = CoreWire | 'gemini'
export type Source = 'owner' | 'gateway' | 'bridge' | 'child' | 'warm'

/** Only the trusted host can mint a session. A client cache hint cannot identify it. */
export type Session = Readonly<{
  id: string, scope: string, generation: number, source: Source, parent?: string,
  unattended: boolean, background: boolean, subscriptionOnly: boolean, grant?: string
}>
export type Block = Readonly<{
  kind: 'text' | 'image' | 'reasoning' | 'call' | 'result' | 'refusal',
  id?: string, name?: string, value: Json, cache?: Json, replayRef?: string
}>
export type TurnMessage = Readonly<{
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool'
  blocks: readonly Block[]
}>
export type Message = TurnMessage
export type Continuation = string | { readonly [k: string]: Json }
export type TurnControls = Readonly<Record<string, Json | undefined>> & {
  readonly anthropicVersion?: string
  readonly anthropicBeta?: string | readonly string[]
  readonly cacheControl?: boolean | Json
  readonly previousResponseId?: string
}
export type Turn = Readonly<{
  requestId: string, session: Session, step: string, model: string, wire: Wire,
  purpose?: string, deadline: number, tools: readonly Json[]
  controls?: TurnControls
  continuation?: Continuation
  continuationRef?: Continuation
  /** Optional resolved history carried separately from current request messages. */
  previousResponseHistory?: readonly TurnMessage[]
  /** Includes resolved history before the current request's messages when flattened. */
  messages: readonly TurnMessage[]
}>
/** Input counts uncached tokens only. Missing counters are unknown. */
export type Usage = Readonly<{
  input?: number, output?: number, cacheRead?: number, cacheWrite?: number, reasoning?: number
}>
export type FinishReason = 'stop' | 'length' | 'tool' | 'filter' | 'pause' | 'refusal'
export type Event = Readonly<
  | { kind: 'start', id: string }
  | { kind: 'open', index: number, block: Block }
  | { kind: 'delta', index: number, field: 'text' | 'args' | 'thinking' | 'signature', data: string }
  | { kind: 'close', index: number }
  | { kind: 'usage', usage: Usage }
  | { kind: 'finish', reason: FinishReason, stopSequence?: string | null }
  | { kind: 'error', code: string, status?: number, retryMs?: number, charged?: boolean }
>
export type Binding = Readonly<{
  ref: string, account: string, provider: string, endpoint: string, targetId: string,
  model: string, revision: number, billing: 'subscription' | 'official' | 'unknown'
}>
export type Attempt = Readonly<{ turn: Turn, binding: Binding, lease: string, epoch: number }>
export type Fence = Readonly<{ lease: string, epoch: number, expires: number, nonce: string }>
export type Admission = (actual: Binding, fence: Fence) => boolean

export interface CredentialVaultPort {
  resolve(targetId: string, signal: AbortSignal): Promise<Binding>
  onChange(listener: (ref: string) => void): Stop
}
export interface TransportPort {
  /** One physical send, gated synchronously by admit. No automatic retries or redirects. */
  stream(a: Attempt, fence: Fence, admit: Admission, signal: AbortSignal): AsyncIterable<Event>
  read(target: Binding, operation: string, signal: AbortSignal): Promise<Json>
}
export interface SessionLifecyclePort {
  lookup(id: string): Session | undefined
  onEnd(listener: (session: Session) => void): Stop
  readonly shutdown: AbortSignal
}
export interface BillingGatePort {
  prepare(a: Attempt, signal: AbortSignal): Promise<Fence>
  current(a: Attempt, f: Fence): boolean
}
export interface UiProjectionPort {
  changed(scope: string, revision: number): void
}
export interface HarnessHostPort {
  readonly vault: CredentialVaultPort
  readonly transport: TransportPort
  readonly sessions: SessionLifecyclePort
  readonly billing: BillingGatePort
  readonly ui?: UiProjectionPort
}
export type SlotView = Readonly<{
  revision: number, epoch: number, sampledAt: number, stale: boolean,
  limit: number, held: number, active: number, uncertain: number, available: number,
  byHost?: readonly Readonly<{ host: string, held: number, active: number, uncertain: number }>[]
}>
/** Synchronous local snapshots. Only the owner can see byHost. */
export interface RouterProjectionPort extends SmartFlashSubscriptions {
  readonly apiVersion: 1
  project: NonNullable<SmartFlashSubscriptions['project']>
  slots?(sessionId: string): SlotView
}
export interface SmartFlashEngine {
  run(t: Turn, signal: AbortSignal): AsyncIterable<Event>
  readonly projection: RouterProjectionPort
  close(): Promise<void>
}

/** Authenticated peer-v1 IPC only. Deadline is an absolute Unix time in milliseconds. */
export type PeerEnvelope = Readonly<{
  originId: string, rootJobId: string, parentJobId: string, edgeId: string,
  trace: readonly string[], hop: number, maxHops: number, grantId: string,
  generation: number, workspaceRef: string, deadline: number
}>
