import type { ScanCategory, ScanIntegrationMode } from './scan-catalog.js'

export function windowsCommand(command: string, directories: readonly string[]): string

export type ScanStatus = 'configured' | 'detected-unconfigured' | 'unsafe-link' | 'unreadable' | 'incomplete' | 'outside-home' | 'eol' | 'not-detected'
export type ScanSignal = 'path' | 'config' | 'dir' | 'link' | 'unreadable'

export interface ScanOptions {
  all?: boolean | undefined
  json?: boolean | undefined
  lang?: 'en' | 'zh' | undefined
  env?: Record<string, string | undefined> | undefined
  home?: string | undefined
  platform?: NodeJS.Platform | undefined
  pathEntries?: readonly string[] | undefined
}

export interface ScanSummary {
  readonly total: number
  readonly detected: number
  readonly configured: number
  readonly unconfigured: number
  readonly unsafeLinks: number
  readonly eol: number
  readonly bridgeCoexistence: number
  readonly unreadable?: number
  readonly incomplete?: number
  readonly outsideHome?: number
}

export interface ScanHarnessResult {
  readonly id: string
  readonly label: string
  readonly category: ScanCategory
  readonly mode: ScanIntegrationMode
  readonly status: ScanStatus
  readonly detected: boolean
  readonly detectedBy: readonly ScanSignal[]
  readonly bridgeDetected: boolean
  readonly eol: boolean
  readonly configDisplay?: string
  readonly truncated?: boolean
  readonly nextCommand: string | null
}

export interface ScanResult {
  readonly ok: boolean
  readonly readOnly: true
  readonly platform: NodeJS.Platform
  readonly all: boolean
  readonly summary: ScanSummary
  readonly harnesses: readonly ScanHarnessResult[]
}

export const MAX_SCAN_BYTES: number
export const MAX_SCAN_STREAM_BYTES: number

export function formatScanTable(result: ScanResult, lang?: 'en' | 'zh'): string
export function runScan(options: ScanOptions & { json: true }): ScanResult
export function runScan(options?: ScanOptions): ScanResult & { readonly text?: string }
