import type { CatalogModelSpec, PeakRule } from './catalog-0615.mjs'

export type MiniMaxProfileId = 'minimax-m-plan-cn' | 'minimax-m-plan-global'
export type MiniMaxProfileVariant = 'cn' | 'global'
export type MiniMaxModelId = 'DeepSeek-Flash' | 'MiniMax-M4' | 'MiniMax-M3.1-Flash'

export interface MiniMaxCatalogProfile {
  readonly id: MiniMaxProfileId
  readonly aliases: readonly string[]
  readonly variant: MiniMaxProfileVariant
  readonly tier: 'A'
  readonly name: string
  readonly shortName: string
  readonly api: 'openai-completions'
  readonly exactBases: readonly (`https://api.minimax.cn/v1` | `https://api.minimax.io/v1`)[]
  readonly defaultProvider: MiniMaxProfileId
  readonly providerIds: readonly [MiniMaxProfileId]
  readonly credentialKind: 'bearer-sk-cp'
  readonly enrollment: 'opt-in'
  readonly allowBuiltinBare: false
  readonly supportedModelIds: readonly MiniMaxModelId[]
  readonly flash1214Ids: readonly ['DeepSeek-Flash']
  readonly modelSpecs: Readonly<Record<MiniMaxModelId, CatalogModelSpec>>
  readonly meterMode: 'http'
  readonly quota: 'minimax'
  readonly billingBoundary: 'mixed'
  readonly overageConsent: 'minimax-credit-pack'
  readonly overageWarning: 'paid-credit-packs-auto-deducted'
  readonly scope: 'account'
  readonly peakRules: readonly PeakRule[]
  readonly defaultLimit: 2
  readonly sharedAccountCache: false
  readonly quotaDisplay: 'windows'
  readonly keyPage: string
}

export interface MiniMaxBindingInput {
  readonly providerId?: string
  readonly token?: string
  readonly baseURL?: string
  readonly api?: string
  readonly model?: string
  readonly models?: readonly (string | { readonly id?: unknown })[]
  readonly requireFlash1214?: boolean
}

export type MiniMaxBindingRejectReason =
  | 'AUTH_INVALID'
  | 'INVALID_BASE_URL'
  | 'UNKNOWN_ENDPOINT'
  | 'PROVIDER_MISMATCH'
  | 'UNSUPPORTED_API'
  | 'BARE_NOT_ALLOWED'
  | 'MODEL_MISSING'
  | 'MODEL_NOT_ALLOWED'

export type MiniMaxBindingResult =
  | Readonly<{
      ok: true
      profile: MiniMaxCatalogProfile
      baseURL: string
      model: MiniMaxModelId
      bare: false
      isFlash1214: boolean
      classification: 'mixed'
    }>
  | Readonly<{
      ok: false
      classification: 'payg-or-unknown' | 'rejected'
      reason: MiniMaxBindingRejectReason
      profile?: MiniMaxCatalogProfile
    }>

export declare const MINIMAX_M_PLAN_MODELS: readonly MiniMaxModelId[]
export declare const MINIMAX_FLASH_1214_IDS: readonly ['DeepSeek-Flash']
export declare const MINIMAX_REJECTED_PAYG_BASES: readonly [
  'https://api-us.minimax.io/v1',
  'https://api-us.minimax.io/anthropic',
]
export declare const MINIMAX_REJECTED_PAYG_MODELS: readonly ['MiniMax-M4-Highspeed']
export declare const MINIMAX_M_PLAN_CN: MiniMaxCatalogProfile
export declare const MINIMAX_M_PLAN_GLOBAL: MiniMaxCatalogProfile
export declare const MINIMAX_PROFILES_0618: readonly [MiniMaxCatalogProfile, MiniMaxCatalogProfile]

export declare function isValidMiniMaxSubscriptionKey(secret: unknown): secret is `sk-cp-${string}`
export declare function resolveMiniMaxProfileBinding(input?: MiniMaxBindingInput): MiniMaxBindingResult
