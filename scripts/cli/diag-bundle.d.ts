import type { DiagRedactionOptions } from './diag-redact.mjs'

type ScanCount = 'total' | 'detected' | 'configured' | 'unconfigured' | 'unsafeLinks' | 'eol' | 'bridgeCoexistence' | 'unreadable' | 'incomplete' | 'outsideHome'
interface DiagScan {
  readonly platform?: string
  readonly summary?: Partial<Readonly<Record<ScanCount, number>>>
  readonly harnesses?: readonly {
    readonly id: string
    readonly status: string
    readonly detected?: boolean
    readonly bridgeDetected?: boolean
  }[]
}

interface DiagStatus {
  readonly ok?: boolean
  readonly error?: string
  readonly models?: readonly { readonly id?: string, readonly wires?: readonly string[] }[]
  readonly checks?: readonly { readonly id: string, readonly state: string, readonly code?: string }[]
}

interface DiagTelemetry {
  readonly totalActive?: number
  readonly clients?: readonly {
    readonly wire?: string
    readonly okCount?: number
    readonly errCount?: number
    readonly activeCount?: number
  }[]
  readonly recentErrors?: readonly { readonly errorCode: string }[]
}

export interface DiagBundleOptions extends DiagRedactionOptions {
  readonly version?: string
  readonly platform?: string
  readonly arch?: string
  readonly nodeVersion?: string
  readonly scanResult?: DiagScan | null
  readonly statusResult?: DiagStatus | null
  readonly telemetrySnapshot?: DiagTelemetry | null
  readonly lang?: 'en' | 'zh'
  readonly format?: 'markdown' | 'json'
}

/** Returns ready-to-print Markdown or a serialized JSON document. */
export declare function buildDiagBundle(options?: DiagBundleOptions): string
