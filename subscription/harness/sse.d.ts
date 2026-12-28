export declare const DEFAULT_MAX_FRAME_BYTES: number
export declare const DEFAULT_MAX_BUFFER_BYTES: number

export type SseErrorCode = 'SSE_FRAME_TOO_LARGE' | 'SSE_INVALID_HEADER'

export declare class SseError extends Error {
  readonly code: SseErrorCode
  readonly limit?: number
  readonly actual?: number
  readonly kind?: 'frame' | 'buffer'
  constructor(
    code: SseErrorCode,
    message: string,
    details?: { limit?: number; actual?: number; kind?: 'frame' | 'buffer' },
  )
}

export interface SseParserOptions {
  maxFrameBytes?: number
  maxBufferBytes?: number
}

export interface SseHeartbeatFrame {
  readonly heartbeat: true
  readonly comment: string
}

export interface SseEventFrame {
  readonly heartbeat: false
  readonly event: string | undefined
  readonly data: string
  readonly id: string | undefined
  readonly retry: number | undefined
}

export type SseFrame = SseHeartbeatFrame | SseEventFrame

export interface SseParser {
  push(chunk: Uint8Array | ArrayBuffer | string): SseFrame[]
  flush(): SseFrame[]
  readonly hasPending: boolean
  readonly bufferedBytes: number
  reset(): void
}

export interface FormatSseOptions {
  id?: string
  retry?: number
}

export declare function createSseParser(options?: SseParserOptions): SseParser
export declare function formatSseEvent(event: string | undefined, data: unknown, options?: FormatSseOptions): string
export declare function formatSseComment(comment?: string): string
