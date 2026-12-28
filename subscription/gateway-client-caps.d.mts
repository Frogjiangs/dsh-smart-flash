export interface ClientCap { readonly maxConcurrent?: number, readonly maxPerWindow?: number }

/** With neither `defaultMaxConcurrent` nor `maxPerWindow`, only clients that have a cap are limited. */
export interface ClientLimiterOptions {
  defaultMaxConcurrent?: number
  maxClients?: number
  windowMs?: number
  maxPerWindow?: number
  now?: () => number
}

export type ClientAdmission =
  | { ok: true, release: () => void }
  | { ok: false, status: 429, code: 'RATE_LIMITED', reason: 'concurrency' | 'burst', retryAfterSec: number }

/** A null limit means that nobody set one. */
export type ClientCounts = Readonly<{ active: number, limit: number | null, windowUsed: number, windowLimit: number | null }>

export interface ClientLimiter {
  /** `cap` is applied first, as with setClientCap, and stays until clearClient or idle eviction. */
  acquire(clientId: string, cap?: ClientCap): ClientAdmission
  /** False when the table is full of active clients. */
  setClientCap(clientId: string, cap: ClientCap): boolean
  clearClient(clientId: string): void
  /** Lists only the clients that have limits. */
  snapshot(): Readonly<Record<string, ClientCounts>>
  reset(): void
}

export declare function createClientLimiter(options?: ClientLimiterOptions): ClientLimiter
