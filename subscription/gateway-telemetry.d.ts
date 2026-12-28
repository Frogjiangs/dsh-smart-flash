export type GatewayTelemetryWire =
  | 'openai-chat' | 'openai-responses' | 'anthropic-messages' | 'gemini-generate' | 'unknown'

export type GatewayTelemetryErrorCode =
  | 'INVALID_MAX_TOKENS' | 'INVALID_THINKING_BUDGET' | 'UNSUPPORTED_BETA' | 'UNAUTHORIZED' | 'INVALID_HOST'
  | 'MODEL_NOT_ALLOWED' | 'NO_SUBSCRIPTION_ROUTE' | 'UPSTREAM_UNAVAILABLE' | 'OWNER_LOCKED'
  | 'RATE_LIMITED' | 'REQUEST_TOO_LARGE' | 'UNKNOWN'

/** The reason behind the sentence the tool printed, and when an account can answer again. */
export interface GatewayTelemetryRefusal {
  readonly reason: string
  readonly at?: number
  readonly guess?: boolean
}

export interface GatewayTelemetryClient {
  readonly clientId: string
  readonly wire: GatewayTelemetryWire
  readonly lastSeenAt: number
  readonly okCount: number
  readonly errCount: number
  readonly activeCount: number
  readonly lastStatus: number | null
  readonly lastErrorCode: GatewayTelemetryErrorCode | null
  readonly lastModelCap: number | null
  /** Missing from older hosts. */
  readonly lastRefusal?: GatewayTelemetryRefusal | null
}

export interface GatewayTelemetryError {
  readonly clientId: string
  readonly wire: GatewayTelemetryWire
  readonly at: number
  readonly status: number | null
  readonly errorCode: GatewayTelemetryErrorCode
  readonly modelCap: number | null
}

export interface GatewayTelemetrySnapshot {
  readonly clients: readonly GatewayTelemetryClient[]
  readonly recentErrors: readonly GatewayTelemetryError[]
  readonly totalActive: number
  readonly capturedAt: number
}

export interface GatewayTelemetryOptions {
  readonly maxClients?: number
  readonly maxRecentErrors?: number
  readonly now?: () => number
}

export interface GatewayTelemetryEndDetail {
  readonly ok: boolean
  readonly status?: number | null
  readonly errorCode?: string | null
  readonly modelCap?: number | null
  readonly wire?: string | null
  /** The client left or was revoked. The request ends without counting as an error. */
  readonly cancelled?: boolean
}
/** Ends one tracked request. Returns false when repeated, or when its client was removed in the meantime. */
export type GatewayTelemetryFinish = (detail?: GatewayTelemetryEndDetail) => boolean

export interface GatewayTelemetry {
  /** Preferred for real requests. The handle belongs to this request only, even if the client ID is used again. */
  track(clientId: unknown, wire?: unknown): GatewayTelemetryFinish
  begin(clientId: unknown, wire?: unknown): boolean
  /** Ignored for requests that began before removeClient or reset. */
  end(clientId: unknown, detail?: GatewayTelemetryEndDetail): boolean
  refuse(clientId: unknown, refusal: GatewayTelemetryRefusal): boolean
  removeClient(clientId: unknown): boolean
  reset(): void
  snapshot(): GatewayTelemetrySnapshot
}

interface TrackedTurn { readonly session: { readonly scope: string }, readonly wire: string }
export interface TrackedEngine<Turn extends TrackedTurn, Event extends { readonly kind: string }, Outbound> {
  run(turn: Turn, signal: AbortSignal, outbound?: Outbound): AsyncIterable<Event>
}

export const TELEMETRY_WIRES: readonly Exclude<GatewayTelemetryWire, 'unknown'>[]
export const TELEMETRY_ERROR_CODES: readonly Exclude<GatewayTelemetryErrorCode, 'UNKNOWN'>[]

export function sanitizeClientId(raw: unknown): string | null
export function cleanErrorCode(raw: unknown, status?: number | null): GatewayTelemetryErrorCode
export function isGatewayTelemetrySnapshot(value: unknown): value is GatewayTelemetrySnapshot
export function createGatewayTelemetry(options?: GatewayTelemetryOptions): GatewayTelemetry
/** Counts every engine run once. Typed, so the owner needs no annotations of its own. */
export function trackGatewayEngine<Turn extends TrackedTurn, Event extends { readonly kind: string }, Outbound>(
  engine: TrackedEngine<Turn, Event, Outbound>, telemetry: Pick<GatewayTelemetry, 'track'>,
): TrackedEngine<Turn, Event, Outbound>
