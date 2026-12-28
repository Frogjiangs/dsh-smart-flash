export type LockHolder = Readonly<{
  pid: number
  ownerId: string
  acquiredAt: number
  host: string
  /** Seconds since the computer started, when the lock was taken. Absent from locks of 0.8 and earlier. */
  uptime?: number
}>

export type PoolLockHandle = Readonly<{
  lockPath: string
  ownerId: string
  release(): boolean
}>

export type PoolLockAcquireOptions = Readonly<{
  ownerId: string
  now?: number
  force?: boolean
  isAlive?: (pid: number) => boolean
  uptime?: number
}>

export type PoolLockResult =
  | Readonly<{ ok: true, lock: PoolLockHandle | null }>
  | Readonly<{ ok: false, code: 'OWNER_LOCKED', reason: 'OWNER_LOCKED', holder: LockHolder | null, lockPath: string }>

export declare function isMemoryPath(dbPath: string): boolean
export declare function lockPathFor(dbPath: string): string | null
export declare function isPidAlive(pid: number): boolean
export declare function isLockHeld(lockPath: string): boolean
export declare function readLockHolder(lockPath: string): LockHolder | null
export declare function acquirePoolLock(lockPath: string | null, options: PoolLockAcquireOptions): PoolLockResult
