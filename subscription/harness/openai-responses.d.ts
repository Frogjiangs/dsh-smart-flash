import type { DecodedControls } from './request-controls.js'
import type { Continuation, Event, Session, Turn, TurnMessage, Usage } from './precommit-buffer.js'

export declare class ResponsesCodecError extends Error {
  readonly code: string
  readonly status: number
  readonly type: 'invalid_request_error' | 'protocol_error'
  readonly param?: string
  constructor(code: string, message: string, status?: number, param?: string)
}

export type ResolvedPreviousResponse =
  | readonly TurnMessage[]
  | string
  | { readonly history: readonly TurnMessage[]; readonly continuation?: Continuation }
  | { readonly messages: readonly TurnMessage[]; readonly continuation?: Continuation }
  | { readonly continuation: Continuation }

export interface DecodeResponsesContext {
  requestId?: string
  session?: Session
  sessionId?: string
  scope?: string
  step?: string
  purpose?: string
  deadline?: number
  resolvePreviousResponse?: (previousResponseId: string) => ResolvedPreviousResponse | null | false | undefined
}

export interface ResponsesUsage {
  input_tokens?: number
  input_tokens_details?: { cached_tokens: number }
  output_tokens?: number
  output_tokens_details?: { reasoning_tokens: number }
  total_tokens?: number
}

export interface ResponsesEncodeOptions {
  id?: string
  model: string
  createdAt?: number
  /** The tools of the request, to answer calls in the form they were sent. */
  tools?: readonly unknown[]
}

export type ResponsesOutputItem =
  | {
      id: string
      type: 'message'
      status: 'completed'
      role: 'assistant'
      content: Array<{ type: 'output_text'; text: string; annotations: unknown[] } | { type: 'refusal'; refusal: string }>
    }
  | {
      id: string
      type: 'function_call'
      status: 'completed'
      call_id: string
      namespace?: string
      name: string
      arguments: string
    }
  | {
      id: string
      type: 'reasoning'
      status: 'completed'
      summary: Array<{ type: 'summary_text'; text: string }>
      encrypted_content?: string
    }

export interface ResponsesObject {
  id: string
  object: 'response'
  created_at: number
  status: 'in_progress' | 'completed' | 'incomplete' | 'failed'
  model: string
  output: ResponsesOutputItem[]
  tools: unknown[]
  usage: ResponsesUsage | null
  incomplete_details?: { reason: 'max_output_tokens' | 'content_filter' }
  error?: { code: string; message: string }
}

export interface ResponsesStreamEncoder {
  push(event: Event): string[]
  readonly finished: boolean
  readonly error: ResponsesCodecError | undefined
  readonly sequenceNumber: number
  readonly finalResponse: ResponsesObject | null
}

export declare function decodeResponsesRequest(body: unknown, ctx?: DecodeResponsesContext): Turn & { readonly controls: DecodedControls }
export declare function toResponsesUsage(usage: Usage | undefined): ResponsesUsage | null
export declare function createResponsesStreamEncoder(options: ResponsesEncodeOptions): ResponsesStreamEncoder
export declare function aggregateResponsesResponse(events: Iterable<Event>, options: ResponsesEncodeOptions): ResponsesObject
