import type { ChildProcess, SpawnOptions } from 'node:child_process'

export declare const ES_CONTINUOUS: 0x80000000
export declare const ES_SYSTEM_REQUIRED: 0x00000001

export type KeepAwakeHoldResult = 'active' | 'battery' | 'failed' | 'unsupported'
export type PowerSourceState = 'ac' | 'battery' | 'unknown'

export interface KeepAwakeDriver {
  readonly platform: NodeJS.Platform
  readonly supported: boolean
  hold(): KeepAwakeHoldResult
  release(): void
}

export interface PlatformKeepAwakeDriver extends KeepAwakeDriver {
  isActive(): boolean
  acquire(): KeepAwakeHoldResult
  dispose(): void
}

export interface KoffiLike {
  load(path: string): {
    func(cc: string, name: string, ret: string, args: unknown[]): (...args: unknown[]) => unknown
  }
  struct(fields: Record<string, string>): unknown
  pointer(type: unknown): unknown
  out(type: unknown): unknown
}

export interface Win32PowerApi {
  setThreadExecutionState(flags: number): number
  getSystemPowerStatus(out: Record<string, number>): number
}

export interface KeepAwakeChildLike {
  readonly exitCode: number | null
  readonly signalCode: NodeJS.Signals | null
  readonly stdin?: {
    end?: () => void
    on?: (event: string, listener: (...args: unknown[]) => void) => unknown
    off?: (event: string, listener: (...args: unknown[]) => void) => unknown
  } | null
  kill?: (signal?: NodeJS.Signals | number) => boolean
  unref?: () => void
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

export interface Win32KeepAwakeOptions {
  koffi?: KoffiLike
  win32Power?: Win32PowerApi
  loadKoffi?: () => KoffiLike | undefined
}

export interface LinuxPowerReadOptions {
  powerSupplyDir?: string
  readdirSync?: (path: string) => readonly string[]
  readFileSync?: (path: string, encoding: BufferEncoding) => string
}

export interface PlatformKeepAwakeOptions extends Win32KeepAwakeOptions, LinuxPowerReadOptions {
  platform?: NodeJS.Platform
  /** Explicit test/runtime opt-out: never spawns helpers or loads native bindings. */
  disabled?: boolean
  pid?: number
  caffeinatePath?: string
  pmsetPath?: string
  pmsetTimeoutMs?: number
  systemdRunPath?: string
  inhibitPath?: string
  catPath?: string
  earlyExitGraceMs?: number
  env?: Readonly<Record<string, string | undefined>>
  existsSync?: (path: string) => boolean
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => KeepAwakeChildLike | ChildProcess
  execFile?: (
    file: string,
    args: readonly string[],
    options: { timeout: number; signal: AbortSignal },
    callback: (error: Error | null, stdout: string, stderr?: string) => void,
  ) => unknown
  now?: () => number
  onStateChange?: (state: KeepAwakeHoldResult) => void
}

export declare function isKeepAwakeSupportedPlatform(platform: NodeJS.Platform): boolean
export declare function createKoffiDriver(opts?: Win32KeepAwakeOptions): (KeepAwakeDriver & { isActive(): boolean }) | undefined
export declare function parsePmsetPowerSource(stdout: string): PowerSourceState
export declare function readLinuxPowerSource(opts?: LinuxPowerReadOptions): 'ac' | 'battery'
export declare function createPlatformKeepAwakeDriver(opts?: PlatformKeepAwakeOptions): PlatformKeepAwakeDriver
