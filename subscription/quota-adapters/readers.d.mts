import type { NoteDifference } from '../differences.ts'
import type { QuotaReading, Target } from '../native.mjs'
import type { ProfileQuotaKind } from '../profiles/builtin.ts'
import type { CatalogProfile } from '../profiles/catalog-0615.mjs'
export { runSnapshotPreflight } from './go.mjs'

export declare function isWindowExpired(window: { readonly resetsAt?: string } | undefined): boolean
export declare function confirmGoCatalog(signal?: AbortSignal, onDiff?: NoteDifference): Promise<void>

type Reader = (context: {
  binding: Target
  token: string | undefined
  signal: AbortSignal
  catalog?: CatalogProfile
  onDiff?: NoteDifference
}) => Promise<QuotaReading>

export declare const QUOTA_READERS: Readonly<Record<ProfileQuotaKind, Reader>>
export declare function getQuotaReader(quota: ProfileQuotaKind): Reader
export declare function getQuotaReader(quota: unknown): Reader | undefined
