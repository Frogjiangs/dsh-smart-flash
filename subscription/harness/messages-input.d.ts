import type { Session, Turn } from './harness-port.js'
import type { DecodedControls } from './request-controls.js'

export declare class MessagesCodecError extends Error {
  readonly code: string
  readonly status: number
  readonly type: 'invalid_request_error' | 'api_error'
  readonly param?: string
  constructor(code: string, message?: string, status?: number, param?: string)
}

export interface DecodeMessagesContext {
  requestId?: string
  session?: Session
  sessionId?: string
  scope?: string
  step?: string
  purpose?: string
  deadline?: number
  headers?: Readonly<Record<string, string | readonly string[] | undefined>> | { get(name: string): string | null }
  anthropicVersion?: string
  anthropicBeta?: string | readonly string[]
}

type MessagesInput = Pick<Turn, 'messages' | 'tools'>
export function readMessagesInput(body: unknown, ctx?: DecodeMessagesContext, count?: boolean): MessagesInput & {
  controls: DecodedControls
}
export function decodeMessagesCountInput(body: unknown, ctx?: DecodeMessagesContext): MessagesInput
