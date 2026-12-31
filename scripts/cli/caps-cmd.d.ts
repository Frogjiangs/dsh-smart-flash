import type { Lang } from './contracts.js'

export type CapsAction = 'list' | 'set' | 'clear'
export type CapsErrorCode =
  | 'INVALID_ACTION' | 'INVALID_CLIENT' | 'INVALID_BOUNDS' | 'INVALID_ARGS'
  | 'CONFIG_UNSAFE' | 'STORE_CORRUPT' | 'STORE_UNSUPPORTED' | 'STORE_FULL' | 'STORE_BUSY' | 'WRITE_FAILED'
export type HarnessResolver = (id: string) => string | { readonly id: string } | undefined

export interface CapsCapValue {
  readonly maxConcurrent: number | null
  readonly maxPerWindow: number | null
}
export interface CapsEntry extends CapsCapValue {
  readonly client: string
}
export interface CapsOptions {
  action?: CapsAction | (string & {}) | undefined
  client?: string | undefined
  maxConcurrent?: number | string | undefined
  maxPerWindow?: number | string | undefined
  all?: boolean | undefined
  json?: boolean | undefined
  lang?: Lang | undefined
  storePath?: string | undefined
  resolveHarness?: HarnessResolver | undefined
  home?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  platform?: NodeJS.Platform | undefined
}
export interface CapsListResult {
  readonly ok: true
  readonly action: 'list'
  readonly lang: Lang
  readonly readOnly: true
  readonly defaultPolicy: 'uncapped'
  readonly unreadable: boolean
  readonly caps: readonly CapsEntry[]
  readonly text?: string
}
export interface CapsSetResult {
  readonly ok: true
  readonly action: 'set'
  readonly lang: Lang
  readonly client: string
  readonly aliasNormalized?: true
  readonly normalizedFrom?: string
  readonly cap: CapsCapValue
  readonly text?: string
}
export interface CapsClearResult {
  readonly ok: true
  readonly action: 'clear'
  readonly lang: Lang
  readonly all: boolean
  readonly client?: string
  readonly aliasNormalized?: true
  readonly normalizedFrom?: string
  readonly cleared: readonly string[]
  readonly changed: boolean
  readonly recovered?: true
  readonly text?: string
}
export interface CapsErrorResult {
  readonly ok: false
  readonly action: CapsAction | null
  readonly lang: Lang
  readonly error: CapsErrorCode
  readonly text: string
}
export type CapsResult = CapsListResult | CapsSetResult | CapsClearResult | CapsErrorResult

export const CAPS_BOUNDS: Readonly<{ maxConcurrent: 32; maxPerWindow: 600 }>
export function formatCapsTable(result: CapsListResult, lang?: Lang): string
export function runCaps(options?: CapsOptions): CapsResult
