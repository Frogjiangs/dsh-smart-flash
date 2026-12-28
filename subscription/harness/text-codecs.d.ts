import type { ChatEncodeOptions } from './openai-chat.js'
import type { Turn } from './harness-port.js'
import type { DecodeContext, EncodeOptions, StreamEncoder } from './gateway-types.js'

type TextWire = 'chat' | 'responses' | 'messages'

export function decodeText(wire: TextWire, body: Readonly<Record<string, unknown>>, ctx: DecodeContext): Turn
export function createTextEncoder(wire: TextWire, options: EncodeOptions & Pick<ChatEncodeOptions, 'reasoningField' | 'includeReasoningField'>): StreamEncoder
