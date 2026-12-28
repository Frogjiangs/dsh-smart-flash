import type { QuotaAdapter } from './types.mjs'
import type { LegacyWindow } from './reset.mjs'

export declare const SYNTHETIC_QUOTAS_PATH: '/v2/quotas'
export declare function parseSyntheticQuotas(data: unknown, now?: number): {
  eligible: boolean
  windows: LegacyWindow[]
} | undefined
export declare const syntheticAdapter: QuotaAdapter<'synthetic'>
export default syntheticAdapter
