import { randomUUID } from 'node:crypto'
import { createChatStreamEncoder, decodeChatRequest } from './openai-chat.mjs'
import { decodeResponsesRequest, toResponsesUsage } from './openai-responses.mjs'
import { decodeMessagesRequest, toMessagesUsage } from './anthropic-messages.mjs'
import { invalid, onlyKeys } from './request-controls.mjs'

// Reuse the wire validators without enabling tools or stateful workflows.
const fields = {
  chat: ['messages', 'max_tokens', 'max_completion_tokens', 'stream_options', 'stop', 'store'],
  responses: ['input', 'instructions', 'max_output_tokens', 'store', 'previous_response_id', 'conversation'],
  messages: ['messages', 'system', 'max_tokens', 'stop_sequences', 'betas'],
}
const common = ['model', 'stream', 'temperature', 'top_p', 'metadata', 'n']
const decoders = { chat: decodeChatRequest, responses: decodeResponsesRequest, messages: decodeMessagesRequest }

export function decodeText(wire, body, ctx = {}) {
  if (!Object.hasOwn(fields, wire) || !onlyKeys(body, [...common, ...fields[wire]])) invalid('UNSUPPORTED_PARAMETER')
  if (wire === 'responses' && body.previous_response_id != null) invalid('UNSUPPORTED_PREVIOUS_RESPONSE_ID')
  const turn = decoders[wire](body, ctx)
  for (const message of turn.messages) {
    if (!message.blocks.length) invalid('INVALID_CONTENT')
    for (const block of message.blocks) {
      if (block.cache !== undefined) invalid('UNSUPPORTED_PARAMETER')
      if (wire === 'chat' && block.kind === 'reasoning') continue
      if (block.kind !== 'text') invalid('UNSUPPORTED_CONTENT_BLOCK')
    }
  }
  return turn
}

function textChat(options) {
  const encoder = createChatStreamEncoder({ id: randomUUID(), ...options })
  const opened = new Set()
  const encode = encoder.push
  encoder.push = event => {
    if (event.kind === 'open') {
      if (!['text', 'reasoning'].includes(event.block.kind)) throw new Error('Text only')
      opened.add(event.index)
    }
    // Legacy text engines can start directly with a delta.
    if (event.kind === 'delta' && event.field === 'text' && !opened.has(event.index)) {
      opened.add(event.index)
      encode({ kind: 'open', index: event.index, block: { kind: 'text', value: '' } })
    }
    if (event.kind === 'finish' && event.reason === 'tool') throw new Error('Tools require a full codec')
    if (event.kind === 'error') return encode({ kind: 'error', code: 'upstream_error' })
    return encode(event)
  }
  return encoder
}

function sse(type, data) {
  const prefix = type ? 'event: ' + type + '\n' : ''
  return prefix + 'data: ' + JSON.stringify(type ? { type, ...data } : data) + '\n\n'
}

export function createTextEncoder(wire, options) {
  if (wire === 'chat') return textChat(options)
  const { model } = options
  const messages = wire === 'messages'
  const created = Math.floor(Date.now() / 1000)
  const usage = {}
  let id = randomUUID(), text = '', started = false, seq = 0, finalResponse = null
  const role = 'assistant'
  const message = (stop_reason, content, stop_sequence = null) => ({
    id, type: 'message', role, model, content, stop_reason, stop_sequence, usage: toMessagesUsage(usage),
  })
  const emit = (type, data) => sse('response.' + type, { sequence_number: seq++, ...data })
  const response = (status, output) => ({ id, object: 'response', created_at: created, status, model, output,
    usage: status === 'in_progress' ? null : toResponsesUsage(usage) })

  function push(event) {
    if (event.kind === 'start') {
      if (!started) id = event.id
      return []
    }
    if (event.kind === 'usage') {
      for (const [key, value] of Object.entries(event.usage)) {
        if (value !== undefined) usage[key] = value
      }
      return []
    }
    if (event.kind === 'error') {
      const error = { type: messages ? 'api_error' : 'server_error', message: 'upstream_error' }
      if (messages) return [sse('error', { error })]
      return [emit('failed', { response: { ...response('failed', []), error } })]
    }
    if (event.kind === 'close') return []
    if ((event.kind === 'open' && event.block.kind !== 'text') ||
        (event.kind === 'delta' && event.field !== 'text')) throw new Error('Text only')

    // Wait for a real commit before snapshotting message_start's input and cache usage.
    const delta = event.kind === 'open' ? event.block.value : event.data
    if (event.kind !== 'finish' && delta === '') return []
    const frames = []
    const item_id = 'msg_' + id
    const index = { output_index: 0, item_id, content_index: 0 }
    const part = () => ({ type: 'output_text', text, annotations: [] })
    const item = status => ({ type: 'message', role, status, id: item_id,
      content: status === 'in_progress' ? [] : [part()] })
    if (!started) {
      started = true
      if (messages) frames.push(sse('message_start', { message: message(null, []) }),
        sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }))
      else frames.push(emit('created', { response: response('in_progress', []) }),
        emit('in_progress', { response: response('in_progress', []) }),
        emit('output_item.added', { output_index: 0, item: item('in_progress') }),
        emit('content_part.added', { ...index, part: part() }))
    }
    if (event.kind !== 'finish') {
      if (typeof delta !== 'string') throw new Error('Invalid text')
      text += delta
      if (delta) frames.push(messages ?
        sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: delta } }) :
        emit('output_text.delta', { ...index, delta }))
      return frames
    }

    const { reason } = event
    if (reason === 'tool') throw new Error('Tools require a full codec')
    if (messages) {
      const stop_sequence = reason === 'stop' ? event.stopSequence ?? null : null
      const stop_reason = stop_sequence !== null ? 'stop_sequence' : ({
        length: 'max_tokens', refusal: 'refusal', filter: 'refusal', pause: 'pause_turn',
      })[reason] ?? 'end_turn'
      finalResponse = message(stop_reason, [{ type: 'text', text }], stop_sequence)
      frames.push(sse('content_block_stop', { index: 0 }),
        sse('message_delta', { delta: { stop_reason, stop_sequence }, usage: finalResponse.usage }),
        sse('message_stop', {}))
    } else {
      const status = ['length', 'filter'].includes(reason) ? 'incomplete' : 'completed'
      finalResponse = response(status, [item(status)])
      if (status === 'incomplete') finalResponse.incomplete_details = {
        reason: reason === 'length' ? 'max_output_tokens' : 'content_filter',
      }
      frames.push(emit('output_text.done', { ...index, text }), emit('content_part.done', { ...index, part: part() }),
        emit('output_item.done', { output_index: 0, item: item(status) }), emit(status, { response: finalResponse }))
    }
    return frames
  }
  return { push, get finished() { return !!finalResponse }, get finalResponse() { return finalResponse } }
}
