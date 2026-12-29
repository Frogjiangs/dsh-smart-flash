import type { CatalogIntro, CatalogModelSpec } from './catalog-0615.mjs'

export type BailianProfileId =
  | 'bailian-coding-plan'
  | 'bailian-coding-cn'
  | 'qwen-token-plan-individual'
  | 'qwen-token-plan-individual-cn'

export type BailianOverageWarning =
  | 'interactive-coding-tools-only'
  | 'bailian-personal-unmetered'

export type PeakRule = readonly [fromUtcHour: number, toUtcHour: number]

export interface BailianCatalogProfile {
  readonly id: BailianProfileId
  readonly aliases: readonly string[]
  readonly variant: 'intl' | 'cn' | 'intl-individual' | 'cn-individual'
  readonly tier: 'B'
  readonly name: string
  readonly shortName: string
  readonly api: 'openai-completions'
  readonly exactBases: readonly `https://${string}`[]
  readonly defaultProvider: BailianProfileId
  readonly providerIds: readonly string[]
  readonly credentialKind: 'bearer-sk-sp'
  readonly enrollment: 'opt-in'
  readonly allowBuiltinBare: boolean
  readonly supportedModelIds: readonly string[]
  readonly flash1214Ids: readonly string[]
  readonly modelSpecs?: Readonly<Record<string, CatalogModelSpec>>
  readonly meterMode: 'none'
  readonly quota: 'none'
  readonly billingBoundary: 'requires-proof' | 'mixed'
  readonly overageConsent?: 'bailian-personal-plan'
  readonly overageWarning: BailianOverageWarning
  readonly quotaErrorCodes?: readonly string[]
  readonly supportsDeveloperRole: false
  readonly interactiveOnly?: true
  readonly paidAddonPacks: boolean
  readonly scope: 'account'
  readonly peakRules: readonly PeakRule[]
  readonly defaultLimit: number
  readonly sharedAccountCache: false
  readonly quotaDisplay: 'none'
  readonly keyPage?: string
  readonly maxOutputCap?: number
  readonly intro?: CatalogIntro
}

export interface BailianBindingInput {
  readonly providerId?: string
  readonly token?: string
  readonly baseURL?: string
  readonly api?: string
  readonly model?: string
  readonly models?: readonly (string | { readonly id?: unknown })[]
  readonly requireFlash1214?: boolean
}

export type BailianRejectReason =
  | 'AUTH_INVALID'
  | 'INVALID_BASE_URL'
  | 'UNKNOWN_ENDPOINT'
  | 'PROVIDER_MISMATCH'
  | 'UNSUPPORTED_API'
  | 'BARE_NOT_ALLOWED'
  | 'MODEL_MISSING'
  | 'MODEL_NOT_ALLOWED'
  | 'FLASH_1214_NOT_SUPPORTED'

export type BailianBindingResult =
  | Readonly<{
      ok: true
      profile: BailianCatalogProfile
      baseURL: string
      model: string
      bare: boolean
      isFlash1214: boolean
      classification: 'unverified' | 'mixed'
    }>
  | Readonly<{
      ok: false
      classification: 'payg-or-unknown' | 'rejected'
      reason: BailianRejectReason
      profile?: BailianCatalogProfile
    }>

export interface GatewayProofLike {
  readonly state?: string
  readonly spendPolicy?: string
  readonly validUntil?: number
}

export interface RoleNormalizationOptions {
  readonly supportsDeveloperRole?: boolean
}

export interface UpstreamMessageLike {
  readonly role?: string
  readonly [key: string]: unknown
}

export declare const FLASH_1214: 'deepseek-v4.1-flash-1214'
export declare const BAILIAN_CODING_MODELS: readonly [
  'qwen3.7-plus',
  'qwen3.6-plus',
  'qwen3.5-plus',
  'kimi-k2.5',
  'glm-5',
  'MiniMax-M2.5',
]
export declare const BAILIAN_TOKEN_INDIVIDUAL_MODELS: readonly string[]
export declare const BAILIAN_EXCLUDED_REINSTATED_IDS: readonly [
  'qwen-token-plan-individual',
  'qwen-token-plan-individual-cn',
]
export declare const BAILIAN_TEAM_PROVIDER_IDS: readonly [
  'qwen-token-plan',
  'qwen-token-plan-cn',
  'qwen-bailian-token-global',
  'qwen-bailian-token-cn',
]
export declare const BAILIAN_PROFILES_0618: readonly BailianCatalogProfile[]

export declare function isBailianCredential(secret: unknown): secret is string
export declare function normalizeExactBase(raw: unknown): string | undefined
export declare function getBailianProfile(idOrAlias: string): BailianCatalogProfile | undefined
export declare function getBailianProfilesByBase(baseURL: unknown): readonly BailianCatalogProfile[]
export declare function resolveBailianBinding(input?: BailianBindingInput): BailianBindingResult
export declare function canAdmitBailianToGateway(
  profile: Partial<Pick<BailianCatalogProfile, 'interactiveOnly' | 'meterMode' | 'billingBoundary'>> | undefined,
  proof?: GatewayProofLike,
  now?: number,
): boolean
export declare function normalizeUpstreamRoles<T extends UpstreamMessageLike>(
  messages: readonly T[],
  options?: RoleNormalizationOptions,
): (T | (Omit<T, 'role'> & { role: 'system' }))[]
