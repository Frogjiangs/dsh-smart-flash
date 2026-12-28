import type { HttpQuotaKind, OperationTable, ReadContext, ShapeDiff, TargetScope } from './types.mjs'
import type { HeaderSource } from './window.mjs'
export { readingToMeterReasonCode, validateCredentialPrefix } from './window.mjs'

export declare const QUOTA_TARGETS: OperationTable
export declare function normalizeExactBase(raw: unknown): string | undefined
export declare function targetScope(
  product: OperationTable[HttpQuotaKind] | undefined, variant: unknown,
): TargetScope | undefined
export declare function approvedTarget(binding: unknown, operation: unknown): string | undefined
export declare function isPublicAddress(ip: unknown): ip is string
export declare function createDiffCollector(): Readonly<{
  diff: ReadContext['diff']
  snapshot: () => readonly ShapeDiff[]
}>

export type QuotaBinding<K extends HttpQuotaKind = HttpQuotaKind> = Readonly<{
  adapterId: K
  variant: OperationTable[K]['variant']
  baseURL: string
  url?: string
  token: string
  signal?: AbortSignal
  diff?: ReadContext['diff']
  onStatus?: (operation: string, status: number) => void
}>

export type QuotaRequest = Readonly<{
  address: string
  servername: string
  path: string
  headers: Readonly<Record<string, string>>
  method: 'GET'
  redirect: 'error'
  cache: 'no-store'
  credentials: 'omit'
  signal: AbortSignal
}>
export type QuotaResponse = Readonly<{
  status: number
  headers?: HeaderSource
  redirected?: boolean
  body?: Iterable<Uint8Array> | AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | null
}>
export type QuotaIO = Readonly<{
  lookup: (hostname: string, options: { all: true, verbatim: true }) => Promise<readonly { address: string }[]>
  transport: (request: QuotaRequest) => QuotaResponse | Promise<QuotaResponse>
  now?: () => number
}>

export declare function readQuotaResponse(
  response: QuotaResponse, signal: AbortSignal, now: number, diff?: ReadContext['diff'],
): Promise<unknown>
export declare function createQuotaGet<K extends HttpQuotaKind>(
  binding: QuotaBinding<K>, io?: QuotaIO,
): ReadContext<K>['get']
