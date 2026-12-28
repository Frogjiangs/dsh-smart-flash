import type { QuotaAdapter } from './types.mjs'
import type { LegacyWindow } from './reset.mjs'
export { isWindowExpired } from './reset.mjs'

export declare const GO_FLASH_MODEL: 'deepseek-v4.1-flash'
export declare const GO_SNAPSHOT: 'deepseek/deepseek-v4.1-flash-1214'
export declare const GO_ORIGIN: 'https://opencode.ai/inference/go'
export declare function verifyGoCatalog(catalog: unknown): boolean
export declare function runSnapshotPreflight<Diff = unknown>(
  snapshotCheck: string | undefined,
  signal: AbortSignal | undefined,
  confirmCatalog: (signal: AbortSignal | undefined, onDiff?: Diff) => unknown,
  onDiff?: Diff,
): Promise<void>
export declare function parseGoUsage(json: unknown, now?: number): {
  eligible: boolean
  snapshot: typeof GO_SNAPSHOT
  windows: (LegacyWindow<'rolling' | 'weekly' | 'monthly'> & { resetsAt: string })[]
} | undefined
export declare const goAdapter: QuotaAdapter<'go'>
export default goAdapter
