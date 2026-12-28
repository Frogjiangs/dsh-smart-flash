// Compile this consumer with --noEmit --strict --module NodeNext.
import * as chat from '../../../../subscription/harness/openai-chat.mjs'
import * as responses from '../../../../subscription/harness/openai-responses.mjs'
import * as messages from '../../../../subscription/harness/anthropic-messages.mjs'
import * as shared from '../../../../subscription/harness/codec-shared.mjs'
import * as precommit from '../../../../subscription/harness/precommit-buffer.mjs'
import { checkModelControls } from '../../../../subscription/harness/model-controls.mjs'
import { decodeMessagesCountInput } from '../../../../subscription/harness/messages-input.mjs'
import { normalizeResponseFormat, normalizeToolChoice } from '../../../../subscription/harness/request-controls.mjs'
import { createTextEncoder } from '../../../../subscription/harness/text-codecs.mjs'
import * as sse from '../../../../subscription/harness/sse.mjs'

const finish: precommit.Event = { kind: 'finish', reason: 'stop', stopSequence: 'END' }
const options = { model: 'm' }
const parser = sse.createSseParser()
for (const encoder of [
  chat.createChatStreamEncoder(options),
  responses.createResponsesStreamEncoder(options),
  messages.createMessagesStreamEncoder(options),
]) {
  const chunks: string[] = encoder.push(finish)
  for (const chunk of chunks) parser.push(chunk)
}
const buffer = precommit.createPrecommitBuffer()
const usage: precommit.Usage = shared.mergeUsage(buffer.latestUsage, { input: 0 })
buffer.push({ kind: 'usage', usage })
const turn = messages.decodeMessagesRequest({ ...options, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }, {
  headers: { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'feature' },
})
export const version: string | undefined = turn.controls.anthropicVersion
export const continued: precommit.Turn = responses.decodeResponsesRequest({ ...options, input: 'more', previous_response_id: 'r' }, {
  resolvePreviousResponse: id => ({ history: turn.messages, continuation: { id } }),
})

export const count = decodeMessagesCountInput({ ...options, messages: [{ role: 'user', content: 'hi' }] })
export const countTools: precommit.Turn['tools'] = count.tools
export const counted: readonly precommit.TurnMessage[] = count.messages
export const choice = normalizeToolChoice('chat', 'none', count.tools)
export const format = normalizeResponseFormat('responses', { type: 'json_object' })
const checked = checkModelControls(chat.decodeChatRequest({ ...options, messages: [{ role: 'user', content: 'hi' }] }), {
  id: 'm', policy: { chat: { reasoningField: 'reasoning', toolChoices: ['required', 'function'] } },
})
export const limit: number | undefined = checked.turn.controls.maxTokens
export const selected: 'reasoning' | 'reasoning_content' | undefined = checked.reasoningField
const response = chat.aggregateChatCompletion([finish], { ...options, reasoningField: 'reasoning' })
export const thought: string | undefined = response.choices[0].message.reasoning
export const other: string | undefined = response.choices[0].message.reasoning_content
chat.createChatStreamEncoder({ ...options, includeReasoningField: true })
createTextEncoder('chat', { ...options, includeUsage: true, reasoningField: 'reasoning_content' })
// @ts-expect-error The model cannot choose an arbitrary output key.
chat.createChatStreamEncoder({ ...options, reasoningField: 'private' })
