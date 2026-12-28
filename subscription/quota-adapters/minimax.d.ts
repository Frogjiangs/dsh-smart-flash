export type MiniMaxVariant = 'cn' | 'global'
export type MiniMaxOperation = 'remains'

export type MiniMaxTarget = Readonly<{
  variant: MiniMaxVariant
  baseURL: 'https://api.minimax.cn/v1' | 'https://api.minimax.io/v1'
  endpoint:
    | 'https://api.minimax.cn/backend/account/token_plan/remains_percent'
    | 'https://api.minimax.io/backend/account/token_plan/remains_percent'
}>

export type MiniMaxWindow = Readonly<{
  key: 'rolling' | 'weekly'
  kind: 'rolling' | 'fixed'
  unit: 'percent'
  scope: 'account'
  durationMs: number
  percent: number
  status: 'ok' | 'exhausted'
  resetsAt: string
}>

export type MiniMaxReadingState =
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

export type MiniMaxPublicReason =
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
  | 'STALE_PERIOD'
  | 'QUOTA_EXHAUSTED'

export type MiniMaxDiffFn = (path: 'body', expected: string, actual: string) => void

export type MiniMaxReading = Readonly<{
  state: MiniMaxReadingState
  windows?: readonly MiniMaxWindow[]
  spendPolicy: 'unknown'
  proof?: never
  reason?: MiniMaxPublicReason
  retryAfterMs?: number
  observedAt: number
}>

export type MiniMaxReadContext = Readonly<{
  model?: string
  variant: MiniMaxVariant
  baseURL?: string
  url?: string
  signal?: AbortSignal
  now: number
  get: (operation: MiniMaxOperation, signal?: AbortSignal) => Promise<unknown>
  diff?: MiniMaxDiffFn
}>

export type MiniMaxQuotaAdapter = Readonly<{
  id: 'minimax'
  read: (ctx: MiniMaxReadContext) => Promise<MiniMaxReading>
}>

export declare const MINIMAX_REMAINS_PATH: '/backend/account/token_plan/remains_percent'
export declare const MINIMAX_TARGETS: Readonly<Record<MiniMaxVariant, MiniMaxTarget>>

export declare function resolveMiniMaxRemainsEndpoint(binding: unknown): MiniMaxTarget['endpoint'] | undefined
export declare function parseMiniMaxRemains(
  data: unknown,
  observedAt?: number,
  diff?: MiniMaxDiffFn,
): MiniMaxReading
export declare const minimaxAdapter: MiniMaxQuotaAdapter
export default minimaxAdapter
