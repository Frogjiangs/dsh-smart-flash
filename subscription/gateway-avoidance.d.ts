export declare const DEFAULT_AVOIDANCE_TTL_MS: 30000
export declare const DEFAULT_AVOIDANCE_MAX_ENTRIES: 256

export interface AccountAvoidanceOptions {
  readonly ttlMs?: number
  readonly maxEntries?: number
}

export interface AccountAvoidance {
  readonly ttlMs: number
  readonly maxEntries: number
  readonly size: number
  markFailure(endpointId: string, now?: number, status?: number): boolean
  clear(endpointId: string): boolean
  isAvoided(endpointId: string, now?: number): boolean
  preferHealthy(candidateIds: Iterable<string> | null | undefined, now?: number): Set<string>
  prune(now?: number): number
  reset(): void
}

export declare function isAvoidableStatus(status: unknown): status is number
export declare function createAccountAvoidance(options?: AccountAvoidanceOptions): AccountAvoidance
