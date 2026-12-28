import type { Event, Json } from './harness-port.js'
import type { GeminiCodecError } from './gemini-input.js'
export { GeminiCodecError, decodeGeminiRequest, decodeGeminiCountInput } from './gemini-input.js'
export type { DecodeGeminiContext, GeminiTurn } from './gemini-input.js'

export interface GeminiEncodeOptions {
  model?: string
  includeUsage?: boolean
  framing?: 'json' | 'sse' | 'json-array'
}

export type GeminiPart =
  | { text: string }
  | { functionCall: { id: string, name: string, args: Record<string, Json> } }

export interface GeminiUsageMetadata {
  promptTokenCount?: number
  cachedContentTokenCount?: number
  candidatesTokenCount?: number
  thoughtsTokenCount?: number
  totalTokenCount?: number
}

export interface GeminiResponse {
  candidates: [{
    index: 0
    content: { role: 'model', parts: GeminiPart[] }
    finishReason: 'STOP' | 'MAX_TOKENS' | 'SAFETY' | 'OTHER'
  }]
  usageMetadata?: GeminiUsageMetadata
}

export interface GeminiStreamEncoder {
  push(event: Event): string[]
  readonly finished: boolean
  readonly error: GeminiCodecError | undefined
  readonly finalResponse: GeminiResponse | null
}

export declare function createGeminiStreamEncoder(options?: GeminiEncodeOptions): GeminiStreamEncoder
export declare function aggregateGeminiResponse(events: Iterable<Event>, options?: GeminiEncodeOptions): GeminiResponse
