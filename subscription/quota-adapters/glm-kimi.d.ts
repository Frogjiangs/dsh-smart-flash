export type KimiVariant = 'cn' | 'global'
export type KimiOperation = 'usages'

export type KimiTarget = Readonly<{
  variant: KimiVariant
  baseURL: 'https://api.kimi.com/coding/v1' | 'https://api.kimi.ai/coding/v1'
  endpoint: 'https://api.kimi.com/coding/v1/usages' | 'https://api.kimi.ai/coding/v1/usages'
}>

export type KimiWindow = Readonly<{
  key: 'rolling' | 'weekly' | 'monthly'
  kind: 'rolling' | 'fixed'
  unit: 'percent'
  scope: 'account'
  durationMs?: number
  percent: number
  status: 'ok' | 'exhausted'
  resetsAt?: string
}>

export type KimiReadingState =
  | 'measured'
  | 'partial'
  | 'unmetered'
  | 'unsupported'
  | 'exhausted'
  | 'auth'
  | 'forbidden'
  | 'rate'
  | 'transient'
  | 'schema'

export type KimiPublicReason =
  | 'UNAPPROVED_PROVIDER_TARGET'
  | 'INVALID_CREDENTIAL'
  | 'AUTH_INVALID'
  | 'BILLING_DENIED'
  | 'FORBIDDEN'
  | 'QUOTA_UNAVAILABLE'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'REDIRECT_BLOCKED'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_RESPONSE'
  | 'INVALID_WINDOW'
  | 'STALE_PERIOD'
  | 'QUOTA_EXHAUSTED'

export type KimiShapeTag = 'missing' | 'null' | 'array' | 'object' | 'string' | 'number' | 'boolean' | 'other' | 'invalid'
export type KimiDiffFn = (path: 'body', expected: 'object', actual: KimiShapeTag) => void

/** Extra Usage cannot be ruled out, so `spendPolicy` is always unknown and `proof` never exists. */
export type KimiReading = Readonly<{
  state: KimiReadingState
  windows?: readonly KimiWindow[]
  spendPolicy: 'unknown'
  proof?: never
  reason?: KimiPublicReason
  retryAfterMs?: number
  observedAt: number
}>

export type KimiReadContext = Readonly<{
  model?: string
  variant: KimiVariant
  baseURL?: string
  url?: string
  signal?: AbortSignal
  now: number
  get: (operation: KimiOperation, signal?: AbortSignal) => Promise<unknown>
  diff?: KimiDiffFn
}>

export type KimiQuotaAdapter = Readonly<{
  id: 'kimi'
  read: (ctx: KimiReadContext) => Promise<KimiReading>
}>

export declare const KIMI_USAGES_PATH: '/coding/v1/usages'
export declare const KIMI_TARGETS: Readonly<Record<KimiVariant, KimiTarget>>

export declare function resolveKimiUsagesEndpoint(binding: unknown): KimiTarget['endpoint'] | undefined
export declare function parseKimiUsages(data: unknown, observedAt?: number, diff?: KimiDiffFn): KimiReading
export declare const kimiAdapter: KimiQuotaAdapter
export default kimiAdapter
