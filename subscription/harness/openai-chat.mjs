import { formatSseEvent } from './sse.mjs'
import { aggregateStream, createCodecStream, totalInput } from './codec-shared.mjs'
import { fileNote, isObj, nonEmpty, onlyKeys, readControls, validateToolHistory } from './request-controls.mjs'

const ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool'])
const FINISH_MAP = { stop: 'stop', length: 'length', tool: 'tool_calls', filter: 'content_filter', pause: 'stop', refusal: 'content_filter' }

export class ChatCodecError extends Error {
  constructor(code, message, status = 400, param) {
    super(message)
    this.name = 'ChatCodecError'
    this.code = code
    this.status = status
    this.type = status >= 500 ? 'protocol_error' : 'invalid_request_error'
    if (param !== undefined) this.param = param
  }
}

const fail = (code, msg = code, status = 400, param) => { throw new ChatCodecError(code, msg, status, param) }
const defaultSession = ctx => ctx?.session ?? { id: ctx?.sessionId ?? 'gw_anon', scope: ctx?.scope ?? 'gateway', generation: 1, source: 'gateway', unattended: false, background: false, subscriptionOnly: true }

function decodeParts(content, role, idx) {
  if (content === null || content === undefined) return []
  if (typeof content === 'string') return [{ kind: 'text', value: content }]
  if (!Array.isArray(content)) fail('INVALID_CONTENT', `messages[${idx}].content must be a string, array, or null`, 400, `messages[${idx}].content`)
  return content.map((part, p) => {
    if (!isObj(part) || typeof part.type !== 'string') fail('INVALID_CONTENT_PART', `Invalid content part at messages[${idx}].content[${p}]`)
    const cache = part.cache_control !== undefined ? { cache: part.cache_control } : {}
    if (part.type === 'text' && typeof part.text === 'string') return { kind: 'text', value: part.text, ...cache }
    if (part.type === 'image_url' && isObj(part.image_url) && nonEmpty(part.image_url.url)) return { kind: 'image', value: part.image_url, ...cache }
    if (part.type === 'file' && isObj(part.file)) return { kind: 'text', value: fileNote, ...cache }
    if (part.type === 'refusal' && typeof part.refusal === 'string' && role === 'assistant') return { kind: 'refusal', value: part.refusal, ...cache }
    fail('UNSUPPORTED_CONTENT_PART', 'Unsupported content part type', 400, `messages[${idx}].content[${p}]`)
  })
}

export function decodeChatRequest(body, ctx = {}) {
  const { tools, controls } = readControls('chat', body, fail)
  if (!Array.isArray(body.messages) || body.messages.length === 0) fail('INVALID_MESSAGES', 'messages must be a non-empty array', 400, 'messages')
  const messages = body.messages.map((msg, i) => {
    if (!isObj(msg) || !ROLES.has(msg.role)) fail('INVALID_ROLE', `messages[${i}].role is invalid`, 400, `messages[${i}].role`)
    const { reasoning_content: primary, reasoning: alias } = msg
    const reasoning = primary ?? alias
    if (reasoning != null && (msg.role !== 'assistant' || typeof reasoning !== 'string' ||
        (alias != null && primary != null && alias !== primary))) fail('INVALID_REASONING')
    if (msg.function_call != null || msg.audio != null || (msg.tool_calls != null && msg.role !== 'assistant')) {
      fail('UNSUPPORTED_PARAMETER')
    }
    if (msg.content == null && (msg.role !== 'assistant' || !msg.tool_calls?.length && !msg.refusal && reasoning == null)) {
      fail('INVALID_CONTENT')
    }
    if (msg.role === 'tool') {
      if (!nonEmpty(msg.tool_call_id)) fail('INVALID_TOOL_MESSAGE', `messages[${i}].tool_call_id is required`, 400, `messages[${i}].tool_call_id`)
      const value = typeof msg.content === 'string' ? msg.content : decodeParts(msg.content, 'tool', i).map(b => b.kind === 'image' ? { type: 'image_url', image_url: b.value } : b.value)
      return { role: 'tool', blocks: [{ kind: 'result', id: msg.tool_call_id, ...(nonEmpty(msg.name) ? { name: msg.name } : {}), value }] }
    }
    const blocks = decodeParts(msg.content, msg.role, i)
    if (reasoning != null) blocks.unshift({ kind: 'reasoning', value: reasoning })
    if (msg.role === 'assistant' && typeof msg.refusal === 'string' && msg.refusal.length > 0) blocks.push({ kind: 'refusal', value: msg.refusal })
    if (msg.role === 'assistant' && msg.tool_calls != null) {
      if (!Array.isArray(msg.tool_calls)) fail('INVALID_TOOL_CALLS', `messages[${i}].tool_calls must be an array`, 400, `messages[${i}].tool_calls`)
      msg.tool_calls.forEach((tc, t) => {
        if (!isObj(tc) || tc.type !== 'function' || !nonEmpty(tc.id) || !isObj(tc.function) || !nonEmpty(tc.function.name) || typeof tc.function.arguments !== 'string') {
          fail('INVALID_TOOL_CALL', `Invalid tool_call at messages[${i}].tool_calls[${t}]`, 400, `messages[${i}].tool_calls[${t}]`)
        }
        blocks.push({ kind: 'call', id: tc.id, name: tc.function.name, value: tc.function.arguments })
      })
    }
    return { role: msg.role, blocks }
  })
  validateToolHistory(messages, fail)
  return {
    requestId: ctx.requestId ?? 'req_chat',
    session: defaultSession(ctx),
    step: ctx.step ?? 'step_0',
    model: body.model,
    wire: 'chat',
    ...(ctx.purpose !== undefined ? { purpose: ctx.purpose } : {}),
    deadline: ctx.deadline ?? 0,
    tools,
    controls,
    messages,
  }
}

export function toChatUsage(usage) {
  if (!usage) return undefined
  const prompt = totalInput(usage)
  const out = {}
  if (prompt !== undefined) out.prompt_tokens = prompt
  if (usage.output !== undefined) out.completion_tokens = usage.output
  if (prompt !== undefined && usage.output !== undefined) out.total_tokens = prompt + usage.output
  if (usage.cacheRead !== undefined) out.prompt_tokens_details = { cached_tokens: usage.cacheRead }
  if (usage.reasoning !== undefined) out.completion_tokens_details = { reasoning_tokens: usage.reasoning }
  return Object.keys(out).length > 0 ? out : undefined
}

export function createChatStreamEncoder(options) {
  let id = options.id ?? 'chatcmpl_sf', roleSent = false, latestUsage, finalResponse = null
  let text = '', refusal = '', reasoning = ''
  const model = options.model, created = options.created ?? Math.floor(Date.now() / 1000)
  const includeUsage = options.includeUsage === true
  const field = options.reasoningField ?? (options.includeReasoningField === true ? 'reasoning_content' : undefined)
  const visible = field === 'reasoning' || field === 'reasoning_content'
  const blocks = new Map(), toolCalls = [], pending = []
  let openThoughts = 0

  function chunk(delta, finishReason = null) {
    const d = roleSent ? delta : { role: 'assistant', ...delta }
    roleSent = true
    const payload = { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: d, finish_reason: finishReason }] }
    if (includeUsage) payload.usage = null
    return formatSseEvent(undefined, payload)
  }

  const stream = createCodecStream(ChatCodecError, event => {
    const frames = []
    function thought(state, part) {
      if (!part || !state.plain || state.signed) return
      if (options.liveReasoning) { reasoning += part; frames.push(chunk({ [field]: part })) }
      else pending.push({ state, part })
    }
    if (event.kind === 'start') {
      if (nonEmpty(event.id)) id = event.id
      if (!roleSent) frames.push(chunk({ content: '' }))
    } else if (event.kind === 'open') {
      const b = event.block
      if (b.kind === 'call') {
        const toolIdx = toolCalls.length, initArgs = b.value
        const tc = { id: b.id, type: 'function', function: { name: b.name, arguments: initArgs } }
        toolCalls.push(tc)
        blocks.set(event.index, { kind: 'call', toolIdx, tc })
        frames.push(chunk({ tool_calls: [{ index: toolIdx, id: b.id, type: 'function', function: { name: b.name, arguments: initArgs } }] }))
      } else if (b.kind === 'reasoning') {
        // Generic engines can append a late signature. The owner's Chat upstream emits only plain deltas.
        const plain = visible && typeof b.value === 'string' && onlyKeys(b, ['kind', 'id', 'value'])
        const state = { kind: b.kind, plain, signed: false }
        blocks.set(event.index, state)
        if (plain) {
          openThoughts++
          thought(state, b.value)
        }
      } else {
        blocks.set(event.index, { kind: b.kind })
        if (b.kind === 'text' && typeof b.value === 'string' && b.value.length > 0) { text += b.value; frames.push(chunk({ content: b.value })) }
        else if (b.kind === 'refusal' && typeof b.value === 'string' && b.value.length > 0) { refusal += b.value; frames.push(chunk({ refusal: b.value })) }
      }
    } else if (event.kind === 'delta') {
      const state = blocks.get(event.index)
      if (event.field === 'text' && event.data.length > 0) {
        if (state?.kind === 'refusal') { refusal += event.data; frames.push(chunk({ refusal: event.data })) }
        else { text += event.data; frames.push(chunk({ content: event.data })) }
      } else if (event.field === 'args') {
        state.tc.function.arguments += event.data
        if (event.data.length > 0) frames.push(chunk({ tool_calls: [{ index: state.toolIdx, function: { arguments: event.data } }] }))
      } else if (event.field === 'signature') state.signed = true
      else thought(state, event.data)
    } else if (event.kind === 'close') {
      const state = blocks.get(event.index)
      if (state.plain && --openThoughts === 0) {
        // Preserve delta order when overlapping blocks close in reverse.
        for (const { state, part } of pending) if (!state.signed) {
          reasoning += part
          frames.push(chunk({ [field]: part }))
        }
        pending.length = 0
      }
      blocks.delete(event.index)
    } else if (event.kind === 'usage') {
      latestUsage = event.usage
    } else if (event.kind === 'finish') {
      const finishReason = FINISH_MAP[event.reason] ?? 'stop'
      const usage = toChatUsage(latestUsage)
      const message = { role: 'assistant', content: text.length > 0 ? text : (toolCalls.length > 0 || refusal.length > 0 ? null : '') }
      if (refusal.length > 0) message.refusal = refusal
      if (toolCalls.length > 0) message.tool_calls = toolCalls
      if (reasoning) message[field] = reasoning
      finalResponse = { id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: finishReason }], ...(usage ? { usage } : {}) }
      frames.push(chunk({}, finishReason))
      if (includeUsage && usage) frames.push(formatSseEvent(undefined, { id, object: 'chat.completion.chunk', created, model, choices: [], usage }))
      frames.push(formatSseEvent(undefined, '[DONE]'))
    } else if (event.kind === 'error') {
      frames.push(formatSseEvent(undefined, { error: { message: event.code, type: 'server_error', code: event.code } }))
    }
    return frames
  })
  return {
    push: stream.push,
    get error() { return stream.error },
    get finished() { return stream.finished },
    get finalResponse() { return finalResponse },
  }
}

export function aggregateChatCompletion(events, options) {
  return aggregateStream(events, createChatStreamEncoder(options), ChatCodecError)
}
