/** An operation is a capability of one product variant, never a caller-supplied URL. */
export type TargetScope<O extends string = string> = Readonly<{
  bases: readonly `https://${string}`[]
  endpoints: Readonly<Record<O, `https://${string}`>>
}>
type Product<V extends string, O extends string> = TargetScope<O> & Readonly<{
  variant: V
  /** Set when regions differ. Then only the base and endpoint of the selected region are approved. */
  variants?: Readonly<Record<V, TargetScope<O>>>
}>
export type OperationTable = Readonly<{
  go: Product<'default', 'usage'>
  ollama: Product<'default', 'balance'>
  deepseek: Product<'default', 'balance'>
  'command-code': Product<'default', 'credits' | 'subscriptions' | 'summary'>
  synthetic: Product<'default', 'quotas'>
  nanogpt: Product<'subscription-only', 'usage'>
  mimo: Product<'cn-personal' | 'sgp-personal' | 'ams-personal', 'token-plan'>
  kimi: Product<'cn' | 'global', 'usages'>
  minimax: Product<'cn' | 'global', 'remains'>
  stepfun: Product<'cn', 'usage'>
  chutes: Product<'default', 'usage' | 'me'>
  venice: Product<'default', 'rate-limits'>
}>
export type HttpQuotaKind = keyof OperationTable
// Management-key adapters share the read contract but are not registered for inference-key requests.
type AdapterTable = OperationTable & Readonly<{ zenmux: Product<'default', 'detail'> }>
type AdapterKind = keyof AdapterTable
export type ApprovedOperation<K extends AdapterKind = AdapterKind> =
  K extends AdapterKind ? keyof AdapterTable[K]['endpoints'] & string : never

export type MeterReasonCode = 'METER_UNAVAILABLE' | 'AUTH_INVALID' | 'QUOTA_EXHAUSTED'
  | 'MODEL_NOT_FOUND' | 'UNSUPPORTED_QUOTA_KIND'

export type PublicReason =
  | 'UNSUPPORTED_QUOTA_KIND' | 'UNAPPROVED_PROVIDER_TARGET' | 'INVALID_CREDENTIAL'
  | 'AUTH_INVALID' | 'BILLING_DENIED' | 'FORBIDDEN' | 'QUOTA_UNAVAILABLE'
  | 'RATE_LIMITED' | 'TIMEOUT' | 'CANCELLED' | 'REDIRECT_BLOCKED' | 'RESPONSE_TOO_LARGE'
  | 'INVALID_RESPONSE' | 'INVALID_WINDOW' | 'STALE_PERIOD' | 'SUBSCRIPTION_UNPROVEN'
  | 'DEGRADED' | 'QUOTA_EXHAUSTED'
  | 'CHUTES_NO_SUBSCRIPTION' | 'CHUTES_TIER_TOO_LOW' | 'CHUTES_BALANCE_POSITIVE'
  | 'CHUTES_INVOICE_ENABLED' | 'CHUTES_ME_FORBIDDEN'
  | 'VENICE_USD_BALANCE_POSITIVE'

type TokenField = 'dailyInputTokens' | 'weeklyInputTokens'
export type DeclaredPath =
  | 'body' | 'active' | 'state' | 'allowOverage' | 'degraded' | 'limits' | 'routing'
  | 'routing.recommendedMode' | 'routing.subscriptionQuotaAvailable' | 'routing.paidSpendPolicyAllowsBalance'
  | TokenField | `limits.${TokenField}`
  | `${TokenField}.${'used' | 'remaining' | 'percentUsed' | 'resetAt' | 'degraded'}`
  | 'period' | 'period.currentPeriodEnd' | 'period.start_at' | 'period.end_at'
  | 'object' | 'plan_code' | 'auto_renew' | 'claw_enabled' | 'quota'
  | 'quota.total_credits' | 'quota.used_credits' | 'quota.remaining_credits'
export type ShapeTag =
  | 'missing' | 'null' | 'array' | 'object' | 'string' | 'boolean' | 'number' | 'other'
  | 'integer' | 'positive-integer' | 'fraction' | 'utc' | 'iso' | 'timestamp-ms'
  | 'consistent' | 'json' | 'invalid'
export type ShapeDiff = Readonly<{ path: DeclaredPath, expected: ShapeTag, actual: ShapeTag }>

export type Window = Readonly<{
  key: 'rolling' | '4h' | 'daily' | 'weekly' | 'monthly' | 'period'
  kind: 'rolling' | 'fixed' | 'anchored' | 'regenerating'
  unit: 'tokens' | 'credits' | 'requests' | 'percent' | 'usd'
  scope: 'key' | 'account' | 'seat' | 'workspace' | 'model'
  durationMs?: number
  used?: number
  limit?: number
  remaining?: number
  percent?: number
  status: 'ok' | 'rate-limited' | 'exhausted' | 'unknown' | 'uncapped'
  resetsAt?: string
  nextRefillAt?: string
  appliesTo?: readonly string[]
}>
export type Reading = Readonly<{
  state: 'measured' | 'partial' | 'unmetered' | 'unsupported' | 'exhausted'
    | 'auth' | 'forbidden' | 'rate' | 'transient' | 'schema'
  windows?: readonly Window[]
  includedUsd?: number
  allowanceUsd?: number
  resetsAt?: string
  balanceCny?: number
  balanceUsd?: number
  proof?: Readonly<{ state: 'active', spendPolicy: 'subscription-only', validUntil: number }>
  spendPolicy?: 'balance-denied' | 'balance-allowed' | 'unknown'
  reason?: PublicReason
  retryAfterMs?: number
  observedAt: number
}>
export type ReadContext<K extends AdapterKind = AdapterKind> = Readonly<{
  model: string
  variant: AdapterTable[K]['variant']
  signal: AbortSignal
  now: number
  get: (operation: ApprovedOperation<K>, signal?: AbortSignal) => Promise<unknown>
  diff: (path: DeclaredPath, expected: ShapeTag, actual: ShapeTag) => void
}>
export type QuotaAdapter<K extends AdapterKind = AdapterKind> =
  K extends AdapterKind ? Readonly<{ id: K, read: (ctx: ReadContext<K>) => Promise<Reading> }> : never
