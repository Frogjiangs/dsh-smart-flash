// Structural view of the quota DTO. The formatter never needs provider or host modules.
export type BillingGuard = 'subscription-only' | 'warn-hybrid'
export type ProbeReasonCode = 'METER_UNAVAILABLE' | 'AUTH_INVALID' | 'QUOTA_EXHAUSTED'
  | 'MODEL_NOT_FOUND' | 'UNSUPPORTED_QUOTA_KIND'
/** Detail codes with a fixed suggestion. Other codes are never shown. */
export type ProbeDetailReason = 'SUBSCRIPTION_UNPROVEN' | 'DEGRADED' | 'STALE_PERIOD' | 'INVALID_WINDOW'
  | 'INVALID_RESPONSE' | 'BILLING_DENIED' | 'RATE_LIMITED' | 'UNSUPPORTED_QUOTA_KIND'
  | 'CHUTES_NO_SUBSCRIPTION' | 'CHUTES_TIER_TOO_LOW' | 'CHUTES_BALANCE_POSITIVE'
  | 'CHUTES_INVOICE_ENABLED' | 'CHUTES_ME_FORBIDDEN'
  | 'VENICE_USD_BALANCE_POSITIVE'
  | ProbeChoiceReason
/** Details that come with a list of catalog IDs to use instead. */
export type ProbeChoiceReason = 'PLAN_REGION_REQUIRED' | 'MODEL_NOT_ALLOWED'
export type ProbeLang = 'en' | 'zh'
/** One fixed notice per kind of plan risk. */
export type PlanNoticeKey = 'paidPack' | 'overagePostpaid' | 'arkCodingUnconfirmed' | 'codingToolsOnly' | 'paidCreditPack' | 'kimiExtraUsage'
  | 'stepfunGlobalUnmetered' | 'tencentPersonalUnmetered' | 'qianfanNoFlash1214'
  | 'bailianPersonalUnmetered' | 'qianfanPersonalUnmetered' | 'zenmuxExtraUsageUnmetered'
export type ProbeI18nKey =
  | 'noQuotaKey' | 'prepaid' | 'denied'
  | 'probeTitle' | 'readOnlyNote' | 'statusOk' | 'statusFailed' | 'goTeamsBalance'
  | 'guardSubOnly' | 'guardMimoOverseas' | 'guardWarnHybrid' | 'guardPostpaid' | 'guardCodingHardStop' | PlanNoticeKey
  | 'reason_METER_UNAVAILABLE' | 'reason_AUTH_INVALID' | 'reason_QUOTA_EXHAUSTED'
  | 'reason_MODEL_NOT_FOUND' | 'reason_UNSUPPORTED_QUOTA_KIND'
  | `detail_${ProbeDetailReason}` | `choices_${ProbeChoiceReason}` | 'retryAfter' | 'secondUnit'
  | 'credits' | 'win_rolling' | 'win_4h' | 'win_daily' | 'win_weekly' | 'win_monthly' | 'win_period'
  | 'wStatus_ok' | 'wStatus_rate-limited' | 'wStatus_exhausted' | 'wStatus_unknown' | 'wStatus_uncapped'
  | 'remaining' | 'account' | 'model' | 'endpoint'
  | 'httpStatus' | 'latencyUnit' | 'timeoutLabel' | 'billingGuard' | 'included'
  | 'gatewayTitle' | 'gwRunning' | 'gwStopped' | 'gwListen' | 'gwSlots'
  | 'gwAvailable' | 'gwActive' | 'gwHeld' | 'gwUncertain' | 'gwModels' | 'gwClients'
  | 'gwUsable' | 'gwPaused' | 'guideTitlePrefix' | 'modeDirect' | 'modeBridge'
  | 'securityNote' | 'stepStartGateway' | 'stepApplySnippet' | 'stepBridgeDispatch'
  | 'modeAcp' | 'stepAcp' | 'bridgeNote'
  | 'snippetHeader' | 'launchHeader' | 'colon' | 'sep'

export declare const PROBE_I18N: Readonly<{
  en: Readonly<Record<ProbeI18nKey, string>>
  zh: Readonly<Record<ProbeI18nKey, string>>
}>

export interface QuotaProbeFormatInput {
  readonly adapterId?: string
  readonly model?: string
  readonly reasonCode?: ProbeReasonCode
  readonly detailReason?: string
  readonly choices?: readonly string[]
  readonly retryAfterMs?: number
  readonly billingGuard?: BillingGuard
  /** Catalog code. Only listed codes select a notice; the code itself is never shown. */
  readonly overageWarning?: string
  readonly redactedEndpoint?: string
  readonly httpStatus?: number
  readonly timedOut?: boolean
  readonly latencyMs?: number
  readonly includedUsd?: number
  readonly allowanceUsd?: number
  readonly windows?: readonly {
    readonly key: string
    readonly status: string
    readonly unit?: string
    readonly durationMs?: number
    readonly remaining?: number
    readonly limit?: number
    readonly percent?: number
    readonly resetsAt?: string
    readonly nextRefillAt?: string
  }[]
  readonly ok: boolean
  readonly accountName?: string
}

export interface FormattedProbeWindow {
  readonly key: string
  readonly label: string
  readonly statusLabel: string
  readonly percentUsed?: number
  readonly percentRemaining?: number
  readonly resetsAt?: string
  readonly nextRefillAt?: string
  readonly summary: string
}

export interface FormattedQuotaProbe {
  readonly lang: ProbeLang
  readonly title: string
  readonly readOnlyNote: string
  readonly ok: boolean
  readonly statusLabel: string
  readonly reasonCode?: ProbeReasonCode
  readonly reasonLabel?: string
  readonly detailReason?: ProbeDetailReason
  readonly retryAfterMs?: number
  readonly accountName?: string
  readonly billingGuard: BillingGuard
  readonly billingGuardLabel: string
  readonly model?: string
  readonly summaryLine: string
  readonly diagnosticLine: string
  readonly money?: string
  readonly warning?: string
  readonly windows: readonly FormattedProbeWindow[]
  readonly endpoint?: string
  readonly lines: readonly string[]
  readonly text: string
}

export interface GatewaySlotSummary {
  readonly limit: number
  readonly active: number
  readonly held?: number
  readonly uncertain?: number
  readonly available: number
  readonly stale?: boolean
}

export interface GatewayAccountSummary {
  readonly name: string
  readonly route?: string
  readonly usable: boolean
  readonly inFlight?: number
  readonly limit?: number
  readonly billingGuard?: BillingGuard
}

export interface GatewayStatusInput {
  readonly running: boolean
  readonly host?: string
  readonly port?: number
  readonly baseUrl?: string
  readonly models?: readonly string[]
  readonly activeClients?: number
  readonly slots?: GatewaySlotSummary
  readonly accounts?: readonly GatewayAccountSummary[]
}

export interface FormattedGatewayStatus {
  readonly lang: ProbeLang
  readonly title: string
  readonly running: boolean
  readonly stateLabel: string
  readonly listenUrl?: string
  readonly summaryLine: string
  readonly slotsLine?: string
  readonly accountLines: readonly string[]
  readonly lines: readonly string[]
  readonly text: string
}

export interface FormattedHarnessGuide {
  readonly lang: ProbeLang
  readonly clientId: string
  readonly clientLabel: string
  readonly mode: 'direct' | 'bridge-mcp'
  readonly transport: 'http' | 'acp' | 'bridge-mcp'
  readonly modeLabel: string
  readonly title: string
  readonly securityNote: string
  readonly steps: readonly string[]
  readonly snippet: string
  readonly launch?: string
  readonly lines: readonly string[]
  readonly text: string
}

export declare function normalizeLang(lang?: string): ProbeLang
export declare function planNoticeKey(code?: string): PlanNoticeKey | undefined
export declare function hasPaidPackRisk(id?: string): boolean
export declare function formatQuotaProbeResult<T extends QuotaProbeFormatInput>(result: T, lang?: string, now?: number): FormattedQuotaProbe
export declare function formatGatewayStatusSummary(status: GatewayStatusInput, lang?: string): FormattedGatewayStatus
export declare function formatHarnessInitGuide(
  clientId: string,
  snippet: string,
  lang?: string,
  launch?: string,
  instructions?: readonly string[],
): FormattedHarnessGuide
