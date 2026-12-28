import type { QuotaAdapter } from './types.mjs'

export declare const DEEPSEEK_BALANCE_PATH: '/user/balance'
export declare function parseDeepSeekBalance(json: unknown): {
  eligible: boolean
  balanceCny?: number
  balanceUsd?: number
  reason?: 'OFFICIAL_BALANCE_INSUFFICIENT'
  quotaUnknown?: true
} | undefined
export declare function classifyDeepSeekLegacyError(error: unknown, aborted?: boolean):
  | { eligible: false, reason: 'OFFICIAL_BALANCE_INSUFFICIENT' }
  | {
      eligible: true
      quotaUnknown: true
      transientError?: true
      reason?: 'QUOTA_UNAVAILABLE' | `SERVICE_HTTP_${429 | 500 | 502 | 503 | 504}`
    }
export declare const deepseekAdapter: QuotaAdapter<'deepseek'>
export default deepseekAdapter
