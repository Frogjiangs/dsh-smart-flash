import type { CatalogProfile } from '../profiles/catalog-0615.mjs'
import type { HttpQuotaKind, QuotaAdapter, ReadContext, Reading } from './types.mjs'
export { readingToMeterReasonCode } from './window.mjs'

export declare const DECLARED_HTTP_QUOTA_KINDS: readonly HttpQuotaKind[]
export declare const QUOTA_ADAPTERS: { readonly [K in HttpQuotaKind]: QuotaAdapter<K> }
export declare function assertRegistryCompleteness<K extends string = HttpQuotaKind>(
  registry?: unknown, declaredKinds?: readonly K[],
): readonly K[]
export declare function isHttpQuotaKind(kind: unknown): kind is HttpQuotaKind
export declare function getQuotaAdapter<K extends HttpQuotaKind>(kind: K): QuotaAdapter<K>
export declare function getQuotaAdapter(kind: unknown): QuotaAdapter | undefined
export declare function normalizeLegacyQuotaKind(kind: unknown): HttpQuotaKind | undefined

type UnmeteredContext = Readonly<{
  now?: number
  profile?: Pick<CatalogProfile, 'credentialKind'>
  token?: string
  get?: unknown
}>
export declare function dispatchQuotaRead(kind: 'none', ctx?: UnmeteredContext): Promise<Reading>
export declare function dispatchQuotaRead<const K>(kind: K, ctx: K extends HttpQuotaKind ? ReadContext<K> : UnmeteredContext): Promise<Reading>
export declare function listRegisteredQuotaKinds(): readonly HttpQuotaKind[]
export default QUOTA_ADAPTERS
