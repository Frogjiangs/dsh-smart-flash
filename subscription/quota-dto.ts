import type { BuiltinProfileDef, ProfileQuotaKind as QuotaKind, ProfileBillingKind as BillingKind, ProfileLimitSource as LimitSource } from './profiles/builtin.ts'

export type ChannelMatchRule = {
  readonly providerIds?: readonly string[]; readonly baseURLs?: readonly string[]
  readonly apis?: readonly string[]; readonly allowBuiltinBare?: boolean
}
export type ChannelDescriptor = {
  readonly id: string; readonly name: string; readonly shortName: string; readonly defaultProvider?: string
  readonly match: ChannelMatchRule; readonly modelIds: readonly string[]; readonly approvedBaseURLs: readonly string[]
  readonly quota: QuotaKind; readonly billing: BillingKind
  readonly defaultLimit: number; readonly limitSource: LimitSource; readonly safetyLimit: number
  readonly sessionHeader?: string; readonly snapshotCheck?: BuiltinProfileDef['snapshotCheck']
  readonly core?: boolean; readonly custom?: true
  readonly catalog?: BuiltinProfileDef['catalog']; readonly enrollment?: BuiltinProfileDef['enrollment']
  readonly overageWarning?: BuiltinProfileDef['overageWarning']
  readonly requiredModelPrefixes?: readonly string[]; readonly flashAliases?: readonly string[]
  readonly modelPrefixHint?: string; readonly strictMeter?: boolean; readonly planErrorHints?: boolean
}
export type StoredProviderProfile = {
  name?: unknown; displayName?: unknown; api?: unknown; baseURL?: unknown
  apiKeyEnv?: unknown; headers?: unknown; models?: unknown
}
export type DiscoveryStatus = 'auto-enrolled' | 'opt-in-required' | 'excluded'
export type DiscoveredChannel = {
  providerId: string; name: string; route?: string; model?: string
  /** Custom routes only. An empty ID means there is no verified price sheet for this address. */
  guideId?: string
  /** Host comparison value for a custom destination. Never the actual endpoint URL. */
  customTarget?: string
  /** A second profile adds other usable models under an existing subscription limit. */
  sharedCredential?: boolean
  enrollment?: BuiltinProfileDef['enrollment']; overageWarning?: BuiltinProfileDef['overageWarning']
  billing: BillingKind; quota: QuotaKind; status: DiscoveryStatus; reason?: string
  limit: number; limitSource: LimitSource; bound?: boolean; enabled?: boolean; elsewhere?: boolean
}
