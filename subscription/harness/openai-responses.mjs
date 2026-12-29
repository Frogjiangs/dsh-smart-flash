import { formatSseEvent } from './sse.mjs'
import { aggregateStream, createCodecStream, totalInput } from './codec-shared.mjs'
import { fileNote, groupedName, isObj, nonEmpty, onlyKeys, readControls, validateToolHistory } from './request-controls.mjs'

const MSG_ROLES = new Set(['system', 'developer', 'user', 'assistant'])
export const contextError = 'Your input exceeds the context window of this model. Please adjust your input and try again.'

export class ResponsesCodecError extends Error {
  constructor(code, message, status = 400, param) {
    super(message)
    this.name = 'ResponsesCodecError'
    this.code = code
    this.status = status
    this.type = status >= 500 ? 'protocol_error' : 'invalid_request_error'
    if (param !== undefined) this.param = param
  }
}

const fail = (code, msg = code, status = 400, param) => { throw new ResponsesCodecError(code, msg, status, param) }
const defaultSession = ctx => ctx?.session ?? { id: ctx?.sessionId ?? 'gw_anon', scope: ctx?.scope ?? 'gateway', generation: 1, source: 'gateway', unattended: false, background: false, subscriptionOnly: true }

function decodeParts(content, idx) {
  if (typeof content === 'string') return [{ kind: 'text', value: content }]
  if (!Array.isArray(content)) fail('INVALID_CONTENT', `input[${idx}].content must be a string or array`, 400, `input[${idx}].content`)
  return content.map((p, k) => {
    if (!isObj(p) || typeof p.type !== 'string') fail('INVALID_CONTENT_PART', `Invalid content part at input[${idx}].content[${k}]`)
    if ((p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') && typeof p.text === 'string') return { kind: 'text', value: p.text }
    if (p.type === 'input_image' && (nonEmpty(p.image_url) || nonEmpty(p.file_id))) return { kind: 'image', value: p.image_url ?? p.file_id }
    if (p.type === 'input_file') return { kind: 'text', value: fileNote }
    if (p.type === 'refusal' && typeof p.refusal === 'string') return { kind: 'refusal', value: p.refusal }
    fail('UNSUPPORTED_CONTENT_PART', 'Unsupported Responses content part', 400, `input[${idx}].content[${k}]`)
  })
}

// Codex hands over a goal, an approved plan or a message from another thread as an output with a name that no call asked for.
// Other APIs have no such thing. Codex itself used to write it as this user message.
function contextNote({ name, output }, i) {
  const blocks = [{ kind: 'text', value: `<external_${name}>` }]
  for (const part of [...decodeParts(output, i), { value: `</external_${name}>` }]) {
    if (part.kind === 'image') blocks.push(part)
    else if (blocks.at(-1).kind === 'text') blocks.at(-1).value += part.value
    else blocks.push({ kind: 'text', value: part.value })
  }
  return { role: 'user', blocks }
}

function hasOpenCalls(messages) {
  const open = new Set()
  for (const { blocks } of messages) for (const { kind, id } of blocks) {
    if (kind === 'call') open.add(id)
    else if (kind === 'result') open.delete(id)
  }
  return open.size > 0
}

export function decodeResponsesRequest(body, ctx = {}) {
  const { tools, controls } = readControls('responses', body, fail)
  // Codex sends a string map for tracing. It has no authority over the turn or session.
  if (body.client_metadata !== undefined && (!isObj(body.client_metadata) ||
      Object.values(body.client_metadata).some(value => typeof value !== 'string'))) fail('UNSUPPORTED_PARAMETER')
  if (body.conversation != null) {
    fail('UNSUPPORTED_CONVERSATION', 'conversation cannot be resolved in this session', 400, 'conversation')
  }
  const previousId = body.previous_response_id
  let continuation
  const messages = []
  if (previousId != null) {
    const resolved = nonEmpty(previousId) && typeof ctx.resolvePreviousResponse === 'function'
      ? ctx.resolvePreviousResponse(previousId) : null
    const history = Array.isArray(resolved) ? resolved : resolved?.history ?? resolved?.messages
    continuation = typeof resolved === 'string' ? resolved : resolved?.continuation
    const hasRef = nonEmpty(continuation) || (isObj(continuation) && Object.keys(continuation).length > 0)
    const valid = Array.isArray(history) && history.every(m =>
      (MSG_ROLES.has(m?.role) || m?.role === 'tool') && Array.isArray(m.blocks))
    if ((!valid && history !== undefined) || (!history?.length && !hasRef) || (continuation !== undefined && !hasRef)) {
      fail('UNSUPPORTED_PREVIOUS_RESPONSE_ID', 'previous_response_id cannot be resolved in this session', 400, 'previous_response_id')
    }
    if (valid) messages.push(...history)
  }
  if (body.instructions !== undefined && body.instructions !== null) {
    if (typeof body.instructions !== 'string') fail('INVALID_INSTRUCTIONS', 'instructions must be a string', 400, 'instructions')
    messages.unshift({ role: 'system', blocks: [{ kind: 'text', value: body.instructions }] })
  }
  if (typeof body.input === 'string') {
    messages.push({ role: 'user', blocks: [{ kind: 'text', value: body.input }] })
  } else if (Array.isArray(body.input) && body.input.length > 0) {
    const notes = []
    body.input.forEach((item, i) => {
      if (!isObj(item)) fail('INVALID_INPUT_ITEM', `input[${i}] must be an object`, 400, `input[${i}]`)
      if (item.id != null && !nonEmpty(item.id)) fail('INVALID_INPUT_ITEM')
      if (item.type === 'function_call') {
        if (!nonEmpty(item.call_id) || !nonEmpty(item.name) || typeof item.arguments !== 'string') fail('INVALID_FUNCTION_CALL', `input[${i}] function_call requires call_id, name, arguments`, 400, `input[${i}]`)
        messages.push({ role: 'assistant', blocks: [{ kind: 'call', id: item.call_id, name: groupedName(item.namespace, item.name), value: item.arguments, ...(nonEmpty(item.id) ? { replayRef: item.id } : {}) }] })
      } else if (item.type === 'function_call_output' && item.call_id == null && nonEmpty(item.name)) {
        notes.push(contextNote(item, i))
      } else if (item.type === 'function_call_output') {
        if (!nonEmpty(item.call_id) || (typeof item.output !== 'string' && !Array.isArray(item.output))) fail('INVALID_FUNCTION_CALL_OUTPUT', `input[${i}] function_call_output requires call_id and output`, 400, `input[${i}]`)
        if (Array.isArray(item.output)) decodeParts(item.output, i)
        messages.push({ role: 'tool', blocks: [{ kind: 'result', id: item.call_id, value: item.output, ...(item.id ? { replayRef: item.id } : {}) }] })
      } else if (item.type === 'reasoning') {
        const summary = item.summary === undefined ? [] : item.summary
        if (!Array.isArray(summary) || summary.some(p => p?.type !== 'summary_text' || typeof p.text !== 'string') ||
            (item.encrypted_content != null && typeof item.encrypted_content !== 'string') || item.content != null) fail('INVALID_REASONING')
        const value = { summary, ...(item.encrypted_content != null ? { encrypted_content: item.encrypted_content } : {}) }
        messages.push({ role: 'assistant', blocks: [{ kind: 'reasoning', ...(nonEmpty(item.id) ? { id: item.id } : {}), value }] })
      } else if (item.type === 'message' || (item.type === undefined && MSG_ROLES.has(item.role))) {
        if (!MSG_ROLES.has(item.role)) fail('INVALID_ROLE', `input[${i}].role is invalid`, 400, `input[${i}].role`)
        messages.push({ role: item.role, blocks: decodeParts(item.content, i) })
      } else fail('UNSUPPORTED_INPUT_ITEM', 'Unsupported Responses input item type', 400, `input[${i}]`)
      // Nothing may stand between a call and its result.
      if (notes.length && !hasOpenCalls(messages)) messages.push(...notes.splice(0))
    })
    messages.push(...notes)
  } else fail('INVALID_INPUT', 'input must be a string or non-empty array', 400, 'input')
  validateToolHistory(messages, fail)
  if (previousId != null) controls.previousResponseId = previousId
  const { reasoning, text, include, truncation } = body
  if (reasoning != null) {
    if (!onlyKeys(reasoning, ['effort', 'summary']) || (reasoning.summary != null &&
        !['auto', 'concise', 'detailed'].includes(reasoning.summary))) fail('INVALID_REASONING')
    controls.reasoning = reasoning
  }
  if (text != null) {
    if (!onlyKeys(text, ['format', 'verbosity'])) fail('INVALID_RESPONSE_FORMAT')
    if (text.verbosity !== undefined) {
      if (!['low', 'medium', 'high'].includes(text.verbosity)) fail('INVALID_VERBOSITY')
      controls.verbosity = text.verbosity
    }
    controls.text = text
  }
  if (include != null) {
    if (!Array.isArray(include) || include.some(item => item !== 'reasoning.encrypted_content')) fail('UNSUPPORTED_INCLUDE')
    controls.include = include
  }
  if (truncation != null) {
    if (!['auto', 'disabled'].includes(truncation)) fail('INVALID_TRUNCATION')
    controls.truncation = truncation
  }
  return { requestId: ctx.requestId ?? 'req_resp', session: defaultSession(ctx), step: ctx.step ?? 'step_0', model: body.model, wire: 'responses', ...(ctx.purpose !== undefined ? { purpose: ctx.purpose } : {}), deadline: ctx.deadline ?? 0, tools, controls, messages, ...(continuation !== undefined ? { continuation } : {}) }
}

export function toResponsesUsage(usage) {
  if (!usage) return null
  const input = totalInput(usage)
  const out = {}
  if (input !== undefined) out.input_tokens = input
  if (input !== undefined || Number.isFinite(usage.cacheRead)) out.input_tokens_details = { cached_tokens: Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0 }
  if (usage.output !== undefined) out.output_tokens = usage.output
  if (usage.output !== undefined || Number.isFinite(usage.reasoning)) out.output_tokens_details = { reasoning_tokens: Number.isFinite(usage.reasoning) ? usage.reasoning : 0 }
  if (input !== undefined && usage.output !== undefined) out.total_tokens = input + usage.output
  return Object.keys(out).length > 0 ? out : null
}

export function createResponsesStreamEncoder(options) {
  let id = options.id ?? 'resp_sf', seq = 0, started = false, nextOutIdx = 0, latestUsage, finalResponse = null
  const model = options.model, createdAt = options.createdAt ?? Math.floor(Date.now() / 1000), items = new Map(), completedOutput = []
  // A call to a grouped tool goes back under its group and short name.
  const groups = new Map((options.tools ?? []).filter(tool => tool?.type === 'namespace').flatMap(tool =>
    tool.tools.map(fn => [groupedName(tool.name, fn.name), { namespace: tool.name, name: fn.name }])))
  const called = name => groups.get(name) ?? { name }
  const emit = (type, payload) => formatSseEvent(type, { type, sequence_number: seq++, ...payload })
  const makeResp = (status, extra = {}) => ({ id, object: 'response', created_at: createdAt, status, model, output: completedOutput.filter(Boolean), tools: [], usage: toResponsesUsage(latestUsage), ...extra })

  function ensureStarted(out) {
    if (started) return
    started = true
    out.push(emit('response.created', { response: makeResp('in_progress', { output: [], usage: null }) }))
    out.push(emit('response.in_progress', { response: makeResp('in_progress', { output: [], usage: null }) }))
  }

  function closeItem(st, out) {
    if (st.kind === 'text' || st.kind === 'refusal') {
      const ref = st.kind === 'refusal', part = ref ? { type: 'refusal', refusal: st.buf } : { type: 'output_text', text: st.buf, annotations: [] }
      const item = { id: st.itemId, type: 'message', status: 'completed', role: 'assistant', content: [part] }
      out.push(emit(ref ? 'response.refusal.done' : 'response.output_text.done', { item_id: st.itemId, output_index: st.outIdx, content_index: 0, ...(ref ? { refusal: st.buf } : { text: st.buf }) }))
      out.push(emit('response.content_part.done', { item_id: st.itemId, output_index: st.outIdx, content_index: 0, part }))
      out.push(emit('response.output_item.done', { output_index: st.outIdx, item }))
      completedOutput[st.outIdx] = item
    } else if (st.kind === 'call') {
      const item = { id: st.itemId, type: 'function_call', status: 'completed', call_id: st.callId, ...called(st.name), arguments: st.buf }
      out.push(emit('response.function_call_arguments.done', { item_id: st.itemId, output_index: st.outIdx, arguments: st.buf }))
      out.push(emit('response.output_item.done', { output_index: st.outIdx, item }))
      completedOutput[st.outIdx] = item
    } else if (st.kind === 'reasoning') {
      if (st.summaryOpen) {
        const part = { type: 'summary_text', text: st.buf }
        out.push(emit('response.reasoning_summary_text.done', { item_id: st.itemId, output_index: st.outIdx, summary_index: st.summaryIdx, text: st.buf }))
        out.push(emit('response.reasoning_summary_part.done', { item_id: st.itemId, output_index: st.outIdx, summary_index: st.summaryIdx, part }))
        st.summaryParts.push(part); st.summaryOpen = false
      }
      const item = { id: st.itemId, type: 'reasoning', status: 'completed', summary: st.summaryParts, ...(st.encrypted !== undefined ? { encrypted_content: st.encrypted } : {}) }
      out.push(emit('response.output_item.done', { output_index: st.outIdx, item }))
      completedOutput[st.outIdx] = item
    }
  }

  function openBlock(event, out) {
    const b = event.block, outIdx = nextOutIdx++
    if (b.kind === 'text' || b.kind === 'refusal') {
      const itemId = `msg_${id}_${outIdx}`, ref = b.kind === 'refusal'
      const st = { kind: b.kind, itemId, outIdx, buf: '' }
      items.set(event.index, st)
      out.push(emit('response.output_item.added', { output_index: outIdx, item: { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] } }))
      out.push(emit('response.content_part.added', { item_id: itemId, output_index: outIdx, content_index: 0, part: ref ? { type: 'refusal', refusal: '' } : { type: 'output_text', text: '', annotations: [] } }))
      if (typeof b.value === 'string' && b.value.length > 0) { st.buf += b.value; out.push(emit(ref ? 'response.refusal.delta' : 'response.output_text.delta', { item_id: itemId, output_index: outIdx, content_index: 0, delta: b.value })) }
    } else if (b.kind === 'call') {
      const itemId = nonEmpty(b.replayRef) ? b.replayRef : `fc_${id}_${outIdx}`, initArgs = b.value
      items.set(event.index, { kind: 'call', itemId, callId: b.id, name: b.name, outIdx, buf: initArgs })
      out.push(emit('response.output_item.added', { output_index: outIdx, item: { id: itemId, type: 'function_call', status: 'in_progress', call_id: b.id, ...called(b.name), arguments: '' } }))
      if (initArgs.length > 0) out.push(emit('response.function_call_arguments.delta', { item_id: itemId, output_index: outIdx, delta: initArgs }))
    } else if (b.kind === 'reasoning') {
      const itemId = nonEmpty(b.id) ? b.id : `rs_${id}_${outIdx}`, encrypted = isObj(b.value) && typeof b.value.encrypted_content === 'string' ? b.value.encrypted_content : undefined
      const st = { kind: 'reasoning', itemId, outIdx, encrypted, isSummaryMode: isObj(b.value) && Array.isArray(b.value.summary), summaryParts: [], summaryIdx: 0, summaryOpen: false, buf: '' }
      items.set(event.index, st)
      out.push(emit('response.output_item.added', { output_index: outIdx, item: { id: itemId, type: 'reasoning', status: 'in_progress', summary: [], ...(encrypted !== undefined ? { encrypted_content: encrypted } : {}) } }))
      for (const text of (st.isSummaryMode ? b.value.summary.map(s => (typeof s === 'string' ? s : isObj(s) && typeof s.text === 'string' ? s.text : '')).filter(Boolean) : [])) {
        const idx = st.summaryIdx++, part = { type: 'summary_text', text }
        out.push(emit('response.reasoning_summary_part.added', { item_id: itemId, output_index: outIdx, summary_index: idx, part: { type: 'summary_text', text: '' } }))
        out.push(emit('response.reasoning_summary_text.delta', { item_id: itemId, output_index: outIdx, summary_index: idx, delta: text }))
        out.push(emit('response.reasoning_summary_text.done', { item_id: itemId, output_index: outIdx, summary_index: idx, text }))
        out.push(emit('response.reasoning_summary_part.done', { item_id: itemId, output_index: outIdx, summary_index: idx, part }))
        st.summaryParts.push(part)
      }
    }
  }

  const stream = createCodecStream(ResponsesCodecError, event => {
    const out = []
    if (event.kind === 'start') { if (nonEmpty(event.id)) id = event.id; ensureStarted(out) }
    else if (event.kind === 'open') { ensureStarted(out); openBlock(event, out) }
    else if (event.kind === 'delta') {
      const st = items.get(event.index)
      if (event.field === 'text' && event.data.length > 0) {
        st.buf += event.data; out.push(emit(st.kind === 'refusal' ? 'response.refusal.delta' : 'response.output_text.delta', { item_id: st.itemId, output_index: st.outIdx, content_index: 0, delta: event.data }))
      } else if (event.field === 'args') {
        st.buf += event.data; if (event.data.length > 0) out.push(emit('response.function_call_arguments.delta', { item_id: st.itemId, output_index: st.outIdx, delta: event.data }))
      } else if (event.field === 'thinking' && st.isSummaryMode && event.data.length > 0) {
        if (!st.summaryOpen) { st.summaryOpen = true; out.push(emit('response.reasoning_summary_part.added', { item_id: st.itemId, output_index: st.outIdx, summary_index: st.summaryIdx, part: { type: 'summary_text', text: '' } })) }
        st.buf += event.data; out.push(emit('response.reasoning_summary_text.delta', { item_id: st.itemId, output_index: st.outIdx, summary_index: st.summaryIdx, delta: event.data }))
      }
    } else if (event.kind === 'close') closeItem(items.get(event.index), out)
    else if (event.kind === 'usage') latestUsage = event.usage
    else if (event.kind === 'finish') {
      ensureStarted(out)
      const inc = event.reason === 'length' || event.reason === 'filter'
      finalResponse = inc ? makeResp('incomplete', { incomplete_details: { reason: event.reason === 'length' ? 'max_output_tokens' : 'content_filter' } }) : makeResp('completed')
      out.push(emit(inc ? 'response.incomplete' : 'response.completed', { response: finalResponse }))
    } else if (event.kind === 'error') {
      const message = event.code === 'context_length_exceeded' ? contextError : event.code
      finalResponse = makeResp('failed', { error: { code: event.code, message } })
      out.push(emit('response.failed', { response: finalResponse }))
    }
    return out
  })
  return {
    push: stream.push,
    get error() { return stream.error },
    get finished() { return stream.finished },
    get sequenceNumber() { return seq },
    get finalResponse() { return finalResponse },
  }
}

export function aggregateResponsesResponse(events, options) {
  return aggregateStream(events, createResponsesStreamEncoder(options), ResponsesCodecError)
}
