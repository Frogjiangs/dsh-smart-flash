import type { PublicReason, QuotaAdapter, Reading, ShapeDiff, Window } from './quota-adapters/types.mjs'
import type { CatalogProfile, CatalogTier } from './profiles/catalog-0615.mjs'

export type ProbeReasonCode =
  | 'METER_UNAVAILABLE'
  | 'AUTH_INVALID'
  | 'QUOTA_EXHAUSTED'
  | 'MODEL_NOT_FOUND'
  | 'UNSUPPORTED_QUOTA_KIND'

/** Decided locally, before any request. No adapter returns these. */
export type ProbeOnlyReason = 'PLAN_REGION_REQUIRED' | 'MODEL_NOT_ALLOWED' | 'QUOTA_KEY_NOT_CONFIGURED'

export type BillingGuard = 'subscription-only' | 'warn-hybrid'

export type ProbeWindow = Window

export interface ProbeFetchResponse {
  readonly status: number
  readonly ok?: boolean
  readonly redirected?: boolean
  readonly url?: string
  readonly headers?: Headers | Readonly<Record<string, string | undefined>>
  readonly body?: { cancel?: () => Promise<void> | void } | null
  text?(): Promise<string>
  json?(): Promise<unknown>
}

export type ProbeFetch = (
  url: string,
  init: Readonly<{
    method: 'GET'
    headers: Readonly<Record<string, string>>
    redirect: 'error'
    cache: 'no-store'
    credentials: 'omit'
    signal: AbortSignal
  }>,
) => Promise<ProbeFetchResponse>

export interface ProbeAdapterEntry {
  readonly id?: string
  readonly read: (ctx: {
    readonly model: string
    readonly variant: string
    readonly signal: AbortSignal
    readonly now: number
    readonly get: (operation: string) => Promise<unknown>
    readonly diff: (path: string, expected: string, actual: string) => void
  }) => Promise<Reading>
}

export interface QuotaProbeConfig {
  readonly profileId?: string
  readonly variant?: string
  readonly baseURL?: string
  readonly endpoint?: string
  readonly model?: string
  readonly requireFlash1214?: boolean
  readonly tier?: CatalogTier
}

export interface QuotaProbeOptions {
  readonly adapterId: string
  readonly config?: QuotaProbeConfig
  readonly apiKey?: string
  readonly fetchImpl?: ProbeFetch
  readonly timeoutMs?: number
  readonly now?: number | (() => number)
  readonly registry?: Readonly<Record<string, QuotaAdapter | ProbeAdapterEntry | undefined>>
  readonly signal?: AbortSignal
}

export interface QuotaProbeResult {
  readonly ok: boolean
  readonly adapterId: string
  readonly quotaKind: string
  readonly state: Reading['state']
  readonly model?: string
  readonly reasonCode?: ProbeReasonCode
  readonly detailReason?: PublicReason | ProbeOnlyReason
  /** Catalog IDs to use instead: plans for PLAN_REGION_REQUIRED, models for MODEL_NOT_ALLOWED. */
  readonly choices?: readonly string[]
  readonly httpStatus?: number
  readonly latencyMs: number
  readonly windows: readonly ProbeWindow[]
  readonly billingGuard: BillingGuard
  readonly overageWarning?: CatalogProfile['overageWarning']
  readonly quotaUnknown?: true
  readonly redactedEndpoint?: string
  readonly includedUsd?: number
  readonly allowanceUsd?: number
  readonly balanceCny?: number
  readonly balanceUsd?: number
  readonly resetsAt?: string
  readonly retryAfterMs?: number
  readonly timedOut?: true
  readonly error?: string
  readonly diffs: readonly ShapeDiff[]
  readonly rawSummary: string
  readonly observedAt: number
}

export declare const DEFAULT_PROBE_TIMEOUT_MS: 8000
export declare const MAX_PROBE_TIMEOUT_MS: 10000
export declare const PROBE_REASON_CODES: readonly ProbeReasonCode[]

export declare function scrubSecrets(text: string, secrets?: string | readonly string[]): string
export declare function redactEndpoint(rawUrl: unknown): string | undefined
export declare function runQuotaReadProbe(options?: QuotaProbeOptions): Promise<QuotaProbeResult>
