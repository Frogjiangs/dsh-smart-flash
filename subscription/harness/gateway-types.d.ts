import type { TokenIssuer } from './loopback-security.js'
import type { Event, GatewayWire, Turn, TurnMessage } from './harness-port.js'
import type { SessionAffinity, SessionHint, SoftPrefix } from './session-affinity.js'

export type { CoreWire, GatewayWire, Wire } from './harness-port.js'
export type GatewayTurn = Turn & Readonly<{ wire: GatewayWire, affinity: SessionHint | SoftPrefix }>
export interface GatewayEngine {
  run(turn: GatewayTurn, signal: AbortSignal, outbound?: SessionAffinity['outbound']): AsyncIterable<Event>
}

export type DecodeContext = Pick<Turn, 'session' | 'step' | 'requestId' | 'deadline'> & Readonly<{
  headers?: Readonly<Partial<Record<'anthropic-version' | 'anthropic-beta', string>>>
}>
export type ReasoningField = 'reasoning_content' | 'reasoning'
export type EncodeOptions = Readonly<{
  model: string
  includeUsage: boolean
  framing?: 'json' | 'sse' | 'json-array'
  reasoningField?: ReasoningField
}>
export interface StreamEncoder {
  push(event: Event): readonly string[]
  readonly finished: boolean
  readonly error?: Error
  readonly finalResponse: object | null
}
type Codec<W extends GatewayWire> = {
  [Key in `decode${Capitalize<W>}Request`]: (body: unknown, context: DecodeContext) => Turn
} & {
  [Key in `create${Capitalize<W>}StreamEncoder`]: (options: EncodeOptions) => StreamEncoder
}
/** Each supplied M5 namespace must implement the tool-capable protocol for its wire. */
export type GatewayCodecs = { [W in GatewayWire]?: Codec<W> }
export interface GatewayCapabilities {
  /** True only when all three core wires have tool-capable codecs. */
  readonly toolsSupported: boolean
  readonly toolWires: readonly GatewayWire[]
}
export interface ShutdownReport {
  settled: boolean
  unsettledIds: string[]
  elapsedMs: number
}
/** Private owner guarantees, never serialized as part of a model. */
export interface WirePolicy {
  readonly allowedBetas?: readonly string[]
  readonly reasoningField?: ReasoningField
  readonly thinkingModes?: readonly string[]
  readonly toolChoices?: readonly string[]
  readonly parallelToolCalls?: boolean
  readonly responseFormats?: readonly string[]
  readonly strictSchema?: boolean
}
export type ModelPolicy = Readonly<Partial<Record<GatewayWire, WirePolicy>>>
export interface ModelCapabilities {
  readonly wires?: readonly GatewayWire[]
  readonly toolWires?: readonly GatewayWire[]
  readonly streaming?: boolean
  readonly reasoning?: boolean
  readonly json_object?: boolean
  readonly json_schema?: boolean
  readonly parallel_tool_calls?: boolean
}
export interface ModelDescriptor {
  readonly id: string
  readonly created?: number
  readonly contextWindow?: number
  readonly maxOutputTokens?: number
  readonly images?: boolean
  readonly capabilities?: ModelCapabilities
  readonly policy?: ModelPolicy
}
export type ModelList = readonly (string | ModelDescriptor)[]
export interface GatewayHistory {
  resolve(clientId: string, model: string, id: string): readonly TurnMessage[] | undefined
  remember(turn: GatewayTurn, response: object, instructionsIndex?: number): void
  drop(clientId: string): void
  clear(): void
}
export interface GatewayOptions {
  issuer?: TokenIssuer
  history?: GatewayHistory
  signal?: AbortSignal
  allows?: (clientId: string, model: string, wire: GatewayWire) => boolean
  harnessFor?: (clientId: string) => string | undefined
  /** The sentence for a person in a 403, 429 or 503. Without one the message is the code. */
  explain?: (clientId: string, model: string | undefined, status: number, error?: unknown) => string | undefined
  /** A model request turned away before it reached the engine. */
  onDenied?: (clientId: string, wire: GatewayWire, status: number, code: string) => void
  /** Called synchronously whenever a client's token is replaced or revoked. */
  onInvalidate?: (clientId: string) => void
  /** 0 lets the OS select a port. The bind address is always 127.0.0.1. */
  port?: number
  /** Defaults to 64 MiB. */
  maxBodyBytes?: number
  /** All large requests together, from reading one until its answer begins. Defaults to twice the limit of one. */
  maxHeldBytes?: number
  /** How long a large request may wait for the others before it is told to ask again. */
  heldWaitMs?: number
  /** Also authorizes POST model selection. Omission gives an empty allowlist. */
  listModels?: (clientScope: string) => ModelList | Promise<ModelList>
  /** 'full' requires all three codecs. 'text-only' forbids external codecs.
   * For compatibility, omitting mode enables text-only fallback on each missing wire. */
  mode?: 'full' | 'text-only'
  /** Prefer createFullGatewayOptions for production. No codecs means no tools. */
  codecs?: GatewayCodecs
  /** Notified at the deadline. Shutdown does not wait for work started by this hook. */
  onShutdownUnsettled?: (ids: readonly string[]) => void
  /** Pass a stable pool key (at least 32 bytes) for affinity across launches. */
  poolSecret?: Uint8Array
  ownerId?: string
  grantId?: string
}
export interface Gateway {
  readonly capabilities: GatewayCapabilities
  readonly port: number
  /** HTTP origin without /v1. */
  readonly baseUrl: string
  /** Issuing a replacement cancels this client's previous requests. */
  issueToken(clientId: string): string
  revokeToken(clientId: string): boolean
  cancelRequest(requestId: string): void
  readonly busy: boolean
  readonly drained: boolean
  /** Stop this listener and its requests, leaving the shared engine open.
   * The first close sets the entire shutdown budget (default 800 ms, maximum 950 ms). */
  close(options?: { timeoutMs?: number }): Promise<ShutdownReport>
}
