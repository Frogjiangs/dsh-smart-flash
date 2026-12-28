import type { DecodedControls } from './request-controls.js'
import type { Event, Session, Turn, Usage } from './precommit-buffer.js'

export declare class ChatCodecError extends Error {
  readonly code: string
  readonly status: number
  readonly type: 'invalid_request_error' | 'protocol_error'
  readonly param?: string
  constructor(code: string, message: string, status?: number, param?: string)
}

export interface DecodeChatContext {
  requestId?: string
  session?: Session
  sessionId?: string
  scope?: string
  step?: string
  purpose?: string
  deadline?: number
}

export interface ChatUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  prompt_tokens_details?: { cached_tokens: number }
  completion_tokens_details?: { reasoning_tokens: number }
}

export interface ChatEncodeOptions {
  id?: string
  model: string
  created?: number
  includeUsage?: boolean
  reasoningField?: 'reasoning_content' | 'reasoning'
  includeReasoningField?: boolean
  /** Only for plain Chat upstreams that cannot append signatures. */
  liveReasoning?: boolean
}

export interface ChatStreamEncoder {
  push(event: Event): string[]
  readonly finished: boolean
  readonly error: ChatCodecError | undefined
  readonly finalResponse: ChatCompletionResponse | null
}

export interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface ChatCompletionResponse {
  id: string
  object: 'chat.completion'
  created: number
  model: string
  choices: Array<{
    index: number
    message: {
      role: 'assistant'
      content: string | null
      refusal?: string
      tool_calls?: ChatToolCall[]
      reasoning_content?: string
      reasoning?: string
    }
    finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter'
  }>
  usage?: ChatUsage
}

export declare function decodeChatRequest(body: unknown, ctx?: DecodeChatContext): Turn & { readonly controls: DecodedControls }
export declare function toChatUsage(usage: Usage | undefined): ChatUsage | undefined
export declare function createChatStreamEncoder(options: ChatEncodeOptions): ChatStreamEncoder
export declare function aggregateChatCompletion(events: Iterable<Event>, options: ChatEncodeOptions): ChatCompletionResponse
