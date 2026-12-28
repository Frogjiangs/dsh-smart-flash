export declare const POSIX_DIR_MODE: 0o700
export declare const POSIX_FILE_MODE: 0o600

export interface PosixEntry {
  mode: number
  uid?: number
  isDirectory?(): boolean
  isFile?(): boolean
  isSymbolicLink?(): boolean
}

export interface PosixModeOptions {
  platform?: NodeJS.Platform
  uid?: number
  statSync?: (path: string) => PosixEntry
  chmodSync?: (path: string, mode: number) => void
  openSync?(path: string, flags: string | number, mode?: number): number
  closeSync?: (fd: number) => void
  fstatSync?: (fd: number) => PosixEntry
  fchmodSync?: (fd: number, mode: number) => void
}

export interface PrivateDirectoryOptions extends PosixModeOptions {
  mkdirSync?: (path: string, options?: { recursive?: boolean; mode?: number }) => unknown
}

export interface EnsureSqliteOptions extends PrivateDirectoryOptions {
  existsSync?: (path: string) => boolean
  readOnly?: boolean
}

export interface EnsureSqliteResult {
  created: boolean
  skipped: boolean
}

export interface PaidScopeOptions {
  existsSync?: (path: string) => boolean
  realpathNative?: (path: string) => string
}

export type CanonicalPaidScope =
  | { key: `mem:${string}`; disk: false }
  | { key: `disk:${string}`; disk: true; dir: string }

export declare function shouldRetryFileError(code: string | undefined, platform?: NodeJS.Platform): boolean
export declare function ensurePrivateFile(path: string): void
export declare function tightenPosixMode(filePath: string, mode?: number, opts?: PosixModeOptions): boolean
export declare function ensurePrivateDirectory(dir: string, opts?: PrivateDirectoryOptions): void
/** Quiescent preparation before opening SQLite. */
export declare function ensurePrivateSqliteFile(dbPath: string, opts?: EnsureSqliteOptions): EnsureSqliteResult
/** Check live database and sidecar modes without opening or closing any descriptor. */
export declare function verifyPrivateSqliteFiles(dbPath: string, opts?: EnsureSqliteOptions): void
export declare function sqliteFilePath(path: string): string
export declare function prepareWritableSqlite(path: string): string
export declare function isDiskPaidScope(scope: string | undefined, platform?: NodeJS.Platform, opts?: Pick<PaidScopeOptions, 'existsSync'>): scope is string
export declare function canonicalizePaidScope(scope: string, platform?: NodeJS.Platform, opts?: PaidScopeOptions): CanonicalPaidScope
