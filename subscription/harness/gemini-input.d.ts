import type { Turn, TurnControls } from './harness-port.js'

export declare class GeminiCodecError extends Error {
  readonly code: string
  readonly status: number
  readonly type: 'invalid_request_error' | 'protocol_error'
  constructor(code: string, message: string, status?: number)
}

export type DecodeGeminiContext = Partial<Pick<Turn, 'requestId' | 'session' | 'step' | 'deadline'>> & {
  /** Direct callers may supply the route model here instead of in the gateway-normalized body. */
  readonly model?: string
  readonly pathModel?: string
  /** For counting only: the answer of a tool may come without its call. */
  readonly counting?: boolean
}
export type GeminiTurn = Omit<Turn, 'wire' | 'controls'> & {
  readonly wire: 'gemini'
  readonly controls: TurnControls
}

export declare function decodeGeminiRequest(body: unknown, ctx?: DecodeGeminiContext): GeminiTurn
export declare function decodeGeminiCountInput(body: unknown, ctx?: DecodeGeminiContext): Pick<Turn, 'messages' | 'tools'>
