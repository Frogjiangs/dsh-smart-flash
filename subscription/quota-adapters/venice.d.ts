import type { QuotaAdapter, Reading } from './types.mjs'

export declare const VENICE_MIN_USD: 1
export declare const VENICE_TARGETS: Readonly<{
  default: Readonly<{
    variant: 'default'
    baseURL: 'https://api.venice.ai/api/v1'
    rateLimitsEndpoint: string
  }>
}>
export declare function parseVeniceRateLimits(raw: unknown, observedAt?: number, diff?: (...args: unknown[]) => void): Reading
export declare const veniceAdapter: QuotaAdapter<'venice'>
export default veniceAdapter
