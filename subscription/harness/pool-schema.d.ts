export type SqliteDatabase = {
  exec(sql: string): void
  prepare(sql: string): {
    get(...args: unknown[]): Record<string, unknown> | undefined
    all(...args: unknown[]): Record<string, unknown>[]
  }
}

export declare const MAX_BUSY_TIMEOUT_MS: number
export declare const DEFAULT_BUSY_TIMEOUT_MS: number
export declare const DEFAULT_SHUTDOWN_BUDGET_MS: number

export declare function clampBusyTimeout(requested?: number, budgetMs?: number): number
export declare function isBusyError(error: unknown): boolean
export declare function busyError(cause?: unknown): Error & { code: 'SQLITE_BUSY', reason: 'SQLITE_BUSY' }
export declare function ensureSchema(db: SqliteDatabase, memory: boolean): void
