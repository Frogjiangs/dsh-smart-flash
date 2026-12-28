import type { DecodedControls } from './request-controls.js'
import type { Event, Json, Turn, Usage } from './precommit-buffer.js'
import type { DecodeMessagesContext, MessagesCodecError } from './messages-input.js'
export { MessagesCodecError, decodeMessagesCountInput } from './messages-input.js'
export type { DecodeMessagesContext } from './messages-input.js'

export interface MessagesUsage {
  input_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  output_tokens?: number
}

export interface MessagesEncodeOptions {
  id?: string
  model: string
  stopSequence?: string | null
}

export interface MessagesStreamEncoder {
  push(event: Event): string[]
  readonly finished: boolean
  readonly error: MessagesCodecError | undefined
  readonly finalResponse: AnthropicMessageResponse | null
}

export type AnthropicStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'pause_turn' | 'refusal'

export type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'redacted_thinking'; data: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, Json> }

export interface AnthropicMessageResponse {
  id: string
  type: 'message'
  role: 'assistant'
  model: string
  content: AnthropicContentBlock[]
  stop_reason: AnthropicStopReason
  stop_sequence: string | null
  usage: MessagesUsage
}

export declare function decodeMessagesRequest(body: unknown, ctx?: DecodeMessagesContext): Turn & { readonly controls: DecodedControls }
export declare function toMessagesUsage(usage: Usage | undefined, forStart?: boolean): MessagesUsage
export declare function createMessagesStreamEncoder(options: MessagesEncodeOptions): MessagesStreamEncoder
export declare function aggregateMessagesResponse(events: Iterable<Event>, options: MessagesEncodeOptions): AnthropicMessageResponse
