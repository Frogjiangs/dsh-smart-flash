import type {
  ApprovedOperation, MeterReasonCode, PublicReason, ReadContext, Reading, ShapeTag, Window,
} from './types.mjs'

export declare function parseUtc(text: unknown): number | undefined
export declare function parseIso(text: unknown): number | undefined
export { parseIso as parseStrictIsoTimestamp }
export declare function parseUnixMs(value: unknown): number | undefined

export type HeaderSource = Readonly<Record<string, unknown>> | { get(name: string): string | null | undefined }
/** Absent headers are undefined. Ambiguous or non-string values return null. */
export declare function readHeader(headers: HeaderSource | null | undefined, name: string): string | null | undefined
export declare function parseRetryAfter(headers: HeaderSource | null | undefined, now: number, maxMs?: number): number | undefined
export declare function validateCredentialPrefix(kind: unknown, secret: unknown): secret is string
export declare function readingToMeterReasonCode(reading: {
  state?: Reading['state']
  reason?: PublicReason | MeterReasonCode | 'AUTH_REQUIRED'
}): MeterReasonCode | undefined

export declare function isCount(value: unknown): value is number
export declare function isRecord(value: unknown): value is Record<string, unknown>
export declare function shapeOf(value: unknown): ShapeTag
export declare function normalizeWindow(input: Pick<Window, 'key' | 'kind' | 'unit' | 'scope'> & {
  used: number
  limit: number
  remaining: number
  percentUsed?: number
  percent?: number
  resetMs?: number
}): Window | undefined
export declare function blockingExpiry(windows: readonly Window[]): string | undefined

export declare class MeterFailure {
  constructor(state: Reading['state'], reason: PublicReason, retryAfterMs?: number, status?: number)
  readonly status?: number
  readonly state: Reading['state']
  readonly reason: PublicReason
  readonly retryAfterMs?: number
}
export declare function readMeter<Op extends ApprovedOperation>(
  ctx: Omit<ReadContext, 'get'> & { get: (operation: Op, signal?: AbortSignal) => Promise<unknown> },
  variant: ReadContext['variant'],
  operation: Op,
  parse: (data: Record<string, unknown>, observedAt: number, diff: ReadContext['diff']) => Reading | Promise<Reading>,
): Promise<Reading>
