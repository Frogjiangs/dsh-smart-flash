import type { QuotaAdapter } from './types.mjs'
import type { LegacyWindow } from './reset.mjs'

export declare const EXTRA_GRACE_MS: 1500
/** Undefined when neither a count nor an exceeded flag can be used. */
export declare function commandUsageWindow<Key extends 'rolling' | 'weekly' | 'monthly'>(
  key: Key, used: unknown, cap: unknown, resetAt?: unknown, exceeded?: unknown): LegacyWindow<Key> | undefined
export declare function parseCommandPlan(data: unknown, now?: number): {
  inactive: boolean, active: boolean, start: string | undefined, end: string | undefined
}
export declare function commandAllowance(credits: unknown, summary: unknown, start?: string): {
  direct: number | undefined, inferred: number | undefined
}
export declare function parseCommandCode(data: unknown, subscriptions?: unknown, summary?: unknown, now?: number): {
  eligible: boolean
  windows?: LegacyWindow<'rolling' | 'weekly' | 'monthly'>[]
  cashOnly?: true
  resetsAt?: string
  includedUsd?: number
  allowanceUsd?: number
  reason?: 'INSUFFICIENT_CREDITS' | 'SUBSCRIPTION_UNPROVEN'
  /** Stopped over the plan or its billing, not because its quota is used up. */
  billingUnverified?: true
} | undefined
export declare function createCommandCodeAdapter(graceMs?: number): QuotaAdapter<'command-code'>
export declare const commandCodeAdapter: QuotaAdapter<'command-code'>
export default commandCodeAdapter
