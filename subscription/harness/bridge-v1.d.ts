/** Host-independent projection contracts. Legacy view.active is the last endpoint used. */
export type LiveRoute = string
export type LivePick = 'auto' | LiveRoute
export type BillingKind = 'subscription' | 'payg' | 'unknown'
/** Admission failed before sending. This is independent of any upstream response. */
export type BillingErrorCode = 'BILLING_UNVERIFIED'
export type LimitSource = 'official' | 'learned' | 'user' | 'default'
export type QuotaKind = 'opencode-go' | 'ollama' | 'deepseek' | 'command-code' | 'synthetic' | 'mimo' | 'nanogpt' | 'minimax' | 'kimi' | 'none'
export type UpstreamPublicCode =
  | 'HTTP_401' | 'HTTP_402' | 'HTTP_403' | 'HTTP_404' | 'HTTP_429'
  | 'HTTP_500' | 'HTTP_502' | 'HTTP_503' | 'HTTP_504'
  | 'RATE_LIMITED' | 'QUOTA_EXCEEDED' | 'UPSTREAM_TIMEOUT' | 'UPSTREAM_UNAVAILABLE'
  | 'CONTEXT_WINDOW_EXCEEDED' | 'CONTEXT_TOO_LONG' | 'STREAM_CLOSED' | 'SUBSCRIPTION_ONLY'
export type MeterReasonCode =
  | 'METER_UNAVAILABLE'
  | 'AUTH_INVALID'
  | 'QUOTA_EXHAUSTED'
  | 'MODEL_NOT_FOUND'
  | 'UNSUPPORTED_QUOTA_KIND'

export interface SmartFlashSubscriptions {
  readonly apiVersion?: 1
  view(sessionId: string): LiveView
  pick(sessionId: string, value: LivePick, by?: SubscriptionPicked['by']): void
  owns(provider: string, model: string, sessionId: string, purpose?: string): boolean
  leaseBilling?(provider: string, model: string, sessionId: string, purpose?: string): BillingKind | undefined
  followPick?(sessionId: string, parentSessionId: string): void
  linesVersion?(): number
  onLinesChanged?(receive: () => void): () => void
  officialBalanceEnabled?(): boolean
  refresh?(): void
  project?(sessionId: string): SubscriptionProjection
  observeDispatch?(sessionId: string, receive: (route: LiveRoute, endpointId: string) => void,
                   options?: ObserveDispatchOptions): () => void
  observeWait?(sessionId: string, receive: (wait: SubscriptionWait | undefined) => void): () => void
}
export interface ObserveDispatchOptions {
  readonly subscriptionOnly?: boolean
  readonly onFailure?: (code: UpstreamPublicCode | undefined) => void
}
export type SubscriptionWait = Readonly<{
  reason: 'capacity' | 'quota_check' | 'rate_limited' | 'quota_reset'
  route?: string, since: number, until?: number
}>
export type SubscriptionPicked = Readonly<{ by?: 't3' | 'user', at: number }>
export type SubscriptionDispatch = Readonly<{
  route: LiveRoute, endpointId: string, provider: string, model: string, admittedAt: number
}>
export type SubscriptionReceipt = SubscriptionDispatch & Readonly<{
  state: 'ok' | 'refused' | 'unknown' | 'cancelled', input?: number, output?: number
}>
export interface SubscriptionActivity {
  readonly active?: SubscriptionDispatch
  readonly lastDispatch?: SubscriptionDispatch
  readonly lastReceipt?: SubscriptionReceipt
  readonly lastFailureCode?: UpstreamPublicCode
}
export interface SubscriptionProjection extends SubscriptionActivity {
  readonly pick: LivePick
  readonly meters: Partial<Record<LiveRoute, ProjectedMeter>>
  readonly auxiliary?: SubscriptionActivity
  readonly waiting?: SubscriptionWait
  readonly picked?: SubscriptionPicked
  /** Filtered capacity, omitted at zero. Free slots are reported separately. */
  readonly lines?: number
  /** Healthy subscription capacity before subtracting occupied slots. Omitted only if unknown. */
  readonly availableLines?: number
  /** True when enabled subscription accounts exist, yet work-routes.json leaves zero allowed subscription routes. */
  readonly workRoutesRestricted?: boolean
  readonly subscriptionRoutes?: readonly LiveRoute[]
  readonly officialBalanceEnabled?: boolean
  /** Always false at runtime (INV-04.3); kept boolean for v1 caller compatibility. */
  readonly officialBalanceServesT3?: boolean
  readonly accounts?: readonly SubscriptionAccount[]
}
export type LiveMeter = {
  eligible: boolean, reason?: string, checkedAt: number, readFailed?: boolean,
  stale?: boolean, lastAttemptAt?: number, quotaUnknown?: boolean,
  windows?: { key: string, percent: number, resetsAt?: string, status: string }[],
  includedUsd?: number, allowanceUsd?: number, resetsAt?: string, balanceCny?: number,
  balanceUsd?: number, monthlyResetDay?: number
}
export type ProjectedMeter = LiveMeter & { readonly meterReasonCode?: MeterReasonCode }
export type LiveStatusKind =
  | 'ok' | 'running' | 'full' | 'rate' | 'fault' | 'quota' | 'floor' | 'key' | 'signin'
  | 'permission' | 'model' | 'balance' | 'gone' | 'unread' | 'stale' | 'unset' | 'login' | 'off' | 'absent'
export type LiveStatus = {
  kind: LiveStatusKind
  until?: number, day?: number, source?: 'provider' | 'router', reading?: true, rereading?: true
}
export type LiveAccountMeter = {
  route: LiveRoute, group: string, label: string, endpointIds?: readonly string[],
  meter?: LiveMeter, status?: LiveStatus,
  limit: number, limitSource: LimitSource, inFlight: number, usable: boolean,
  idleReason?: 'quota' | 'rate' | 'fault' | 'peak-2x' | 'slow' | 'weight-0' | 'order' | 'sticky' | 'reserved',
  autoNext?: true, monthlyResetDay?: number
}
export type SubscriptionAccount = Omit<LiveAccountMeter, 'meter'> & {
  readonly meter?: ProjectedMeter
  readonly meterReasonCode?: MeterReasonCode
}
type RouteConfig = {
  id: string, route: string, label: string, limit: number, limitMode?: 'auto' | 'fixed', limitSource?: LimitSource
}
type Endpoint = RouteConfig & { group: string, enabled: boolean, providerRef?: string, paidApproved?: boolean }
type PoolGroup = RouteConfig & { monthlyResetDay?: number }
type GroupStatus = Required<RouteConfig> & {
  inFlight: number, retryAtMs?: number, monthlyResetDay?: number,
  speed?: {
    ttftMs: number, estMs: number, samples: number, updatedAt: number, ready: boolean,
    tokPerSec?: number, quality?: 'ok' | 'degraded', qualityReason?: 'tps' | 'ttft'
  },
  cache?: { hitPct: number, samples: number, unreported?: number, bleed?: boolean }
}
type Channel = {
  name: string, billing: BillingKind, quota: QuotaKind, limit: number, limitSource: LimitSource
}
type WarmSkip = 'line' | 'room' | 'quota' | 'queue' | 'session' | 'yield' | 'failed' | 'expired' | 'idle'
export type LiveView = {
  revision?: number
  capacity: {
    totalEffectiveLimit: number, totalInFlight: number, totalLimit: number, totalUsableLimit?: number,
    atTotalCap?: boolean, queuedByTotalCap?: number, userTotalLimit?: number
  }
  endpointPlan: { revision: number, groups: PoolGroup[], endpoints: Endpoint[] }
  endpoints: (Endpoint & {
    inFlight: number, groupInFlight: number, groupLimit: number,
    state: 'ready' | 'disabled' | 'full' | 'cooldown', retryAtMs?: number, status?: LiveStatus,
    checkState?: 'ok' | 'off' | 'check' | 'checking' | 'fail' | 'expired' | 'cooldown', reason?: string
  })[]
  groups: GroupStatus[]
  pick: LivePick
  active?: string
  model?: { id: string, name: string }
  models?: { id: string, name: string, on: boolean, groups: string[] }[]
  preferredEndpoint?: string
  followers?: Readonly<{
    total: number, waiting: number, sending: number, accounts?: readonly Readonly<{ group: string, count: number }>[]
  }>
  meters: Partial<Record<LiveRoute, LiveMeter>>
  routeStatus: Partial<Record<LiveRoute, LiveStatus>>
  receipts: {
    route: LiveRoute, endpointId: string, label: string, provider: string, state: string, at: number,
    input?: number, output?: number, cacheRead?: number, auxiliary?: boolean, effort?: string,
    refusal?: 'auth' | 'billing' | 'permission' | 'region' | 'rate' | 'quota' | 'connect' | 'upstream' | 'model' | 'request',
    retryAfterMs?: number,
    routeReason?: 'first' | 'retained' | 'manual' | 'checkpoint' | 'wait-expired' | 'quicker' | 'peak' | 'retry' | 'unavailable'
  }[]
  message?: string
  providers?: { id: string, name: string, route?: LiveRoute, fill?: true }[]
  channels: (Channel & {
    id: LiveRoute, shortName: string, peakMultiplier?: number, peakEndsAt?: number, enabled: boolean,
    paidApproved?: boolean, usable?: number, defaultProvider?: string
  })[]
  discovered?: (Channel & {
    providerId: string, route?: string, model?: string, status: 'auto-enrolled' | 'opt-in-required' | 'excluded',
    reason?: string, bound?: boolean, enabled?: boolean
  })[]
  endpointsLocked?: boolean
  picked?: { by?: 't3' | 'user', at: number }
  accounts: LiveAccountMeter[]
  sharePolicy: {
    mode: 'balance' | 'ratio' | 'order', weights: Record<string, number>, order: string[],
    counts?: Record<string, number>, countsSince?: number
  }
  nextAuto?: { route: LiveRoute, group: string, label: string, reason: string }
  keepAwake?: { enabled: boolean, state: 'idle' | 'active' | 'battery' | 'failed' | 'unsupported' }
  defaultModel?: { provider: string, model: string }
  goalResume?: { on: boolean, resumed?: number, dueAt?: number, gaveUp?: true }
  differences?: {
    fingerprint: string, kind: 'unknown_error' | 'schema_changed' | 'host_api_changed',
    line: string, expected: string, observed: string, count: number, firstSeenAt: string, lastSeenAt: string,
    pluginVersion: string, dshVersion: string, status: 'unread' | 'seen'
  }[]
  keepWarm?: {
    on: boolean, offUnsaved?: string, measured: boolean, sessions: number, maxSessions: number,
    minContextTokens: number, maxIdleMs: number, warms: number, lastWarmAt?: number, lastHit?: number,
    usage?: { samples: number, cacheSamples: number, input: number, cacheRead: number, output: number },
    skipped?: Partial<Record<WarmSkip, number>>, here?: true, tools?: { sessions: number, warms: number }
  }
  compaction?: {
    preset: 'balanced' | 'full' | 'compact', declaredWindow: number, lineWindow: number, triggerTokens: number
  }
}
