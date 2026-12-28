import { aggregateStream, createCodecStream, totalInput } from './codec-shared.mjs'
import { formatSseEvent } from './sse.mjs'
import { GeminiCodecError } from './gemini-input.mjs'
export { GeminiCodecError, decodeGeminiRequest, decodeGeminiCountInput } from './gemini-input.mjs'

const reasons = { stop: 'STOP', tool: 'STOP', length: 'MAX_TOKENS', filter: 'SAFETY', refusal: 'OTHER', pause: 'OTHER' }
function metadata(usage) {
  const prompt = totalInput(usage), { cacheRead, output, reasoning } = usage
  const counts = {}
  if (prompt !== undefined) counts.promptTokenCount = prompt
  if (cacheRead !== undefined) counts.cachedContentTokenCount = cacheRead
  if (reasoning !== undefined) counts.thoughtsTokenCount = reasoning
  if (output !== undefined) counts.candidatesTokenCount = output - (reasoning ?? 0)
  if (prompt !== undefined && output !== undefined) counts.totalTokenCount = prompt + output
  return Object.keys(counts).length ? { usageMetadata: counts } : {}
}
export function createGeminiStreamEncoder({ framing = 'sse' } = {}) {
  if (!['sse', 'json', 'json-array'].includes(framing)) throw new GeminiCodecError('INVALID_FRAMING', 'INVALID_FRAMING')
  const pending = new Map(), parts = []
  let committed = false, finalResponse = null, usage = {}
  const content = parts => ({ role: 'model', parts })
  function frame(chunk, terminal = false) {
    const prefix = committed ? ',' : '['
    committed = true
    if (framing === 'sse') return formatSseEvent(undefined, chunk)
    if (framing === 'json') return JSON.stringify(finalResponse)
    return prefix + JSON.stringify(chunk) + (terminal ? ']' : '')
  }
  const stream = createCodecStream(GeminiCodecError, ({ kind, index, block, field, data, input, reason, usage: update }) => {
    if (kind === 'error') {
      const error = { code: 502, status: 'INTERNAL', message: 'Upstream error' }
      return committed ? [frame({ error }, true)] : []
    }
    if (kind === 'usage') usage = update
    if (kind === 'finish') {
      const candidate = { index: 0, finishReason: reasons[reason] ?? 'OTHER' }, counts = metadata(usage)
      finalResponse = { candidates: [{ ...candidate, content: content(parts) }], ...counts }
      return [frame({ candidates: [candidate], ...counts }, true)]
    }
    if (kind === 'open' && block.kind !== 'reasoning') pending.set(index, { block, ready: [] })
    const state = pending.get(index)
    if (!state) return []
    const text = kind === 'open' && block.kind !== 'call' ? block.value : field === 'text' ? data : ''
    if (typeof text === 'string' && text) state.ready.push({ text })
    if (kind === 'close') {
      state.closed = true
      if (input) state.ready.push({ functionCall: { id: state.block.id, name: state.block.name, args: input } })
    }
    // Map insertion order keeps later parts behind the earliest unfinished visible block.
    const frames = []
    for (const [id, head] of pending) {
      for (const part of head.ready) {
        parts.push(part)
        if (framing !== 'json') frames.push(frame({ candidates: [{ index: 0, content: content([part]) }] }))
      }
      head.ready.length = 0
      if (!head.closed) break
      pending.delete(id)
    }
    return frames
  })
  return {
    push(event) {
      if (event.kind === 'error') event = { kind: 'error', code: 'UPSTREAM_ERROR' }
      if (event.kind === 'finish' && (Object.values(usage).some(n => !Number.isSafeInteger(n) || n < 0) || usage.output < usage.reasoning))
        event = { kind: 'error', code: 'INVALID_USAGE' }
      return stream.push(event)
    },
    get finished() { return stream.finished },
    get error() { return stream.error },
    get finalResponse() { return finalResponse },
  }
}
export function aggregateGeminiResponse(events, options) {
  return aggregateStream(events, createGeminiStreamEncoder({ ...options, framing: 'json' }), GeminiCodecError)
}
