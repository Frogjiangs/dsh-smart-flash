import type { QuotaAdapter, Reading } from './types.mjs'

export declare const CHUTES_INVOICE_BILLING_BIT: 256
export declare const CHUTES_MIN_MONTHLY_PRICE: 10
export declare const CHUTES_TARGETS: Readonly<{
  default: Readonly<{
    variant: 'default'
    baseURL: 'https://llm.chutes.ai/v1'
    usageEndpoint: string
    meEndpoint: string
  }>
}>
export declare function parseChutesReading(usage: unknown, me: unknown, observedAt?: number, diff?: (...args: unknown[]) => void): Reading
export declare const chutesAdapter: QuotaAdapter<'chutes'>
export default chutesAdapter
