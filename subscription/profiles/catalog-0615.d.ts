export type CatalogTier = 'A' | 'B' | 'C' | 'legacy'
export type CatalogMeterMode = 'http' | 'passive' | 'none'
export type CatalogQuotaKind =
  | 'go'
  | 'ollama'
  | 'deepseek'
  | 'command-code'
  | 'synthetic'
  | 'nanogpt'
  | 'mimo'
  | 'minimax'
  | 'kimi'
  | 'stepfun'
  | 'stepfun-account'
  | 'zenmux'
  | 'chutes'
  | 'venice'
  | 'none'
export type CatalogBillingBoundary = 'hard-stop' | 'requires-proof' | 'mixed' | 'official-only'
export type CatalogCredentialKind = 'bearer' | 'bearer-ark' | 'bearer-tp' | 'bearer-sk-sp' | 'bearer-sk-tp' | 'bearer-sk-cp' | 'bearer-sk-kimi' | 'bearer-sk-ss-v1'
export type CatalogOverageConsent =
  | 'minimax-credit-pack'
  | 'tencent-personal-plan'
  | 'bailian-personal-plan'
  | 'qianfan-personal-plan'
  | 'zenmux-extra-usage'
  | 'stepfun-global-unmetered'
export type CatalogEnrollment = 'auto-builtin' | 'opt-in' | 'official-only'
export type CatalogScope = 'key' | 'account' | 'seat' | 'workspace' | 'model'
export type CatalogQuotaDisplay = 'windows' | 'money' | 'none'
export type PeakRule = readonly [fromUtcHour: number, toUtcHour: number]

export interface CatalogModelSpec {
  readonly input?: readonly ('text' | 'image')[]
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly responseFormats?: readonly ('text' | 'json_object' | 'json_schema')[]
  /** Takes tools marked strict. Unless said here, only a model that takes a JSON schema does. */
  readonly strictTools?: boolean
  readonly toolChoices?: readonly ('auto' | 'required' | 'function')[]
  readonly parallelToolCalls?: boolean
}

/** The add dialog's own words for a plan. A plan that has one is offered there. */
export interface CatalogIntro {
  readonly zhName: string
  readonly enName: string
  /** Extra words that find it: Chinese names, pinyin, old names. */
  readonly keywords: readonly string[]
  readonly planNote?: Readonly<{ zh: string; en: string }>
  /** The provider's own switch for charges beyond the plan, said where the user confirms it is off. */
  readonly overageSwitch?: Readonly<{ zh: string; en: string }>
  /** What the provider's own published terms say about accounts, sharing and forwarding. */
  readonly tos?: Readonly<{ zh: string; en: string }>
}

export interface CatalogProfile {
  readonly id: string
  readonly aliases: readonly string[]
  readonly variant: string
  readonly tier: CatalogTier
  readonly name: string
  readonly shortName: string
  readonly api: 'openai-completions'
  readonly exactBases: readonly `https://${string}`[]
  readonly defaultProvider: string
  readonly providerIds: readonly string[]
  readonly credentialKind: CatalogCredentialKind
  readonly enrollment: CatalogEnrollment
  readonly allowBuiltinBare: boolean
  readonly supportedModelIds: readonly string[]
  readonly flash1214Ids: readonly string[]
  /** Previously routed by default. Never accepted for discovery, probing or sending. */
  readonly retiredFlashIds?: readonly string[]
  readonly modelSpecs?: Readonly<Record<string, CatalogModelSpec>>
  readonly unsupportedModelHint?: string
  readonly meterMode: CatalogMeterMode
  readonly quota: CatalogQuotaKind
  readonly billingBoundary: CatalogBillingBoundary
  readonly overageConsent?: CatalogOverageConsent
  readonly overageWarning?: 'paid-addon-packs-auto-deducted' | 'verify-paid-addon-packs' | 'verify-overage-postpaid'
    | 'ark-coding-overage-unconfirmed'
    | 'interactive-coding-tools-only' | 'paid-credit-packs-auto-deducted' | 'kimi-extra-usage-auto-deducted'
    | 'stepfun-global-unmetered' | 'tencent-personal-unmetered' | 'qianfan-no-flash-1214'
    | 'bailian-personal-unmetered' | 'qianfan-personal-unmetered' | 'zenmux-extra-usage-unmetered'
  readonly dailyModelCapRest?: boolean
  readonly quotaErrorCodes?: readonly string[]
  readonly strictMeter?: boolean
  readonly requireFreshWindows?: boolean
  readonly requirePrepaid?: boolean
  readonly quotaCredential?: Readonly<{ kind: 'bearer-sk-mg-v1'; optional: true; keyPage: string; env: string }>
  readonly planErrorHints?: boolean
  readonly modelAliases?: Readonly<Record<string, string>>
  /** False when the endpoint rejects the developer role. */
  readonly supportsDeveloperRole?: boolean
  /** The plan forbids scripts, batch jobs and other unattended use. */
  readonly interactiveOnly?: boolean
  readonly paidAddonPacks?: boolean
  readonly scope: CatalogScope
  readonly peakRules: readonly PeakRule[]
  readonly defaultLimit: number
  readonly sharedAccountCache: boolean
  readonly quotaDisplay: CatalogQuotaDisplay
  readonly keyPage?: string
  readonly sessionHeader?: string
  readonly snapshotCheck?: 'opencode-go'
  readonly core?: boolean
  readonly maxOutputCap?: number
  readonly minUsdWarn?: number
  readonly intro?: CatalogIntro
}

export interface ProfileBindingInput {
  readonly providerId?: string
  readonly token?: string
  readonly baseURL?: string
  readonly api?: string
  readonly model?: string
  readonly models?: readonly (string | { readonly id?: unknown })[]
  readonly requireFlash1214?: boolean
}

export type ProfileBindingRejectReason =
  | 'AUTH_INVALID'
  | 'INVALID_BASE_URL'
  | 'UNKNOWN_ENDPOINT'
  | 'PROVIDER_MISMATCH'
  | 'UNSUPPORTED_API'
  | 'BARE_NOT_ALLOWED'
  | 'MODEL_MISSING'
  | 'MODEL_NOT_ALLOWED'
  | 'FLASH_1214_NOT_SUPPORTED'

export type ProfileBindingResult =
  | Readonly<{
      ok: true
      profile: CatalogProfile
      baseURL: string
      model: string
      bare: boolean
      isFlash1214: boolean
      classification: 'subscription' | 'official-balance' | 'unverified' | 'mixed'
    }>
  | Readonly<{
      ok: false
      classification: 'payg-or-unknown' | 'rejected'
      reason: ProfileBindingRejectReason
      profile?: CatalogProfile
    }>

export declare function isValidCredentialForKind(kind: unknown, token: unknown): token is string
export declare const DEFAULT_SESSION_HEADER: 'x-opencode-session'
export declare const CATALOG_PROFILES_0615: readonly CatalogProfile[]
export declare function getCatalogProfile(idOrAlias: string): CatalogProfile | undefined
export declare function normalizeExactBase(raw: unknown): string | undefined
export declare function getCatalogProfileByBase(baseURL: unknown): CatalogProfile | undefined
export declare function resolveProfileBinding(input?: ProfileBindingInput): ProfileBindingResult
