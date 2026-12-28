import { formatSseEvent } from './sse.mjs'
import { aggregateStream, createCodecStream } from './codec-shared.mjs'
import { isCommittingEvent } from './precommit-buffer.mjs'
import { isObj, nonEmpty } from './request-controls.mjs'
import { MessagesCodecError, readMessagesInput } from './messages-input.mjs'
export { MessagesCodecError, decodeMessagesCountInput } from './messages-input.mjs'

const STOP_MAP = { stop: 'end_turn', length: 'max_tokens', tool: 'tool_use', pause: 'pause_turn', refusal: 'refusal', filter: 'refusal' }
const defaultSession = ctx => ctx?.session ?? { id: ctx?.sessionId ?? 'gw_anon', scope: ctx?.scope ?? 'gateway', generation: 1, source: 'gateway', unattended: false, background: false, subscriptionOnly: true }

export function decodeMessagesRequest(body, ctx = {}) {
  const { tools, controls, messages } = readMessagesInput(body, ctx)
  return { requestId: ctx.requestId ?? 'req_msg', session: defaultSession(ctx), step: ctx.step ?? 'step_0', model: body.model, wire: 'messages', ...(ctx.purpose !== undefined ? { purpose: ctx.purpose } : {}), deadline: ctx.deadline ?? 0, tools, controls, messages }
}

export function toMessagesUsage(usage) {
  const out = {}
  if (Number.isFinite(usage?.input)) out.input_tokens = usage.input
  if (Number.isFinite(usage?.cacheRead)) out.cache_read_input_tokens = usage.cacheRead
  if (Number.isFinite(usage?.cacheWrite)) out.cache_creation_input_tokens = usage.cacheWrite
  if (Number.isFinite(usage?.output)) out.output_tokens = usage.output
  return out
}

function startBlockPayload(b) {
  if (b.kind === 'call') return { type: 'tool_use', id: b.id, name: b.name, input: {} }
  if (b.kind === 'reasoning') return isObj(b.value) && b.value.type === 'redacted_thinking' ? { type: 'redacted_thinking', data: String(b.value.data ?? '') } : { type: 'thinking', thinking: '' }
  return { type: 'text', text: '' }
}

function deltaPayload(tb, field, data) {
  if (tb.block.kind === 'reasoning' && tb.block.value?.type === 'redacted_thinking') return null
  if (tb.block.kind === 'call' && field === 'args') return { type: 'input_json_delta', partial_json: data }
  if (tb.block.kind === 'reasoning' && field === 'thinking') return { type: 'thinking_delta', thinking: data }
  if (tb.block.kind === 'reasoning' && field === 'signature') return { type: 'signature_delta', signature: data }
  if ((tb.block.kind === 'text' || tb.block.kind === 'refusal') && field === 'text') return { type: 'text_delta', text: data }
  return null
}

function initialDeltas(b) {
  if (b.kind === 'call' && b.value.length > 0) return [{ field: 'args', data: b.value }]
  if ((b.kind === 'text' || b.kind === 'refusal') && typeof b.value === 'string' && b.value.length > 0) return [{ field: 'text', data: b.value }]
  if (b.kind === 'reasoning' && typeof b.value === 'string' && b.value) return [{ field: 'thinking', data: b.value }]
  if (b.kind === 'reasoning' && isObj(b.value) && b.value.type !== 'redacted_thinking') {
    const out = []
    if (typeof b.value.thinking === 'string' && b.value.thinking.length > 0) out.push({ field: 'thinking', data: b.value.thinking })
    if (typeof b.value.signature === 'string' && b.value.signature.length > 0) out.push({ field: 'signature', data: b.value.signature })
    return out
  }
  return []
}

function finalizeBlock(tb) {
  const b = tb.block
  if (b.kind === 'call') return { type: 'tool_use', id: b.id, name: b.name, input: tb.input ?? {} }
  if (b.kind === 'reasoning') {
    return isObj(b.value) && b.value.type === 'redacted_thinking'
      ? { type: 'redacted_thinking', data: String(b.value.data ?? '') }
      : { type: 'thinking', thinking: tb.thinking, ...(tb.signature.length > 0 ? { signature: tb.signature } : {}) }
  }
  return { type: 'text', text: tb.text }
}

export function createMessagesStreamEncoder(options) {
  let id = options.id ?? 'msg_sf', started = false, nextOutIdx = 0, activeSrc = null, activeOut = null, latestUsage, finalResponse = null
  const model = options.model, blocks = new Map(), queue = [], finalContent = []
  const record = (tb, field, data) => { if (field !== 'args') tb[field] += data }

  function ensureStarted(out) {
    if (started) return
    started = true
    const usage = { input_tokens: 0, ...toMessagesUsage(latestUsage) }
    out.push(formatSseEvent('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } }))
  }

  function stopActive(tb, out) {
    finalContent.push(finalizeBlock(tb))
    out.push(formatSseEvent('content_block_stop', { type: 'content_block_stop', index: activeOut }))
    activeSrc = null; activeOut = null
  }

  function activate(srcIdx, out) {
    const tb = blocks.get(srcIdx)
    activeSrc = srcIdx; activeOut = nextOutIdx++
    out.push(formatSseEvent('content_block_start', { type: 'content_block_start', index: activeOut, content_block: startBlockPayload(tb.block) }))
    for (const d of tb.deltas) { const p = deltaPayload(tb, d.field, d.data); if (p) out.push(formatSseEvent('content_block_delta', { type: 'content_block_delta', index: activeOut, delta: p })) }
    tb.deltas.length = 0
  }

  function drainQueue(out) {
    while (activeSrc === null && queue.length > 0) {
      const nextSrc = queue.shift()
      activate(nextSrc, out)
      const tb = blocks.get(nextSrc)
      if (tb.closed) stopActive(tb, out)
    }
  }

  const stream = createCodecStream(MessagesCodecError, event => {
    const out = []
    if (event.kind === 'start' && nonEmpty(event.id)) id = event.id
    if (event.kind === 'usage') latestUsage = event.usage
    if (!started && (event.kind === 'usage' || isCommittingEvent(event))) {
      ensureStarted(out)
      drainQueue(out)
    }
    if (event.kind === 'open') {
      const b = event.block
      const init = initialDeltas(b), tb = { block: b, deltas: init, closed: false, text: '', thinking: '', signature: '' }
      for (const d of init) record(tb, d.field, d.data)
      blocks.set(event.index, tb)
      if (started && activeSrc === null) activate(event.index, out); else queue.push(event.index)
    } else if (event.kind === 'delta') {
      const tb = blocks.get(event.index)
      record(tb, event.field, event.data)
      if (event.data.length === 0) return out
      if (activeSrc === event.index) { const p = deltaPayload(tb, event.field, event.data); if (p) out.push(formatSseEvent('content_block_delta', { type: 'content_block_delta', index: activeOut, delta: p })) }
      else tb.deltas.push({ field: event.field, data: event.data })
    } else if (event.kind === 'close') {
      const tb = blocks.get(event.index)
      tb.closed = true
      tb.input = event.input
      if (activeSrc === event.index) { stopActive(tb, out); drainQueue(out) }
    } else if (event.kind === 'finish') {
      const hit = event.stopSequence === undefined ? options.stopSequence : event.stopSequence
      const stopSequence = event.reason === 'stop' && typeof hit === 'string' ? hit : null
      const stopReason = stopSequence !== null ? 'stop_sequence' : (STOP_MAP[event.reason] ?? 'end_turn')
      const baseUsage = toMessagesUsage(latestUsage)
      const usage = { ...baseUsage, output_tokens: baseUsage.output_tokens ?? 0 }
      finalResponse = { id, type: 'message', role: 'assistant', model, content: [...finalContent], stop_reason: stopReason, stop_sequence: stopSequence, usage: { input_tokens: 0, ...usage } }
      out.push(formatSseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: stopSequence }, usage }))
      out.push(formatSseEvent('message_stop', { type: 'message_stop' }))
    } else if (event.kind === 'error') { out.push(formatSseEvent('error', { type: 'error', error: { type: 'api_error', message: event.code } })) }
    return out
  })
  return {
    push: stream.push,
    get error() { return stream.error },
    get finished() { return stream.finished },
    get finalResponse() { return finalResponse },
  }
}

export function aggregateMessagesResponse(events, options) {
  return aggregateStream(events, createMessagesStreamEncoder(options), MessagesCodecError)
}
