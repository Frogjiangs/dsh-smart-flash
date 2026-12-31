export interface StoredClientCap {
  readonly maxConcurrent?: number
  readonly maxPerWindow?: number
}

export interface ClientCapsStore {
  readonly unreadable: boolean
  /** Unknown format or capacity. Never offer a reset for this file. */
  readonly unsupported: boolean
  /** Explicit recovery only. Back up the same damaged bytes before resetting. */
  resetDamaged(): void
  capFor(clientId: string): StoredClientCap | undefined
  snapshot(): Readonly<Record<string, StoredClientCap>>
  setClientCap(clientId: string, patch: StoredClientCap): StoredClientCap
  clearClient(clientId: string): boolean
  clearAll(): string[]
  /** Apply current rules once and return IDs rejected by the limiter. */
  hydrate(limiter: { setClientCap(id: string, cap: StoredClientCap): boolean }): string[]
}

/** Pass the owner's data root, which contains the gateway directory. */
export declare function openClientCapsStore(root: string, opts?: { waitMs?: number }): ClientCapsStore
export declare function withCapsLock<T>(file: string, fn: () => T, waitMs?: number): T
