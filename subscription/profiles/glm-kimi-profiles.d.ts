export type GlmCodingPlanId = 'glm-coding-plan-cn' | 'glm-coding-plan-global'
export type KimiCodePlanId = 'kimi-code-plan-cn' | 'kimi-code-plan-global'
export type GlmKimiProfileId = GlmCodingPlanId | KimiCodePlanId
export type GlmKimiVariant = 'cn' | 'global'
export type GlmModelId = 'glm-5.4' | 'glm-5.3' | 'glm-5.3-flash'
export type KimiModelId =
  | 'k3.2-flash'
  | 'k3.1-pro'
  | 'k3.1-pro-highspeed'
  | 'kimi-for-coding'
  | 'kimi-for-coding-highspeed'
  | 'k3'
  | 'k3-256k'
export type GlmKimiOverageWarning = 'glm-credits-pack-or-overage' | 'kimi-extra-usage-auto-deducted'

interface SharedPlanProfile<Id extends GlmKimiProfileId> {
  readonly id: Id
  readonly aliases: readonly string[]
  readonly variant: GlmKimiVariant
  readonly name: string
  readonly shortName: string
  readonly api: 'openai-completions'
  readonly defaultProvider: Id
  readonly providerIds: readonly Id[]
  readonly enrollment: 'opt-in'
  readonly allowBuiltinBare: false
  readonly flash1214Ids: readonly []
  readonly billingBoundary: 'requires-proof'
  readonly supportsDeveloperRole: false
  readonly interactiveOnly: true
  readonly scope: 'account'
  readonly defaultLimit: 2
  readonly sharedAccountCache: false
  readonly keyPage: string
}

/** No quota API is documented and keys have no public prefix, so nothing about billing can be checked. */
export interface GlmCatalogProfile extends SharedPlanProfile<GlmCodingPlanId> {
  readonly tier: 'B'
  readonly exactBases: readonly ('https://open.bigmodel.cn/api/coding/paas/v4' | 'https://api.z.ai/api/coding/paas/v4')[]
  readonly credentialKind: 'bearer'
  readonly supportedModelIds: readonly GlmModelId[]
  readonly meterMode: 'none'
  readonly quota: 'none'
  readonly quotaDisplay: 'none'
  readonly overageWarning: 'glm-credits-pack-or-overage'
  readonly paidAddonPacks: true
  readonly peakRules: readonly (readonly [6, 10])[]
}

/** Quota can be read, but the reading never proves that Extra Usage is off. */
export interface KimiCatalogProfile extends SharedPlanProfile<KimiCodePlanId> {
  readonly tier: 'A'
  readonly exactBases: readonly ('https://api.kimi.com/coding/v1' | 'https://api.kimi.ai/coding/v1')[]
  readonly credentialKind: 'bearer-sk-kimi'
  readonly supportedModelIds: readonly KimiModelId[]
  readonly meterMode: 'http'
  readonly quota: 'kimi'
  readonly quotaDisplay: 'windows'
  readonly overageWarning: 'kimi-extra-usage-auto-deducted'
  readonly peakRules: readonly []
}
export type GlmKimiCatalogProfile = GlmCatalogProfile | KimiCatalogProfile

export interface GlmKimiBindingInput {
  readonly providerId?: string
  readonly token?: string
  readonly baseURL?: string
  readonly api?: string
  readonly model?: string
  readonly models?: readonly (string | { readonly id?: unknown })[]
  readonly requireFlash1214?: boolean
}
export type GlmKimiBindingRejectReason =
  | 'AUTH_INVALID'
  | 'INVALID_BASE_URL'
  | 'UNKNOWN_ENDPOINT'
  | 'PROVIDER_MISMATCH'
  | 'UNSUPPORTED_API'
  | 'BARE_NOT_ALLOWED'
  | 'MODEL_MISSING'
  | 'MODEL_NOT_ALLOWED'
  | 'FLASH_1214_NOT_SUPPORTED'
export type GlmKimiBindingResult =
  | Readonly<{
      ok: true
      profile: GlmKimiCatalogProfile
      baseURL: string
      model: string
      bare: false
      isFlash1214: false
      classification: 'unverified'
    }>
  | Readonly<{
      ok: false
      classification: 'payg-or-unknown' | 'rejected'
      reason: GlmKimiBindingRejectReason
      profile?: GlmKimiCatalogProfile
    }>

export declare const GLM_CODING_PLAN_MODELS: readonly GlmModelId[]
export declare const KIMI_CODE_PLAN_MODELS: readonly KimiModelId[]
export declare const GLM_KIMI_REJECTED_PAYG_BASES: readonly `https://${string}`[]
export declare const GLM_KIMI_OVERAGE_NOTICES: Readonly<Record<GlmKimiOverageWarning, Readonly<{ en: string, zh: string }>>>
export declare const GLM_CODING_PLAN_CN: GlmCatalogProfile
export declare const GLM_CODING_PLAN_GLOBAL: GlmCatalogProfile
export declare const KIMI_CODE_PLAN_CN: KimiCatalogProfile
export declare const KIMI_CODE_PLAN_GLOBAL: KimiCatalogProfile
export declare const GLM_KIMI_PROFILES_0619: readonly GlmKimiCatalogProfile[]
/** The profiles to put in the catalog. GLM is held back by its terms. */
export declare const KIMI_PROFILES_0619: readonly KimiCatalogProfile[]

export declare function isValidKimiCodeKey(secret: unknown): secret is `sk-kimi-${string}`
export declare function resolveGlmKimiProfileBinding(input?: GlmKimiBindingInput): GlmKimiBindingResult
